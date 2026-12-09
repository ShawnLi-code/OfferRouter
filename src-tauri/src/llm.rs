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
        .timeout(Duration::from_secs(65))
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

fn format_reqwest_error(prefix: &str, err: &reqwest::Error) -> String {
    use std::error::Error as _;
    let mut chain = Vec::new();
    let mut cur = err.source();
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
    if chain.is_empty() {
        format!("{prefix}：{hint}（{err}）")
    } else {
        format!("{prefix}：{hint}（{}）", chain.join(" -> "))
    }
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

    let res = client
        .post(&url)
        .header("Authorization", format!("Bearer {api_key}"))
        .json(&json!({
            "model": model,
            "temperature": 0.3,
            "max_tokens": 4096,
            "messages": [
                { "role": "system", "content": "你是求职匹配复核助手，只输出合法 JSON，不要输出思考过程。" },
                { "role": "user", "content": prompt }
            ]
        }))
        .send()
        .await;

    let Ok(resp) = res else {
        return json!({
            "used_llm": false,
            "reason": format!("LLM 请求超时或网络异常: {}", res.unwrap_err()),
            "score": base_score,
        });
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
    let match_score = (core + skill + business).clamp(0, 100);
    let verdict = parsed
        .get("match_verdict")
        .and_then(|v| v.as_str())
        .filter(|v| matches!(*v, "强烈推荐" | "值得沟通" | "谨慎考虑" | "不匹配"))
        .unwrap_or_else(|| score_verdict(match_score))
        .to_string();
    let generated_greeting = clip_chars(
        parsed
            .get("greeting")
            .and_then(|v| v.as_str())
            .unwrap_or(""),
        110,
    );
    let greeting_guard = fact_guard_check(resume, &json!(generated_greeting));
    let greeting = if greeting_guard
        .get("passed")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
    {
        generated_greeting
    } else {
        String::new()
    };
    let probe_questions = string_array(parsed.get("probe_questions"), 3);
    let company_report = normalize_company_report(parsed.get("company_report"), "llm");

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
        "match_reason": clip_chars(
            parsed.get("match_reason").and_then(|v| v.as_str()).unwrap_or(""),
            60,
        ),
        "matched_points": string_array(parsed.get("matched_points"), 10),
        "gap_points": string_array(parsed.get("gap_points"), 10),
        "greeting": greeting,
        "greeting_fact_guard": greeting_guard,
        "probe_questions": probe_questions,
        "company_report": company_report,
    }))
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

    let resume_packet = json!({
        "candidate_name": resume.get("candidate_name").cloned().unwrap_or(json!("")),
        "years_label": resume.get("years_label").cloned().unwrap_or(json!("")),
        "summary": clip_chars(resume.get("summary").and_then(|v| v.as_str()).unwrap_or(""), 500),
        "skills": resume.get("skills").cloned().unwrap_or(json!([])),
        "experiences": resume.get("experiences").cloned().unwrap_or(json!([])),
        "projects": resume.get("projects").cloned().unwrap_or(json!([])),
        "education": resume.get("education").cloned().unwrap_or(json!([])),
        "raw_text_excerpt": clip_chars(resume.get("raw_text").and_then(|v| v.as_str()).unwrap_or(""), 1400),
    });

    let intel_packet = intel.map(|i| {
        json!({
            "registered_name": i.get("registered_name").cloned().unwrap_or(json!("")),
            "credit": i.get("credit").cloned().unwrap_or(json!({})),
            "reputation": i.get("reputation").cloned().unwrap_or(json!({})),
            "summary": clip_chars(i.get("summary").and_then(|v| v.as_str()).unwrap_or(""), 240),
            "company_report": i.get("company_report").cloned().unwrap_or(json!({})),
            "snippets": i.get("snippets").and_then(|v| v.as_array()).map(|arr| {
                arr.iter().take(6).map(|s| json!({
                    "title": s.get("title").cloned().unwrap_or(json!("")),
                    "snippet": clip_chars(s.get("snippet").and_then(|v| v.as_str()).unwrap_or(""), 220),
                    "url": s.get("url").cloned().unwrap_or(json!("")),
                    "kind": s.get("kind").cloned().unwrap_or(json!("reputation")),
                })).collect::<Vec<_>>()
            }).unwrap_or_default(),
        })
    }).unwrap_or_else(|| json!({}));

    let prompt = format!(
        "你是严谨的求职匹配与雇主背调助手。请一次完成匹配评分、沟通建议与企业背调提炼。\n\
\n【固定评分 Rubric，必须分别给分并由 rubric 字段返回】\n\
1. core_responsibility：核心职责契合 0-40 分，必须逐条对照 JD 原话与简历真实职责；\n\
2. skill_match：技能实战匹配 0-35 分，只按简历中真实出现并有实践描述的技术栈给分；\n\
3. business_seniority：业务场景与资历 0-25 分，结合行业场景、年限、团队规模评估。\n\
match_score 由以上三项相加（0-100），不得另造分数。\n\
\n【防幻觉铁律】\n\
- 严禁编造简历中未出现的公司、任职年限、技术栈、项目或业绩；不确定就不写。\n\
- greeting 必须自然像真人在招聘平台打字，<=110 字，禁止“您好！看到贵司在招……”等空泛模板腔，禁止列表符号和夸大承诺。\n\
- probe_questions 必须针对本岗位的真实工作内容、团队配置、福利作息或业务现状，恰好 3 条。\n\
- company_report 只能依据下方 Boss 原生信息和检索片段提炼；没有证据的字段必须逐字输出「{unknown}」。\n\
- 若 intel_packet.company_report 已有核实结论，可复用其中内容；仍不得添加任何未在下文出现的链接。\n\
- sources 只能引用下方提供的 URL，不得编造链接；kind 只能是 business / welfare / credit / reputation。\n\
\n【岗位原始信息】\n\
标题：{job_title}\n公司：{company_name}\n城市：{city}\n薪资：{salary}\n经验：{experience}\n规模：{scale}\n融资：{financing}\n行业：{industry}\n\
Boss 福利标签：{welfare}\n工作时间线索：{work_time}\n公司简介：\n{intro}\nJD：\n{jd}\n\
\n【候选人真实简历】\n{resume_packet}\n\
\n【企业背调原始片段（可能为空）】\n{intel_packet}\n\
\n只返回一个合法 JSON 对象，不要 Markdown 代码块，格式必须严格如下：\n\
{{\"rubric\":{{\"core_responsibility\":0,\"skill_match\":0,\"business_seniority\":0}},\
\"match_score\":0,\"match_verdict\":\"强烈推荐|值得沟通|谨慎考虑|不匹配\",\
\"match_reason\":\"一句话客观评价(<=60字)\",\"matched_points\":[\"...\"],\"gap_points\":[\"...\"],\
\"greeting\":\"自然真人感首轮打招呼语(<=110字)\",\"probe_questions\":[\"追问1\",\"追问2\",\"追问3\"],\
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
    for attempt in 0..2 {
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
                "temperature": 0.2,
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
    let client = shared_llm_client()?;

    let mut last_err = String::new();
    for attempt in 0..2 {
        let sys_msg = if attempt == 0 {
            sys_msg_primary
        } else {
            "只输出一行精简合法 JSON，严禁多余文字或思考说明，保证 JSON 完整闭合。"
        };
        let response = client
            .post(&url)
            .header("Authorization", format!("Bearer {api_key}"))
            .json(&json!({
                "model": model,
                "temperature": temperature,
                "max_tokens": 8192,
                "messages": [
                    { "role": "system", "content": sys_msg },
                    { "role": "user", "content": prompt }
                ]
            }))
            .send()
            .await
            .map_err(|e| format!("LLM 请求失败: {e}"))?;
        if !response.status().is_success() {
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
            Ok(v) => return Ok(v),
            Err(e) => last_err = e,
        }
    }
    Err(last_err)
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
                    arr.iter().take(6).map(|s| json!({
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
    let match_score = (core + skill + business).clamp(0, 100);
    let verdict = parsed
        .get("match_verdict")
        .and_then(|v| v.as_str())
        .filter(|v| matches!(*v, "强烈推荐" | "值得沟通" | "谨慎考虑" | "不匹配"))
        .unwrap_or_else(|| score_verdict(match_score))
        .to_string();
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
        "match_reason": clip_chars(
            parsed.get("match_reason").and_then(|v| v.as_str()).unwrap_or(""),
            80,
        ),
        "matched_points": string_array(parsed.get("matched_points"), 10),
        "gap_points": string_array(parsed.get("gap_points"), 10),
        "probe_questions": string_array(parsed.get("probe_questions"), 3),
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
        "你是严谨的求职匹配顾问。请**只做岗位匹配深度评估与 3 条针对性追问**（无需生成打招呼语或企业背调）。\n\
\n【固定评分 Rubric，必须分别给分并由 rubric 字段返回】\n\
1. core_responsibility：核心职责契合 0-40 分，必须逐条对照 JD 原话与简历真实职责；\n\
2. skill_match：技能实战匹配 0-35 分，只按简历中真实出现并有实践描述的技术栈给分；\n\
3. business_seniority：业务场景与资历 0-25 分，结合行业场景、年限、团队规模评估。\n\
match_score 由以上三项相加（0-100），不得另造分数。\n\
- 严禁编造简历中未出现的经历；probe_questions 恰好 3 条，直击本岗核心业务/加班作息/外包驻场或晋升。\n\
\n【岗位】标题：{title} | 公司：{company} | 城市：{city} | 薪资：{salary} | 经验：{exp} | 规模：{scale} | 行业：{industry}\n\
JD：\n{jd}\n\
\n【候选人真实简历】\n{resume_packet}\n\
\n【已知企业背景摘要】\n{intel_hint}\n\
\n只返回一个合法 JSON 对象，格式严格如下：\n\
{{\"rubric\":{{\"core_responsibility\":0,\"skill_match\":0,\"business_seniority\":0}},\
\"match_score\":0,\"match_verdict\":\"强烈推荐|值得沟通|谨慎考虑|不匹配\",\
\"match_reason\":\"一句话客观评价(<=80字)\",\"matched_points\":[\"...\"],\"gap_points\":[\"...\"],\
\"probe_questions\":[\"追问1\",\"追问2\",\"追问3\"]}}",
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
        0.2,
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
        "你是严谨的企业背调信息提炼助手。请**仅根据下方 Boss 原始信息与联网检索片段提炼企业背调报告**，严禁编造。\n\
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
    let prev = job.get("custom_greeting").and_then(|v| v.as_str()).unwrap_or("").trim();
    let prompt = format!(
        "你是真诚、自然、不油腻的求职沟通助手。请根据候选人真实简历与岗位 JD，写一条全新的首轮打招呼语。\n\
【硬约束】\n\
- 严格 <=110 字，像真人在招聘软件打字，切忌「您好！看到贵司在招……」这类空洞套话，不要列点符号。\n\
- 严禁编造简历中未出现的公司、年限、技能、项目或业绩；聚焦 1-2 个和 JD 最贴合的真实实战亮点。\n\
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
            let generated = clip_chars(
                parsed.get("greeting").and_then(|v| v.as_str()).unwrap_or(""),
                110,
            );
            if generated.trim().is_empty() {
                return Err("模型未返回有效招呼语".to_string());
            }
            let guard = fact_guard_check(resume, &json!(generated));
            let safe = if guard.get("passed").and_then(|v| v.as_bool()).unwrap_or(false) {
                generated
            } else {
                String::new()
            };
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
