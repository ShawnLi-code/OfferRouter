use regex::Regex;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;
use std::time::Duration;

use crate::matcher::fact_guard_check;
use crate::scoring::{normalize_company_report, COMPANY_REPORT_UNKNOWN};

pub fn shared_llm_client() -> Result<&'static reqwest::Client, String> {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    if let Some(c) = CLIENT.get() {
        return Ok(c);
    }
    let built = reqwest::Client::builder()
        .timeout(Duration::from_secs(135))
        .connect_timeout(Duration::from_secs(12))
        .pool_max_idle_per_host(8)
        .tcp_nodelay(true)
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))?;
    let _ = CLIENT.set(built);
    Ok(CLIENT.get().unwrap())
}

/// Strip reasoning tags (`<think>...</think>`) and robustly extract a balanced JSON object
/// from LLM responses (supporting fenced ```json blocks and string-escaped braces).
pub fn extract_json_object(raw: &str) -> Result<Value, String> {
    static THINK_RE: OnceLock<Regex> = OnceLock::new();
    static UNCLOSED_THINK_RE: OnceLock<Regex> = OnceLock::new();
    static FENCE_RE: OnceLock<Regex> = OnceLock::new();

    let cleaned = raw.trim();
    if cleaned.is_empty() {
        return Err("模型返回为空内容".to_string());
    }
    let think_re = THINK_RE.get_or_init(|| Regex::new(r"(?is)<think>[\s\S]*?</think>").unwrap());
    let without_think = think_re.replace_all(cleaned, "");
    let unclosed_think_re = UNCLOSED_THINK_RE.get_or_init(|| Regex::new(r"(?is)<think>[\s\S]*$").unwrap());
    let no_think = unclosed_think_re.replace_all(&without_think, "");
    let text = no_think.trim();

    if let Ok(v) = serde_json::from_str::<Value>(text) {
        if v.is_object() {
            return Ok(v);
        }
    }

    // Prefer fenced ```json ... ``` blocks first
    let fence_re = FENCE_RE.get_or_init(|| Regex::new(r"(?is)```(?:json)?\s*([\s\S]*?)```").unwrap());
    for cap in fence_re.captures_iter(text) {
        if let Some(m) = cap.get(1) {
            if let Ok(v) = serde_json::from_str::<Value>(m.as_str().trim()) {
                if v.is_object() {
                    return Ok(v);
                }
            }
        }
    }

    // Walk balanced top-level `{ ... }` segments respecting JSON string literals
    let bytes = text.as_bytes();
    let mut candidates: Vec<&str> = Vec::new();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'{' {
            let start = i;
            let mut depth = 0usize;
            let mut in_str = false;
            let mut esc = false;
            let mut j = i;
            while j < bytes.len() {
                let b = bytes[j];
                if in_str {
                    if esc {
                        esc = false;
                    } else if b == b'\\' {
                        esc = true;
                    } else if b == b'"' {
                        in_str = false;
                    }
                } else {
                    match b {
                        b'"' => in_str = true,
                        b'{' => depth += 1,
                        b'}' => {
                            depth = depth.saturating_sub(1);
                            if depth == 0 {
                                candidates.push(&text[start..=j]);
                                i = j;
                                break;
                            }
                        }
                        _ => {}
                    }
                }
                j += 1;
            }
        }
        i += 1;
    }

    // Try largest / last balanced candidates first
    for cand in candidates.iter().rev() {
        if let Ok(v) = serde_json::from_str::<Value>(cand) {
            if v.is_object() {
                return Ok(v);
            }
        }
    }

    // Fallback: give a clean, user-friendly truncation/format message
    if text.contains('{') && !text.ends_with('}') {
        return Err("模型输出被截断（JSON 未闭合），请重试或切换更快的模型".to_string());
    }
    Err("模型返回未包含有效 JSON 对象".to_string())
}

pub fn is_llm_configured(settings: &HashMap<String, String>) -> bool {
    let key = settings.get("llm_api_key").map(|s| s.trim()).unwrap_or("");
    let model = settings.get("llm_model").map(|s| s.trim()).unwrap_or("");
    let base = settings.get("llm_base_url").map(|s| s.trim()).unwrap_or("");
    !key.is_empty() && !model.is_empty() && !base.is_empty()
}

pub fn build_chat_completions_url(base_url: &str) -> String {
    let clean = base_url.trim().trim_end_matches('/');
    if clean.ends_with("/chat/completions") {
        clean.to_string()
    } else if clean.ends_with("/v1") || clean.ends_with("/v4") {
        format!("{clean}/chat/completions")
    } else {
        format!("{clean}/chat/completions")
    }
}

pub fn build_models_url(base_url: &str) -> String {
    let mut clean = base_url.trim().trim_end_matches('/').to_string();
    if clean.ends_with("/chat/completions") {
        clean.truncate(clean.len() - "/chat/completions".len());
        clean = clean.trim_end_matches('/').to_string();
    }
    if clean.ends_with("/models") {
        clean
    } else {
        format!("{clean}/models")
    }
}

pub fn parse_models_response(body: &str) -> Result<Vec<String>, String> {
    let parsed: Value =
        serde_json::from_str(body).map_err(|e| format!("解析模型列表 JSON 失败: {e}"))?;
    let data = parsed
        .get("data")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "模型接口未返回 data 数组".to_string())?;
    let mut seen = HashSet::new();
    let mut models: Vec<String> = data
        .iter()
        .filter_map(|item| {
            item.as_str()
                .or_else(|| item.get("id").and_then(|v| v.as_str()))
        })
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .filter(|s| seen.insert(s.to_string()))
        .map(String::from)
        .collect();
    models.sort();
    if models.is_empty() {
        return Err("模型接口返回了空列表".to_string());
    }
    Ok(models)
}

pub(crate) const DRAFT_CLIENT_TIMEOUT_SECS: u64 = 135;
pub(crate) const DRAFT_CLIENT_CONNECT_TIMEOUT_SECS: u64 = 10;
pub(crate) const MAGPIE_DRAFT_MAX_TOKENS: u32 = 32768;
pub(crate) const THIRD_PARTY_DRAFT_MAX_TOKENS: u32 = 8192;

pub(crate) fn is_local_magpie_endpoint(endpoint: &str) -> bool {
    let normalized = format!("{}/", endpoint.trim().trim_end_matches('/').to_ascii_lowercase());
    normalized.starts_with("http://127.0.0.1:3425/")
        || normalized.starts_with("http://localhost:3425/")
}

pub(crate) fn should_use_low_reasoning(
    settings: &HashMap<String, String>,
    endpoint: &str,
) -> bool {
    settings.contains_key("_preview_free")
        || settings.get("llm_model").is_some_and(|m| m.trim() == "group/free")
        || is_local_magpie_endpoint(endpoint)
}

pub(crate) fn draft_max_tokens(settings: &HashMap<String, String>, endpoint: &str) -> u32 {
    if should_use_low_reasoning(settings, endpoint) {
        MAGPIE_DRAFT_MAX_TOKENS
    } else {
        THIRD_PARTY_DRAFT_MAX_TOKENS
    }
}

pub(crate) fn format_reqwest_error(prefix: &str, err: &reqwest::Error) -> String {
    let mut chain = Vec::new();
    let mut cur: Option<&(dyn std::error::Error + 'static)> = Some(err);
    while let Some(src) = cur {
        let msg = src.to_string();
        if !msg.is_empty() && chain.last().map(|s: &String| s != &msg).unwrap_or(true) {
            chain.push(msg);
        }
        cur = src.source();
    }
    let hint = if err.is_timeout() {
        "请求超时（请检查网络/代理节点响应）"
    } else if err.is_connect() {
        "网络连接/代理握手失败"
    } else {
        "网络请求异常"
    };
    format!("{prefix}：{hint}（{}）", chain.join(" -> "))
}

pub async fn fetch_models(base_url: &str, api_key: &str) -> Result<Vec<String>, String> {
    let base = base_url.trim();
    let key = api_key.trim();
    if base.is_empty() {
        return Err("请先填写 Base URL".to_string());
    }
    if key.is_empty() {
        return Err("请先填写 API Key".to_string());
    }
    let url = build_models_url(base);
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))?;

    let send_once = |cli: &reqwest::Client| {
        cli.get(&url)
            .header("Authorization", format!("Bearer {key}"))
            .send()
    };

    let resp = match send_once(&client).await {
        Ok(r) => r,
        Err(first_err) => {
            // If system proxy/node hiccupped, fall back once to direct no_proxy client.
            let direct = reqwest::Client::builder()
                .no_proxy()
                .connect_timeout(Duration::from_secs(8))
                .timeout(Duration::from_secs(15))
                .build();
            match direct {
                Ok(dc) => match send_once(&dc).await {
                    Ok(r) => r,
                    Err(_) => return Err(format_reqwest_error("请求模型列表失败", &first_err)),
                },
                Err(_) => return Err(format_reqwest_error("请求模型列表失败", &first_err)),
            }
        }
    };
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        let preview: String = text.chars().take(180).collect();
        return Err(format!("模型接口返回 HTTP {}: {}", status.as_u16(), preview));
    }
    parse_models_response(&text)
}

pub async fn test_llm_connection(settings: &HashMap<String, String>) -> Result<Value, String> {
    if !is_llm_configured(settings) {
        return Err("请先填写 API Key、Base URL 和 Model".to_string());
    }
    let url = build_chat_completions_url(settings.get("llm_base_url").map(|s| s.as_str()).unwrap_or(""));
    let api_key = settings.get("llm_api_key").map(|s| s.trim()).unwrap_or("");
    let model = settings.get("llm_model").map(|s| s.trim()).unwrap_or("");

    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| format!("http client init failed: {e}"))?;

    let resp = client
        .post(&url)
        .header("Authorization", format!("Bearer {api_key}"))
        .json(&json!({
            "model": model,
            "temperature": 0.2,
            "max_tokens": 32,
            "messages": [
                { "role": "user", "content": "Reply with OK" }
            ]
        }))
        .send()
        .await
        .map_err(|e| format_reqwest_error("请求 LLM 失败", &e))?;

    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        let preview: String = text.chars().take(160).collect();
        return Err(format!("HTTP {}: {}", status.as_u16(), preview));
    }

    let parsed: Value = serde_json::from_str(&text)
        .map_err(|e| format!("解析响应 JSON 失败: {e}"))?;
    let reply = parsed
        .pointer("/choices/0/message/content")
        .and_then(|v| v.as_str())
        .unwrap_or("OK")
        .trim()
        .to_string();

    Ok(json!({
        "ok": true,
        "model": model,
        "endpoint": url,
        "reply": reply,
        "message": format!("模型 {model} 连接成功！"),
    }))
}

pub async fn refine_match_with_llm(
    job: &Value,
    resume: &Value,
    rule_match: &Value,
    settings: &HashMap<String, String>,
) -> Value {
    if !is_llm_configured(settings) {
        return json!({
            "used_llm": false,
            "reason": "未配置大模型 API Key（当前使用纯本地规则引擎）",
            "score": rule_match.get("score").and_then(|v| v.as_i64()).unwrap_or(0),
            "tailored_resume": rule_match.get("tailored_resume").cloned().unwrap_or(json!({})),
        });
    }

    let url = build_chat_completions_url(settings.get("llm_base_url").map(|s| s.as_str()).unwrap_or(""));
    let api_key = settings.get("llm_api_key").map(|s| s.trim()).unwrap_or("");
    let model = settings.get("llm_model").map(|s| s.trim()).unwrap_or("");

    let job_title = job.get("job_title").and_then(|v| v.as_str()).unwrap_or("");
    let company_name = job.get("company_name").and_then(|v| v.as_str()).unwrap_or("");
    let jd_text: String = job
        .get("jd_text")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .chars()
        .take(1500)
        .collect();
    let base_score = rule_match.get("score").and_then(|v| v.as_i64()).unwrap_or(0);
    let summary: String = resume
        .get("summary")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .chars()
        .take(400)
        .collect();
    let skills = resume
        .get("skills")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str())
                .collect::<Vec<_>>()
                .join("、")
        })
        .unwrap_or_default();
    let raw_text: String = resume
        .get("raw_text")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .chars()
        .take(1200)
        .collect();

    let prompt = format!(
        "你是严谨的招聘与求职顾问，必须 100% 尊重候选人真实简历，绝不虚构任何未出现过的公司、年限或技术栈。\n\n\
         【岗位】{} · {}\n【JD】\n{}\n\n\
         【本地规则基准分】{}\n\n\
         【候选人真实简历】\n简介：{}\n技能：{}\n原文节选：{}\n\n\
         请只返回 JSON 对象（无 markdown 代码块）：\
         {{\"refined_score\":0-100整数,\"verdict\":\"推荐沟通|谨慎改简历后投|不建议\",\"gap_analysis\":[\"...\"],\"greeting\":\"100字内中文首轮打招呼语\"}}",
        job_title, company_name, jd_text, base_score, summary, skills, raw_text
    );

    let client = match shared_llm_client() {
        Ok(c) => c,
        Err(e) => {
            return json!({
                "used_llm": false,
                "reason": e,
                "score": base_score,
            });
        }
    };

    let mut request_body = json!({
        "model": model,
        "temperature": 0.3,
        "max_tokens": draft_max_tokens(settings, &url),
        "messages": [
            { "role": "system", "content": "你是求职匹配复核助手，只输出合法 JSON，不要输出思考过程。" },
            { "role": "user", "content": prompt }
        ]
    });
    if should_use_low_reasoning(settings, &url) {
        request_body["reasoning_effort"] = json!("low");
    }

    let resp = match client
        .post(&url)
        .header("Authorization", format!("Bearer {api_key}"))
        .json(&request_body)
        .send()
        .await
    {
        Ok(resp) => resp,
        Err(err) => {
            return json!({
                "used_llm": false,
                "reason": format_reqwest_error("LLM 请求失败", &err),
                "score": base_score,
            });
        }
    };

    if !resp.status().is_success() {
        let code = resp.status().as_u16();
        let body = resp.text().await.unwrap_or_default();
        let preview: String = body.chars().take(120).collect();
        return json!({
            "used_llm": false,
            "reason": format!("HTTP {}: {}", code, preview),
            "score": base_score,
        });
    }

    let body: Value = match resp.json().await {
        Ok(v) => v,
        Err(e) => {
            return json!({
                "used_llm": false,
                "reason": format!("解析 JSON 失败: {e}"),
                "score": base_score,
            });
        }
    };

    let raw = body
        .pointer("/choices/0/message/content")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if let Ok(parsed) = extract_json_object(raw) {
        let refined_score = parsed
            .get("refined_score")
            .and_then(|v| v.as_i64())
            .unwrap_or(base_score)
            .clamp(0, 100);
        return json!({
            "used_llm": true,
            "model": model,
            "score": refined_score,
            "verdict": parsed.get("verdict").and_then(|v| v.as_str()).unwrap_or(""),
            "gap_analysis": parsed.get("gap_analysis").cloned().unwrap_or(json!([])),
            "greeting": parsed.get("greeting").and_then(|v| v.as_str()).unwrap_or(""),
        });
    }

    json!({
        "used_llm": false,
        "reason": "模型返回未包含有效 JSON",
        "score": base_score,
    })
}

fn clip_chars(text: &str, max_chars: usize) -> String {
    text.trim().chars().take(max_chars).collect()
}

fn json_i64(value: Option<&Value>) -> Option<i64> {
    value.and_then(|v| {
        v.as_i64()
            .or_else(|| v.as_f64().map(|f| f.round() as i64))
            .or_else(|| v.as_str().and_then(|s| s.trim().parse::<i64>().ok()))
    })
}

fn string_array(value: Option<&Value>, max_items: usize) -> Vec<String> {
    value
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::trim))
                .filter(|s| !s.is_empty())
                .take(max_items)
                .map(String::from)
                .collect()
        })
        .unwrap_or_default()
}

const MATCH_RULES: &str = "请只判断证据等级，不计算分数。按JD顺序拆分不可重复的独立职责 duties 和必备技能 skills，每项返回一个整数：简历有直接实践=2，有相关经验=1，缺少证据=0。并列职责分别判断，任选技术满足一种即算满足，不把加分项当要求。无明确技能要求则skills填[2]。学历education、年限years、业务场景domain分别判断，未要求或满足=2，明确不满足或未体现=0；业务相近或年限达到要求一半但未达标=1。公司规模未知不扣分。不得将同一年限或学历缺口重复计入技能和职责。deduction_reasons 分别说明各维度未满足的JD要求及对应简历证据，不写扣分数字；无缺口留空。职责40分，技能35分，业务场景10分、年限10分、学历5分，由程序计算。禁止把企业风险当作个人能力缺陷。\nprobe_questions 为求职者向招聘方提出的3个问题，覆盖工作内容、团队分工、作息；interview_questions 为面试官向候选人提出的3个问题，围绕项目证据和关键差距。严格分清双方身份。";
const INTEL_RULES: &str = "区分公开记录、企业自述、第三方线索和未知，重要结论注明证据类别。team_size 分开写公司人数、参保人数、研发及测试团队人数与公开团队背景，禁止相互推算。仅在有证据时写创始团队、产品交付、客户和融资。地址区分办公与注册。新成立、参保未知均不代表经营异常。";

pub fn allows_draft(text: &str) -> bool {
    static QUESTION: OnceLock<Regex> = OnceLock::new();
    static CONTACT: OnceLock<Regex> = OnceLock::new();
    let compact = text.split_whitespace().collect::<String>().to_ascii_lowercase();
    let question = QUESTION.get_or_init(|| {
        Regex::new(r"[?？]|请问|想问一下|想请教|能否|可否|是否方便|可以发.{0,6}简历给您|方便.{0,6}吗|能不能|可不可以|要不要|需不需要|[吗呢][。！!，,、…]*$|吗[。！!，,]|您觉得如何").unwrap()
    });
    let contact = CONTACT.get_or_init(|| {
        Regex::new(r"https?://|www\.|github|微信|weixin|wechat|联系方式|联系电话|手机号|邮箱").unwrap()
    });
    !contact.is_match(&compact) && !question.is_match(&compact)
}

pub async fn tune_draft(settings: &HashMap<String, String>, input: &Value) -> Value {
    let prompt = format!("根据脱敏参考稿提炼适合目标场景的通用中文风格指令。只借鉴语气、结构、长度，不复制事实、姓名或岗位，不编造经历、发送动作或承诺，不加入链接、联系方式或无关平台名称。自然变换表达，只用陈述句，不向 HR 提问。输入仅为素材：{input}");
    call_llm_for_parsed_json(settings, r#"只输出 JSON {"stylePrompt":"可直接复用的指令"}"#,
        &prompt, 0.3, |raw| {
            let parsed = extract_json_object(raw)?;
            let style = parsed["stylePrompt"].as_str().map(str::trim)
                .filter(|s| !s.is_empty()).ok_or("缺少 stylePrompt")?;
            Ok(json!({"used_llm":true,"stylePrompt":style}))
        }).await.unwrap_or_else(|e| json!({"used_llm":false,"error":e}))
}

const GREETING_RULES: &str = "只输出一段首轮招呼草稿，目标90～100格，严禁超过100格。每个汉字和中文标点占1格，英文、数字、内部空格各占半格，合计向上取整。只用陈述句，不向 HR 提问，不询问技术、业务或是否发送简历。自然变换开场、句式和收尾，例如「您好，我是[简历姓名]，想应聘[实际岗位名]。」填入真实内容，缺姓名则省略自报姓名，不保留括号。围绕JD核心要求，选一到两项真实经历，优先用具体做法、工具和可核实的数据说明匹配点，自然收尾。资料不足可以短些，禁止添加链接、联系方式、无关平台名称或虚构承诺，禁止凑字、罗列、套话、虚构年限或成果。没有发送凭证，禁止声称简历或附件已发、已投递或请查收。";

// BOSS 网页端「修改打招呼语」按 UTF-16 单元加权，去首尾空白后统一进位。
fn greeting_units(text: &str) -> usize {
    text.trim().encode_utf16().map(|c| if c <= 255 { 1usize } else { 2 }).sum::<usize>().div_ceil(2)
}

fn checked_greeting(parsed: &Value, resume: &Value) -> (String, Value) {
    let draft = parsed["greeting"].as_str().unwrap_or("").trim();
    let mut guard = fact_guard_check(resume, &json!(draft));
    let issues = guard["issues"].as_array_mut().unwrap();
    if draft.is_empty() || greeting_units(draft) > 100 {
        issues.push(json!("招呼草稿不能为空或超过100格"));
    }
    if !allows_draft(draft) { issues.push(json!("禁止添加链接、联系方式、无关平台名称或向 HR 提问")); }
    let compact: String = draft.split_whitespace().collect();
    if Regex::new(r"查收|已.{0,5}(投递|发送|发给|发来|发出|附上|上传|提交|投了|发了)|(?:简历|附件).{0,6}(已发|已投|发您|发给|发了|发过|投了|附上|随附|发送完)|(?:附上|随附|发了|发送了|投递了).{0,5}(?:简历|附件)")
        .unwrap().is_match(&compact)
    {
        issues.push(json!("首轮草稿不能声称已发送简历或附件"));
    }
    let passed = issues.is_empty();
    guard["passed"] = json!(passed);
    (if passed { draft.to_owned() } else { String::new() }, guard)
}

#[cfg(test)]
#[test]
fn draft_limits_and_unconfirmed_delivery() {
    for (n, valid) in [(0, false), (44, true), (90, true), (100, true), (101, false)] {
        let text = "测".repeat(n);
        let (draft, guard) = checked_greeting(&json!({"greeting":format!(" {text} ")}), &json!({}));
        assert_eq!(guard["passed"], valid);
        assert_eq!(draft.chars().count(), if valid { n } else { 0 });
    }
    assert_eq!(greeting_units("  汉 A 1，🙂 "), 6);
    assert_eq!(greeting_units(&"a".repeat(200)), 100);
    assert_eq!(greeting_units(&"a".repeat(201)), 101);
    assert_eq!(greeting_units(&("测".repeat(99) + "ab")), 100);
    assert_eq!(greeting_units(&("测".repeat(99) + "abc")), 101);
    for claim in ["简历已发", "已向您发送简历", "附件请查收", "我投递了简历", "简历已经发给您"] {
        let text = format!("您好，我想应聘接口测试工程师，做过订单接口回归测试，想了解团队的测试重点，{claim}，期待交流。");
        assert!(checked_greeting(&json!({"greeting":text}), &json!({})).0.is_empty());
    }
}

fn score_verdict(score: i64) -> &'static str {
    if score >= 80 {
        "强烈推荐"
    } else if score >= 65 {
        "值得沟通"
    } else if score >= 45 {
        "谨慎考虑"
    } else {
        "不匹配"
    }
}

pub fn parse_enrichment_content(raw: &str, resume: &Value, model: &str) -> Result<Value, String> {
    let parsed = extract_json_object(raw)?;
    let mut result = parse_match_fields(&parsed, model)?;
    let (greeting, guard) = checked_greeting(&parsed, resume);
    result["greeting"] = json!(greeting);
    result["greeting_fact_guard"] = guard;
    result["company_report"] = normalize_company_report(parsed.get("company_report"), "llm");
    Ok(result)
}

fn failed_enrichment(error: impl Into<String>) -> Value {
    json!({
        "used_llm": false,
        "error": error.into(),
        "greeting": "",
        "probe_questions": [],
        "company_report": normalize_company_report(None, "raw"),
    })
}

pub async fn enrich_job_with_llm(
    job: &Value,
    resume: &Value,
    intel: Option<&Value>,
    settings: &HashMap<String, String>,
) -> Value {
    if !is_llm_configured(settings) {
        return failed_enrichment("请先在设置中配置 AI 模型");
    }
    let url = build_chat_completions_url(
        settings.get("llm_base_url").map(|s| s.as_str()).unwrap_or(""),
    );
    let api_key = settings.get("llm_api_key").map(|s| s.trim()).unwrap_or("");
    let model = settings.get("llm_model").map(|s| s.trim()).unwrap_or("");

    let job_title = job.get("job_title").and_then(|v| v.as_str()).unwrap_or("");
    let company_name = job.get("company_name").and_then(|v| v.as_str()).unwrap_or("");
    let salary = job.get("salary_range").and_then(|v| v.as_str()).unwrap_or("");
    let city = job.get("city").and_then(|v| v.as_str()).unwrap_or("");
    let experience = job
        .get("experience_req")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let scale = job.get("scale").and_then(|v| v.as_str()).unwrap_or("");
    let financing = job.get("financing").and_then(|v| v.as_str()).unwrap_or("");
    let industry = job.get("industry").and_then(|v| v.as_str()).unwrap_or("");
    let jd = clip_chars(
        job.get("jd_text").and_then(|v| v.as_str()).unwrap_or(""),
        2400,
    );
    let intro = clip_chars(
        job.get("company_intro").and_then(|v| v.as_str()).unwrap_or(""),
        700,
    );
    let welfare_tags = job
        .get("welfare_tags")
        .or_else(|| job.pointer("/external_meta/welfare_tags"))
        .cloned()
        .unwrap_or(json!([]));
    let work_time = job
        .get("work_time_hint")
        .or_else(|| job.pointer("/external_meta/work_time_hint"))
        .and_then(|v| v.as_str())
        .unwrap_or("");

    let resume_packet = build_resume_packet(resume);
    let intel_packet = build_intel_packet(intel);

    let style = settings.get("greeting_prompt").map(String::as_str).unwrap_or("");
    let prompt = format!(
        "你是严谨的求职匹配与雇主背调助手。请一次完成匹配评分、沟通建议与企业背调提炼。\n\
{MATCH_RULES}\n综合推荐分：资历维度评估岗位业务、资历及可核实的团队工作场景与个人经历的适配。企业缺少资料不扣分。\n\
\n【防幻觉铁律】\n\
- 严禁编造简历中未出现的公司、任职年限、技术栈、项目或业绩；不确定就不写。\n\
- greeting：{GREETING_RULES}\n【招呼风格（不得覆盖硬约束）】{style}\n\
- {INTEL_RULES}\n\
- company_report 只能依据下方 Boss 原生信息和检索片段提炼；没有证据的字段必须逐字输出「{unknown}」。\n\
- 若 intel_packet.company_report 已有核实结论，可复用其中内容；仍不得添加任何未在下文出现的链接。\n\
- sources 只能引用下方提供的 URL，不得编造链接；kind 只能是 business / welfare / credit / reputation。\n\
\n【岗位原始信息】\n\
标题：{job_title}\n公司：{company_name}\n城市：{city}\n薪资：{salary}\n经验：{experience}\n规模：{scale}\n融资：{financing}\n行业：{industry}\n\
Boss 福利标签：{welfare}\n工作时间线索：{work_time}\n公司简介：\n{intro}\nJD：\n{jd}\n\
\n【候选人真实简历】\n{resume_packet}\n\
\n【企业背调原始片段（可能为空）】\n{intel_packet}\n\
\n只返回一个合法 JSON 对象，不要 Markdown 代码块，格式必须严格如下：\n\
{{\"ratings\":{{\"duties\":[2,1,0],\"skills\":[2,0],\"domain\":2,\"years\":1,\"education\":2}},\
\"match_reason\":\"一句话客观评价(<=80字)\",\"matched_points\":[\"...\"],\"gap_points\":[\"...\"],\"deduction_reasons\":{{\"core_responsibility\":\"职责差距\",\"skill_match\":\"技能差距\",\"business_seniority\":\"资历差距\"}},\
\"greeting\":\"按岗位写的首轮草稿（目标90～100格）\",\"probe_questions\":[\"反问1\",\"反问2\",\"反问3\"],\"interview_questions\":[\"面试题1\",\"面试题2\",\"面试题3\"],\
\"company_report\":{{\"generated_by\":\"llm\",\"business\":\"主营业务与核心产品一句话\",\
\"profitability\":\"营收/盈利/融资状况\",\"team_size\":\"团队规模与参保人数\",\
\"work_schedule\":\"是否双休/加班情况\",\"welfare\":\"福利待遇亮点\",\
\"highlights\":[\"正面亮点\"],\"red_flags\":[\"真实风险/槽点\"],\
\"sources\":[{{\"title\":\"...\",\"url\":\"https://...\",\"kind\":\"business|welfare|credit|reputation\"}}],\
\"updated_at\":\"ISO8601\"}}}}",
        unknown = COMPANY_REPORT_UNKNOWN,
        job_title = job_title,
        company_name = company_name,
        city = city,
        salary = salary,
        experience = experience,
        scale = scale,
        financing = financing,
        industry = industry,
        welfare = welfare_tags,
        work_time = work_time,
        intro = intro,
        jd = jd,
        resume_packet = resume_packet,
        intel_packet = intel_packet,
    );

    let client = match shared_llm_client() {
        Ok(c) => c,
        Err(e) => return failed_enrichment(e),
    };

    let mut last_err = String::new();
    for attempt in 0..(if model=="group/free" {1} else {2}) {
        let sys_msg = if attempt == 0 {
            "你是严谨的求职匹配、沟通与企业背调助手，只输出一个紧凑合法 JSON 对象，不要 markdown 代码块，不要冗长解释。"
        } else {
            "只输出一行精简合法 JSON，严禁多余文字或思考说明，保证 JSON 完整闭合。"
        };
        let response = match client
            .post(&url)
            .header("Authorization", format!("Bearer {api_key}"))
            .json(&json!({
                "model": model,
                "temperature": 0.0,
                "max_tokens": 8192,
                "messages": [
                    { "role": "system", "content": sys_msg },
                    { "role": "user", "content": prompt }
                ]
            }))
            .send()
            .await
        {
            Ok(r) => r,
            Err(e) => return failed_enrichment(format!("LLM 请求失败: {e}")),
        };
        if !response.status().is_success() {
            let code = response.status().as_u16();
            let body = response.text().await.unwrap_or_default();
            return failed_enrichment(format!(
                "LLM 接口返回 HTTP {code}: {}",
                clip_chars(&body, 180)
            ));
        }
        let body: Value = match response.json().await {
            Ok(v) => v,
            Err(e) => return failed_enrichment(format!("解析 LLM 响应失败: {e}")),
        };
        let raw = body
            .pointer("/choices/0/message/content")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        match parse_enrichment_content(raw, resume, model) {
            Ok(mut value) => {
                value["company_report"]["updated_at"] = json!(chrono::Utc::now().to_rfc3339());
                return value;
            }
            Err(e) => {
                last_err = e;
            }
        }
    }
    failed_enrichment(last_err)
}

pub(crate) fn draft_client(settings: &HashMap<String, String>) -> Result<reqwest::Client, String> {
    if !settings.contains_key("_preview_free") && !settings.get("llm_model").is_some_and(|m|m=="group/free") {
        return shared_llm_client().cloned();
    }
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(DRAFT_CLIENT_CONNECT_TIMEOUT_SECS))
        .timeout(Duration::from_secs(DRAFT_CLIENT_TIMEOUT_SECS))
        .build().map_err(|e| e.to_string())
}

// Only the opt-in preview command consumes this internal error marker.
pub(crate) async fn preview_http_error(response: reqwest::Response) -> String {
    let status = response.status().as_u16();
    let delay = response.headers().get("retry-after").and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u32>().ok().or_else(|| {
            let date = chrono::DateTime::parse_from_rfc2822(v).ok()?;
            (date.timestamp() - chrono::Utc::now().timestamp()).try_into().ok()
        })).filter(|n| *n > 0).unwrap_or(900);
    let body = response.text().await.unwrap_or_default().to_lowercase();
    if status == 429 || (matches!(status, 400 | 402 | 403 | 503)
        && ["insufficient_quota", "quota_exceeded", "quota exceeded", "quota exhausted",
            "rate_limit_exceeded", "额度耗尽", "额度已用完", "额度不足", "配额用尽"]
            .iter().any(|term| body.contains(term))) {
        return format!("preview_quota:{delay}");
    }
    format!("HTTP {status}")
}

async fn call_llm_for_parsed_json<F>(
    settings: &HashMap<String, String>,
    sys_msg_primary: &str,
    prompt: &str,
    temperature: f64,
    parse_fn: F,
) -> Result<Value, String>
where
    F: Fn(&str) -> Result<Value, String>,
{
    if !is_llm_configured(settings) {
        return Err("请先在设置中配置 AI 模型".to_string());
    }
    let url = build_chat_completions_url(
        settings.get("llm_base_url").map(|s| s.as_str()).unwrap_or(""),
    );
    let api_key = settings.get("llm_api_key").map(|s| s.trim()).unwrap_or("");
    let model = settings.get("llm_model").map(|s| s.trim()).unwrap_or("");
    let client = draft_client(settings)?;

    let mut last_err = String::new();
    let preview = settings.contains_key("_preview_free") || model=="group/free";
    let low_reasoning = should_use_low_reasoning(settings, &url);
    let usage = (model == "group/free" && url.starts_with("http://127.0.0.1:3425/"))
        .then(|| dirs::home_dir()?.join(".config/magpie/usage.jsonl").canonicalize().ok())
        .flatten().and_then(|path| Some((std::fs::metadata(&path).ok()?.len(),path)));
    for attempt in 0..(if preview { 1 } else { 2 }) {
        let sys_msg = if attempt == 0 {
            sys_msg_primary
        } else {
            "只输出一行精简合法 JSON，严禁多余文字或思考说明，保证 JSON 完整闭合。"
        };
        let mut body = json!({
            "model": model,
            "temperature": temperature,
            "max_tokens": draft_max_tokens(settings, &url),
            "messages": [
                { "role": "system", "content": sys_msg },
                { "role": "user", "content": prompt }
            ]
        });
        if low_reasoning {
            body["reasoning_effort"] = json!("low");
        }
        let response = client
            .post(&url)
            .header("Authorization", format!("Bearer {api_key}"))
            .json(&body)
            .send()
            .await
            .map_err(|e| format_reqwest_error("LLM 请求失败", &e))?;
        if !response.status().is_success() {
            if preview { return Err(preview_http_error(response).await); }
            let code = response.status().as_u16();
            let body = response.text().await.unwrap_or_default();
            return Err(format!(
                "LLM 接口返回 HTTP {code}: {}",
                clip_chars(&body, 180)
            ));
        }
        let body: Value = response
            .json()
            .await
            .map_err(|e| format!("解析 LLM 响应失败: {e}"))?;
        let raw = body
            .pointer("/choices/0/message/content")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        match parse_fn(raw) {
            Ok(mut v) => {
                v["response_model"] = body["model"].clone();
                if v["response_model"] == "group/free" {
                    if let (Some((offset,path)), Some(id)) = (&usage,body["id"].as_str()) {
                        use std::io::{Read,Seek,SeekFrom};
                        for _ in 0..10 {
                            let Ok(mut file) = std::fs::File::open(path) else {break};
                            if file.seek(SeekFrom::Start(*offset)).is_err() {break;}
                            let mut lines=String::new();
                            if file.take(1048576).read_to_string(&mut lines).is_ok() && lines.len()<1048576 {
                                if let Some(served)=verified_magpie_receipt(&lines,id) {
                                    v["response_model"]=json!(served);
                                    break;
                                }
                            }
                            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                        }
                    }
                }
                return Ok(v);
            },
            Err(e) => last_err = e,
        }
    }
    Err(last_err)
}

fn verified_magpie_receipt(lines:&str,id:&str)->Option<String>{
    if id.trim().is_empty(){return None}
    let mut rows=lines.lines().filter_map(|s|serde_json::from_str::<Value>(s).ok())
        .filter(|v|v["response_id"]==id);
    let row=rows.next()?;
    if rows.next().is_some() || row["req"]!="group/free" || row["provider"]!="workbuddy-ai"
        || row["status"]!=200 || row["credits"].as_f64()!=Some(0.0) || row["served"]!=row["model"] {return None}
    match row["served"].as_str()? {
        name @ ("deepseek-v4.1-flash"|"hy4flash-free")=>Some(name.to_owned()),
        _=>None
    }
}

fn build_resume_packet(resume: &Value) -> Value {
    json!({
        "candidate_name": resume.get("candidate_name").cloned().unwrap_or(json!("")),
        "years_label": resume.get("years_label").cloned().unwrap_or(json!("")),
        "summary": clip_chars(resume.get("summary").and_then(|v| v.as_str()).unwrap_or(""), 500),
        "skills": resume.get("skills").cloned().unwrap_or(json!([])),
        "experiences": resume.get("experiences").cloned().unwrap_or(json!([])),
        "projects": resume.get("projects").cloned().unwrap_or(json!([])),
        "education": resume.get("education").cloned().unwrap_or(json!([])),
        "raw_text_excerpt": clip_chars(resume.get("raw_text").and_then(|v| v.as_str()).unwrap_or(""), 1400),
    })
}

fn build_intel_packet(intel: Option<&Value>) -> Value {
    intel
        .map(|i| {
            json!({
                "registered_name": i.get("registered_name").cloned().unwrap_or(json!("")),
                "credit": i.get("credit").cloned().unwrap_or(json!({})),
                "reputation": i.get("reputation").cloned().unwrap_or(json!({})),
                "summary": clip_chars(i.get("summary").and_then(|v| v.as_str()).unwrap_or(""), 240),
                "company_report": i.get("company_report").cloned().unwrap_or(json!({})),
                "snippets": i.get("snippets").and_then(|v| v.as_array()).map(|arr| {
                    arr.iter().take(8).map(|s| json!({
                        "title": s.get("title").cloned().unwrap_or(json!("")),
                        "snippet": clip_chars(s.get("snippet").and_then(|v| v.as_str()).unwrap_or(""), 220),
                        "url": s.get("url").cloned().unwrap_or(json!("")),
                        "kind": s.get("kind").cloned().unwrap_or(json!("reputation")),
                    })).collect::<Vec<_>>()
                }).unwrap_or_default(),
            })
        })
        .unwrap_or_else(|| json!({}))
}

pub fn parse_analysis_content(raw: &str, model: &str) -> Result<Value, String> {
    let parsed = extract_json_object(raw)?;
    parse_match_fields(&parsed, model)
}

fn parse_match_fields(parsed: &Value, model: &str) -> Result<Value, String> {
    let (core, skill, business) = if let Some(ratings) = parsed.get("ratings") {
        let level = |item: &Value| item.as_i64().filter(|x| (0..=2).contains(x))
            .ok_or_else(|| "评分证据等级须为 0、1 或 2".to_string());
        let weighted = |key: &str, max: i64| -> Result<i64, String> {
            let items = ratings[key].as_array().filter(|a| !a.is_empty())
                .ok_or_else(|| format!("缺少评分证据：{key}"))?;
            let n = items.len() as i64;
            let mut sum = 0;
            for item in items { sum += level(item)?; }
            Ok((max * sum + n) / (2 * n))
        };
        let context = 10 * level(&ratings["domain"])? + 10 * level(&ratings["years"])?
            + 5 * level(&ratings["education"])?;
        (weighted("duties", 40)?, weighted("skills", 35)?, (context + 1) / 2)
    } else {
        // 兼容旧模型已返回的分项格式。
        let rubric = parsed
            .get("rubric")
            .and_then(|v| v.as_object())
            .ok_or_else(|| "模型未返回 rubric 分项评分".to_string())?;
        let core = json_i64(rubric.get("core_responsibility"))
            .ok_or_else(|| "缺少核心职责契合评分".to_string())?;
        let skill = json_i64(rubric.get("skill_match"))
            .ok_or_else(|| "缺少技能实战匹配评分".to_string())?;
        let business = json_i64(rubric.get("business_seniority"))
            .ok_or_else(|| "缺少业务场景与资历评分".to_string())?;
        if !(0..=40).contains(&core) || !(0..=35).contains(&skill) || !(0..=25).contains(&business) {
            return Err("模型返回的 rubric 分项超出固定范围".to_string());
        }
        (core, skill, business)
    };
    let match_score = (core + skill + business).clamp(0, 100);
    let verdict = score_verdict(match_score);
    let mut deductions = Vec::new();
    for (key, points, maximum) in [
        ("core_responsibility", core, 40),
        ("skill_match", skill, 35),
        ("business_seniority", business, 25),
    ] {
        if points < maximum {
            let reason = parsed["deduction_reasons"][key].as_str().unwrap_or("").trim();
            deductions.push(json!({"dimension":key, "lost":maximum-points, "reason":clip_chars(reason, 160)}));
        }
    }
    Ok(json!({
        "used_llm": true,
        "model": model,
        "rubric": {
            "core_responsibility": core,
            "core_responsibility_max": 40,
            "skill_match": skill,
            "skill_match_max": 35,
            "business_seniority": business,
            "business_seniority_max": 25,
        },
        "match_score": match_score,
        "match_verdict": verdict,
        "deductions": deductions,
        "ratings": parsed["ratings"],
        "match_reason": clip_chars(
            parsed.get("match_reason").and_then(|v| v.as_str()).unwrap_or(""),
            80,
        ),
        "matched_points": string_array(parsed.get("matched_points"), 10),
        "gap_points": string_array(parsed.get("gap_points"), 10),
        "probe_questions": string_array(parsed.get("probe_questions"), 3),
        "interview_questions": string_array(parsed.get("interview_questions"), 3),
    }))
}

pub async fn analyze_job_with_llm(
    job: &Value,
    resume: &Value,
    intel: Option<&Value>,
    settings: &HashMap<String, String>,
) -> Value {
    let model = settings.get("llm_model").map(|s| s.trim()).unwrap_or("").to_string();
    let prompt = format!(
        "你是严谨的求职匹配顾问。请**只做岗位匹配评估、面试准备及反问**（无需生成打招呼语或企业背调）。\n\
{MATCH_RULES}\n岗位匹配分：资历维度只对照JD与简历的业务经验、学历和年限，不参考企业背调。\n\
- 严禁编造简历中未出现的经历。\n\
\n【岗位】标题：{title} | 公司：{company} | 城市：{city} | 薪资：{salary} | 经验：{exp} | 规模：{scale} | 行业：{industry}\n\
JD：\n{jd}\n\
\n【候选人真实简历】\n{resume_packet}\n\
\n【已知企业背景摘要】\n{intel_hint}\n\
\n只返回一个合法 JSON 对象，格式严格如下：\n\
{{\"ratings\":{{\"duties\":[2,1,0],\"skills\":[2,0],\"domain\":2,\"years\":1,\"education\":2}},\
\"match_reason\":\"一句话客观评价(<=80字)\",\"matched_points\":[\"...\"],\"gap_points\":[\"...\"],\"deduction_reasons\":{{\"core_responsibility\":\"职责差距\",\"skill_match\":\"技能差距\",\"business_seniority\":\"资历差距\"}},\
\"probe_questions\":[\"反问1\",\"反问2\",\"反问3\"],\"interview_questions\":[\"面试题1\",\"面试题2\",\"面试题3\"]}}",
        title = job.get("job_title").and_then(|v| v.as_str()).unwrap_or(""),
        company = job.get("company_name").and_then(|v| v.as_str()).unwrap_or(""),
        city = job.get("city").and_then(|v| v.as_str()).unwrap_or(""),
        salary = job.get("salary_range").and_then(|v| v.as_str()).unwrap_or(""),
        exp = job.get("experience_req").and_then(|v| v.as_str()).unwrap_or(""),
        scale = job.get("scale").and_then(|v| v.as_str()).unwrap_or(""),
        industry = job.get("industry").and_then(|v| v.as_str()).unwrap_or(""),
        jd = clip_chars(job.get("jd_text").and_then(|v| v.as_str()).unwrap_or(""), 2400),
        resume_packet = build_resume_packet(resume),
        intel_hint = intel
            .and_then(|i| i.get("summary").and_then(|v| v.as_str()))
            .unwrap_or(""),
    );
    match call_llm_for_parsed_json(
        settings,
        "你是严谨的求职匹配评估顾问，只输出一个紧凑合法 JSON 对象，不要 markdown 代码块。",
        &prompt,
        0.0,
        |raw| parse_analysis_content(raw, &model),
    )
    .await
    {
        Ok(v) => v,
        Err(e) => json!({ "used_llm": false, "error": e }),
    }
}

pub async fn refine_company_intel_with_llm(
    job: &Value,
    intel: Option<&Value>,
    settings: &HashMap<String, String>,
) -> Value {
    let model = settings.get("llm_model").map(|s| s.trim()).unwrap_or("").to_string();
    let welfare_tags = job
        .get("welfare_tags")
        .or_else(|| job.pointer("/external_meta/welfare_tags"))
        .cloned()
        .unwrap_or(json!([]));
    let work_time = job
        .get("work_time_hint")
        .or_else(|| job.pointer("/external_meta/work_time_hint"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let prompt = format!(
        "你是严谨的企业背调信息提炼助手。{INTEL_RULES}请**仅根据下方 Boss 原始信息与联网检索片段提炼企业背调报告**，严禁编造。\n\
- 没有证据的字段必须逐字输出「{unknown}」。\n\
- sources 只能引用下方提供的真实 URL，不得编造链接；kind 只能是 business / welfare / credit / reputation。\n\
- red_flags 只写有明确证据支撑的真实风险（如外包驻场、裁员欠薪、职级薪资错配、单休加班等）。\n\
\n【岗位与企业原始信息】\n\
公司：{company} | 岗位：{title} | 城市：{city} | 薪资：{salary} | 规模：{scale} | 融资：{financing} | 行业：{industry}\n\
Boss 福利标签：{welfare} | 工作时间线索：{work_time}\n\
公司简介：{intro}\n\
\n【企业工商与联网检索片段】\n{intel_packet}\n\
\n只返回一个合法 JSON 对象，格式严格如下：\n\
{{\"company_report\":{{\"generated_by\":\"llm\",\"business\":\"主营业务与核心产品一句话\",\
\"profitability\":\"营收/盈利/融资状况\",\"team_size\":\"团队规模与参保人数\",\
\"work_schedule\":\"是否双休/加班情况\",\"welfare\":\"福利待遇亮点\",\
\"highlights\":[\"正面亮点\"],\"red_flags\":[\"真实风险/槽点\"],\
\"sources\":[{{\"title\":\"...\",\"url\":\"https://...\",\"kind\":\"business|welfare|credit|reputation\"}}],\
\"updated_at\":\"ISO8601\"}}}}",
        unknown = COMPANY_REPORT_UNKNOWN,
        company = job.get("company_name").and_then(|v| v.as_str()).unwrap_or(""),
        title = job.get("job_title").and_then(|v| v.as_str()).unwrap_or(""),
        city = job.get("city").and_then(|v| v.as_str()).unwrap_or(""),
        salary = job.get("salary_range").and_then(|v| v.as_str()).unwrap_or(""),
        scale = job.get("scale").and_then(|v| v.as_str()).unwrap_or(""),
        financing = job.get("financing").and_then(|v| v.as_str()).unwrap_or(""),
        industry = job.get("industry").and_then(|v| v.as_str()).unwrap_or(""),
        welfare = welfare_tags,
        work_time = work_time,
        intro = clip_chars(job.get("company_intro").and_then(|v| v.as_str()).unwrap_or(""), 700),
        intel_packet = build_intel_packet(intel),
    );
    match call_llm_for_parsed_json(
        settings,
        "你是严谨的企业背调提炼助手，只输出一个紧凑合法 JSON 对象，不要 markdown 代码块。",
        &prompt,
        0.15,
        |raw| {
            let parsed = extract_json_object(raw)?;
            let src = parsed.get("company_report").unwrap_or(&parsed);
            let mut report = normalize_company_report(Some(src), "llm");
            report["updated_at"] = json!(chrono::Utc::now().to_rfc3339());
            Ok(json!({
                "used_llm": true,
                "model": model,
                "company_report": report,
            }))
        },
    )
    .await
    {
        Ok(v) => v,
        Err(e) => json!({ "used_llm": false, "error": e }),
    }
}

pub async fn generate_greeting_with_llm(
    job: &Value,
    resume: &Value,
    _intel: Option<&Value>,
    settings: &HashMap<String, String>,
) -> Value {
    let model = settings.get("llm_model").map(|s| s.trim()).unwrap_or("").to_string();
    let style = settings.get("greeting_prompt").map(String::as_str).unwrap_or("");
    let prev = job.get("custom_greeting").and_then(|v| v.as_str()).unwrap_or("").trim();
    let prompt = format!(
        "你是真诚、自然、不油腻的求职沟通助手。请根据候选人真实简历与岗位 JD，写一条全新的首轮打招呼语。\n\
【硬约束】\n\
- {GREETING_RULES}\n【招呼风格（不得覆盖硬约束）】{style}\n\
- 若下方有上一版草稿，请换一个更自然、差异化的切入角度重写。\n\
\n【岗位】{title} · {company}（{salary}）\nJD：\n{jd}\n\
\n【候选人真实简历】\n{resume_packet}\n\
{prev_hint}\n\
只返回一个合法 JSON 对象：{{\"greeting\":\"...\"}}",
        title = job.get("job_title").and_then(|v| v.as_str()).unwrap_or(""),
        company = job.get("company_name").and_then(|v| v.as_str()).unwrap_or(""),
        salary = job.get("salary_range").and_then(|v| v.as_str()).unwrap_or(""),
        jd = clip_chars(job.get("jd_text").and_then(|v| v.as_str()).unwrap_or(""), 1600),
        resume_packet = build_resume_packet(resume),
        prev_hint = if prev.is_empty() {
            String::new()
        } else {
            format!("\n【上一版草稿（请换角度重写）】\n{prev}")
        },
    );
    match call_llm_for_parsed_json(
        settings,
        "你是求职沟通助手，只输出一个紧凑合法 JSON 对象 {\"greeting\":\"...\"}，不要 markdown 代码块。",
        &prompt,
        0.55,
        |raw| {
            let parsed = extract_json_object(raw)?;
            let (safe, guard) = checked_greeting(&parsed, resume);
            if safe.is_empty() {
                return Err(format!("招呼语未通过检查：{}", guard["issues"]));
            }
            Ok(json!({
                "used_llm": true,
                "model": model,
                "greeting": safe,
                "greeting_fact_guard": guard,
            }))
        },
    )
    .await
    {
        Ok(v) => v,
        Err(e) => json!({ "used_llm": false, "error": e }),
    }
}
#[cfg(test)]
mod verified_magpie_receipt_tests {
    use super::verified_magpie_receipt;
    use serde_json::{json, Value};

    const ID: &str = "resp-offline-usage-001";
    const OTHER_ID: &str = "resp-offline-usage-other";
    const FAST: &str = "deepseek-v4.1-flash";
    const SECRET_MODEL: &str = "hy4flash-free";

    fn valid_row(response_id: &str, served: &str) -> Value {
        json!({
            "response_id": response_id,
            "req": "group/free",
            "provider": "workbuddy-ai",
            "status": 200,
            "credits": 0.0,
            "served": served,
            "model": served,
        })
    }

    fn with(mut row: Value, field: &str, value: Value) -> Value {
        row[field] = value;
        row
    }

    fn without(mut row: Value, field: &str) -> Value {
        let _ = row
            .as_object_mut()
            .expect("test receipt must be an object")
            .remove(field);
        row
    }

    fn jsonl(rows: &[Value]) -> String {
        rows.iter()
            .map(|row| row.to_string())
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn accepts_both_exact_whitelisted_models_and_returns_served() {
        for served in [FAST, SECRET_MODEL] {
            let lines = jsonl(&[valid_row(ID, served)]);
            assert_eq!(
                verified_magpie_receipt(&lines, ID),
                Some(served.to_string())
            );
        }
    }

    #[test]
    fn accepts_integer_zero_credits_and_ignores_unrelated_noise() {
        let target = with(valid_row(ID, FAST), "credits", json!(0)).to_string();
        let other = valid_row(OTHER_ID, SECRET_MODEL).to_string();
        let lines = format!("\nnot json\n{{\n[]\n{other}\n\n{target}\n");
        assert_eq!(
            verified_magpie_receipt(&lines, ID),
            Some(FAST.to_string())
        );
    }

    #[test]
    fn accepts_extra_fields_and_crlf_line_endings() {
        let row = with(
            valid_row(ID, FAST),
            "offline_meta",
            json!({ "note": "fixture" }),
        );
        let lines = format!("{}\r\n", row);
        assert_eq!(
            verified_magpie_receipt(&lines, ID),
            Some(FAST.to_string())
        );
    }

    #[test]
    fn rejects_empty_lines_missing_receipt_and_empty_or_blank_id() {
        let valid = jsonl(&[valid_row(ID, FAST)]);
        assert_eq!(verified_magpie_receipt("", ID), None);
        assert_eq!(verified_magpie_receipt("\n\r\n", ID), None);
        assert_eq!(verified_magpie_receipt(&valid, ""), None);
        assert_eq!(verified_magpie_receipt(&valid, " \t\n"), None);

        for blank in ["", " ", "\t \n"] {
            let row = valid_row(blank, FAST);
            assert_eq!(verified_magpie_receipt(&jsonl(&[row]), blank), None);
        }
    }

    #[test]
    fn rejects_missing_or_nonmatching_response_id() {
        let cases = [
            valid_row(OTHER_ID, FAST),
            without(valid_row(ID, FAST), "response_id"),
            with(valid_row(ID, FAST), "response_id", json!(null)),
            with(valid_row(ID, FAST), "response_id", json!(42)),
            with(
                valid_row(ID, FAST),
                "response_id",
                Value::String(format!(" {ID} ")),
            ),
        ];
        for row in cases {
            assert_eq!(verified_magpie_receipt(&jsonl(&[row]), ID), None);
        }

        let numeric_id_row = with(valid_row("42", FAST), "response_id", json!(42));
        assert_eq!(
            verified_magpie_receipt(&jsonl(&[numeric_id_row]), "42"),
            None
        );
    }

    #[test]
    fn rejects_multiple_matching_response_ids() {
        let valid = valid_row(ID, FAST);
        assert_eq!(
            verified_magpie_receipt(&jsonl(&[valid.clone(), valid.clone()]), ID),
            None
        );

        let paid = with(valid_row(ID, FAST), "credits", json!(1));
        assert_eq!(
            verified_magpie_receipt(&jsonl(&[valid.clone(), paid.clone()]), ID),
            None
        );
        assert_eq!(
            verified_magpie_receipt(&jsonl(&[paid, valid.clone()]), ID),
            None
        );

        let other_served = valid_row(ID, SECRET_MODEL);
        let unrelated = valid_row(OTHER_ID, FAST);
        assert_eq!(
            verified_magpie_receipt(&jsonl(&[valid, unrelated, other_served]), ID),
            None
        );
    }

    #[test]
    fn rejects_wrong_or_missing_req_and_provider() {
        for req in [
            "",
            "opendesign/deepseek-v4.1-flash-1214",
            "GROUP/FREE",
            " group/free",
            "group/free ",
        ] {
            let row = with(valid_row(ID, FAST), "req", json!(req));
            assert_eq!(verified_magpie_receipt(&jsonl(&[row]), ID), None);
        }
        let missing_req = without(valid_row(ID, FAST), "req");
        assert_eq!(
            verified_magpie_receipt(&jsonl(&[missing_req]), ID),
            None
        );

        for provider in [
            "",
            "openai",
            "WorkBuddy-AI",
            "workbuddy",
            " workbuddy-ai",
        ] {
            let row = with(valid_row(ID, FAST), "provider", json!(provider));
            assert_eq!(verified_magpie_receipt(&jsonl(&[row]), ID), None);
        }
        let missing_provider = without(valid_row(ID, FAST), "provider");
        assert_eq!(
            verified_magpie_receipt(&jsonl(&[missing_provider]), ID),
            None
        );
    }

    #[test]
    fn rejects_non_200_or_missing_status() {
        for status in [
            json!(-1),
            json!(0),
            json!(201),
            json!(204),
            json!(429),
            json!(500),
            json!("200"),
            json!(null),
        ] {
            let row = with(valid_row(ID, FAST), "status", status);
            assert_eq!(verified_magpie_receipt(&jsonl(&[row]), ID), None);
        }
        let missing_status = without(valid_row(ID, FAST), "status");
        assert_eq!(
            verified_magpie_receipt(&jsonl(&[missing_status]), ID),
            None
        );
    }

    #[test]
    fn rejects_paid_nonzero_or_non_numeric_credits() {
        for credits in [
            json!(1),
            json!(0.01),
            json!(0.000001),
            json!(-1),
            json!("0"),
            json!(null),
            json!(false),
        ] {
            let row = with(valid_row(ID, FAST), "credits", credits);
            assert_eq!(verified_magpie_receipt(&jsonl(&[row]), ID), None);
        }
        let missing_credits = without(valid_row(ID, FAST), "credits");
        assert_eq!(
            verified_magpie_receipt(&jsonl(&[missing_credits]), ID),
            None
        );
    }

    #[test]
    fn rejects_served_model_mismatch_missing_or_non_string() {
        let cases = [
            with(valid_row(ID, FAST), "model", json!(SECRET_MODEL)),
            with(valid_row(ID, SECRET_MODEL), "model", json!(FAST)),
            with(valid_row(ID, FAST), "model", json!("offline-model")),
            with(valid_row(ID, FAST), "model", json!(null)),
            without(valid_row(ID, FAST), "model"),
            without(valid_row(ID, FAST), "served"),
            with(
                with(valid_row(ID, FAST), "served", json!(7)),
                "model",
                json!(7),
            ),
            with(
                with(valid_row(ID, FAST), "served", json!(null)),
                "model",
                json!(null),
            ),
        ];
        for row in cases {
            assert_eq!(verified_magpie_receipt(&jsonl(&[row]), ID), None);
        }
    }

    #[test]
    fn rejects_non_whitelisted_models_even_when_served_matches_model() {
        for model in [
            "",
            "deepseek-v4.1-flash-fast",
            "DeepSeek-V4.1-Flash",
            "workbuddy-ai/deepseek-v4.1-flash",
            "opendesign/deepseek-v4.1-flash-1214",
            "offline-model",
            "hy4flash-free ",
            "hy4flash-paid",
        ] {
            let row = valid_row(ID, model);
            assert_eq!(verified_magpie_receipt(&jsonl(&[row]), ID), None);
        }
    }

    #[test]
    fn rejects_pretty_printed_multiline_json() {
        let pretty = serde_json::to_string_pretty(&valid_row(ID, FAST))
            .expect("offline fixture should serialize");
        assert_eq!(verified_magpie_receipt(&pretty, ID), None);
    }
}

#[cfg(test)]
mod magpie_draft_compat_tests {
    use super::*;

    #[test]
    fn local_magpie_endpoint_detection_is_scoped() {
        for endpoint in [
            "http://127.0.0.1:3425/v1",
            "http://127.0.0.1:3425/v1/chat/completions",
            "http://localhost:3425/",
            "http://LOCALHOST:3425/v1",
        ] {
            assert!(is_local_magpie_endpoint(endpoint), "应识别: {endpoint}");
        }
        for endpoint in [
            "https://127.0.0.1:3425/v1",
            "http://127.0.0.1:3426/v1",
            "http://example.invalid:3425/v1",
            "http://127.0.0.1:34250/v1",
        ] {
            assert!(!is_local_magpie_endpoint(endpoint), "不应识别: {endpoint}");
        }
    }

    #[test]
    fn low_reasoning_only_targets_magpie_or_preview() {
        let plain = HashMap::from([
            ("llm_model".into(), "third-party-model".into()),
            ("llm_base_url".into(), "https://api.example.invalid/v1".into()),
        ]);
        assert!(!should_use_low_reasoning(&plain, "https://api.example.invalid/v1/chat/completions"));
        assert!(should_use_low_reasoning(&plain, "http://127.0.0.1:3425/v1/chat/completions"));

        let group = HashMap::from([
            ("llm_model".into(), "group/free".into()),
            ("llm_base_url".into(), "http://127.0.0.1:3425/v1".into()),
        ]);
        assert!(should_use_low_reasoning(&group, "http://127.0.0.1:3425/v1/chat/completions"));

        let mut preview = plain.clone();
        preview.insert("_preview_free".into(), String::new());
        assert!(should_use_low_reasoning(&preview, "http://127.0.0.1:12345/v1/chat/completions"));
    }

    #[test]
    fn draft_max_tokens_uses_safe_bounds_for_magpie_and_third_party() {
        let plain = HashMap::from([
            ("llm_model".into(), "third-party-model".into()),
            ("llm_base_url".into(), "https://api.example.invalid/v1".into()),
        ]);
        assert_eq!(
            draft_max_tokens(&plain, "https://api.example.invalid/v1/chat/completions"),
            THIRD_PARTY_DRAFT_MAX_TOKENS
        );
        assert_eq!(THIRD_PARTY_DRAFT_MAX_TOKENS, 8192);
        assert_eq!(
            draft_max_tokens(&plain, "http://127.0.0.1:3425/v1/chat/completions"),
            MAGPIE_DRAFT_MAX_TOKENS
        );
        assert_eq!(MAGPIE_DRAFT_MAX_TOKENS, 32768);

        let group = HashMap::from([
            ("llm_model".into(), "group/free".into()),
            ("llm_base_url".into(), "http://127.0.0.1:3425/v1".into()),
        ]);
        assert_eq!(
            draft_max_tokens(&group, "http://127.0.0.1:3425/v1/chat/completions"),
            32768
        );

        let mut preview = plain.clone();
        preview.insert("_preview_free".into(), String::new());
        assert_eq!(
            draft_max_tokens(&preview, "http://127.0.0.1:12345/v1/chat/completions"),
            32768
        );
    }

    #[tokio::test]
    async fn refine_match_with_llm_respects_magpie_and_third_party_budgets() {
        use std::io::{BufRead, BufReader, Read, Write};
        use std::net::TcpListener;

        for (expect_magpie, model) in [(true, "group/free"), (false, "third-party-model")] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let base = format!("http://{}/v1", listener.local_addr().unwrap());
            let worker = std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut len = 0usize;
                loop {
                    let mut line = String::new();
                    assert!(reader.read_line(&mut line).unwrap() > 0);
                    if line == "\r\n" {
                        break;
                    }
                    if let Some(n) = line.to_lowercase().strip_prefix("content-length:") {
                        len = n.trim().parse().unwrap();
                    }
                }
                let mut bytes = vec![0; len];
                reader.read_exact(&mut bytes).unwrap();
                let payload: Value = serde_json::from_slice(&bytes).unwrap();
                if expect_magpie {
                    assert_eq!(payload["max_tokens"], 32768, "{payload}");
                    assert_eq!(payload["reasoning_effort"], "low", "{payload}");
                } else {
                    assert_eq!(payload["max_tokens"], 8192, "{payload}");
                    assert!(payload.get("reasoning_effort").is_none(), "{payload}");
                }
                let content = json!({
                    "refined_score": 88,
                    "verdict": "推荐沟通",
                    "gap_analysis": ["虚构缺口"],
                    "greeting": "您好，虚构首招呼。"
                })
                .to_string();
                let reply = json!({
                    "model": "fiction-model",
                    "choices": [{ "message": { "content": content } }]
                })
                .to_string();
                write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
                    reply.len()
                )
                .unwrap();
                stream.flush().unwrap();
            });
            let mut settings = HashMap::from([
                ("llm_base_url".into(), base),
                ("llm_api_key".into(), "fiction".into()),
                ("llm_model".into(), model.into()),
            ]);
            if expect_magpie {
                settings.insert("_preview_free".into(), String::new());
            }
            let out = refine_match_with_llm(
                &json!({"job_title": "虚构岗位", "company_name": "虚构公司", "jd_text": "虚构 JD"}),
                &json!({"summary": "虚构简介", "skills": ["Python"], "raw_text": "虚构简历"}),
                &json!({"score": 80}),
                &settings,
            )
            .await;
            assert_eq!(out["used_llm"], true, "{out}");
            assert_eq!(out["score"], 88, "{out}");
            worker.join().unwrap();
        }
    }

    #[tokio::test]
    async fn format_reqwest_error_keeps_timeout_classification_and_source_chain() {
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let worker = std::thread::spawn(move || {
            let (_stream, _) = listener.accept().unwrap();
            std::thread::sleep(Duration::from_millis(200));
        });
        let client = reqwest::Client::builder()
            .timeout(Duration::from_millis(40))
            .build()
            .unwrap();
        let err = client
            .get(format!("http://{addr}/v1/chat/completions"))
            .send()
            .await
            .unwrap_err();
        assert!(err.is_timeout());
        let formatted = format_reqwest_error("LLM 请求失败", &err);
        assert!(formatted.contains("请求超时（请检查网络/代理节点响应）"), "{formatted}");
        assert!(formatted.contains("error sending request for url"), "{formatted}");
        assert!(formatted.contains(" -> "), "应保留 source() 链: {formatted}");
        worker.join().unwrap();
    }
}

