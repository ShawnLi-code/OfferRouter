use crate::profiles::{
    extract_dynamic_resume_capabilities, get_job_profile_preset, known_china_cities,
    matches_alias_lower, parse_keyword_list, CapabilityItem, JobProfilePreset,
};
use regex::Regex;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

pub const DEFAULT_TARGET_ROLES: &[&str] = &[
    "AI应用测试",
    "AI测试",
    "软件测试",
    "测试工程师",
    "AI评测",
    "大模型测试工程师",
    "模型评测工程师",
    "AI训练师",
    "提示词工程师",
];

fn cluster_label(cluster: &str) -> &'static str {
    match cluster {
        "core_qa" => "功能与全流程质量保障",
        "automation_api" => "接口与自动化工程",
        "perf_infra" => "性能/SQL/Linux定位",
        "ai_eval" => "AI/大模型/RAG/Prompt评测",
        "backend_lang" => "服务端语言与框架",
        "data_storage" => "数据库与缓存架构",
        "distributed" => "微服务与高并发架构",
        "infra_ops" => "容器化与云原生运维",
        "fe_core" => "前端基础与TypeScript",
        "fe_framework" => "主流前端框架(React/Vue)",
        "fe_eng" => "前端工程化与构建",
        "fe_cross" => "跨端与小程序研发",
        "fe_perf" => "前端性能优化与可视化",
        "ai_core" => "大模型原理与多模态",
        "ai_framework" => "深度学习训练框架",
        "ai_train" => "模型微调与对齐",
        "ai_app" => "Agent与RAG工程",
        "ai_infra" => "模型推理加速与部署",
        "ai_domain" => "NLP/CV/语音算法",
        "pm_core" => "需求分析与原型规划",
        "pm_domain" => "B端/C端业务产品",
        "pm_ai" => "AI产品与工作流设计",
        "pm_data" => "数据分析与商业化",
        "ops_user" => "用户与私域运营",
        "ops_content" => "内容与新媒体运营",
        "ops_growth" => "活动策划与投放增长",
        "ops_ecom" => "电商与达人合作",
        "ops_data" => "运营数据复盘与推进",
        "design_ui" => "UI视觉与设计规范",
        "design_ux" => "UX交互与体验架构",
        "design_tool" => "专业设计工具链",
        "design_plus" => "动效与AIGC创意设计",
        "custom_resume" => "简历核心技能命中",
        _ => "核心岗位能力",
    }
}

pub fn is_voice_outbound_job(job: &Value) -> bool {
    static STRONG_RE: OnceLock<Regex> = OnceLock::new();
    static WEAK_CN_RE: OnceLock<Regex> = OnceLock::new();
    static VOICE_SEARCH_RE: OnceLock<Regex> = OnceLock::new();
    static AI_CTX_RE: OnceLock<Regex> = OnceLock::new();

    let title = job.get("job_title").and_then(|v| v.as_str()).unwrap_or("");
    let jd = job.get("jd_text").and_then(|v| v.as_str()).unwrap_or("");
    let query = job.get("matched_query").and_then(|v| v.as_str()).unwrap_or("");
    let hay = format!("{title}\n{jd}");
    let strong_re = STRONG_RE.get_or_init(|| {
        Regex::new(r"(?i)(?:AI|智能)?外呼|外呼机器人|语音机器人|智能音箱|语音助手|语音交互|智能语音|对话机器人|全双工|barge-in|freeswitch|sip\s*信令|voip|呼叫中心|语音合成|语音识别|语音唤醒|降噪.*语音|语音.*打断|asr.*tts|tts.*asr").unwrap()
    });
    if strong_re.is_match(&hay) {
        return true;
    }
    let hay_low = hay.to_lowercase();
    let weak_ascii = ["asr", "tts", "vad", "wer", "cer", "sip", "webrtc"]
        .iter()
        .any(|tok| crate::profiles::contains_ascii_token_boundary(&hay_low, tok));
    let weak_cn = WEAK_CN_RE
        .get_or_init(|| Regex::new(r"语音测试|音频测试|智能客服|声学测试").unwrap())
        .is_match(&hay);
    let from_voice_search = VOICE_SEARCH_RE
        .get_or_init(|| Regex::new(r"语音|外呼|音箱|ASR|TTS|呼叫中心|对话机器人|智能客服").unwrap())
        .is_match(query);
    if (weak_ascii || weak_cn)
        && (from_voice_search
            || AI_CTX_RE
                .get_or_init(|| Regex::new(r"(?i)ai|大模型|llm|机器人|音箱|智能体|agent|语音|对话").unwrap())
                .is_match(&hay))
    {
        return true;
    }
    false
}

fn has_capability(lower_text: &str, cap: &CapabilityItem) -> bool {
    cap.aliases.iter().any(|a| matches_alias_lower(lower_text, &a.to_lowercase()))
}

fn split_must_vs_bonus(jd_text: &str) -> (String, String, String) {
    static SPLIT_RE: OnceLock<Regex> = OnceLock::new();
    static BONUS_RE: OnceLock<Regex> = OnceLock::new();
    static DUTY_RE: OnceLock<Regex> = OnceLock::new();

    let split_re = SPLIT_RE.get_or_init(|| Regex::new(r"[\r\n。；;]+").unwrap());
    let bonus_re = BONUS_RE.get_or_init(|| Regex::new(r"加分|优先|了解即可|有.*经验者优先").unwrap());
    let duty_re = DUTY_RE.get_or_init(|| Regex::new(r"负责|承担|设计|编写|执行|搭建|主导|推动|评测|优化").unwrap());

    let mut must_lines = Vec::new();
    let mut bonus_lines = Vec::new();
    let mut duty_lines = Vec::new();
    let mut all_lines = Vec::new();

    for raw in split_re.split(jd_text) {
        let line = raw.trim();
        if line.is_empty() { continue; }
        all_lines.push(line);
        if bonus_re.is_match(line) {
            bonus_lines.push(line);
        } else if duty_re.is_match(line) {
            duty_lines.push(line);
            must_lines.push(line);
        } else {
            must_lines.push(line);
        }
    }
    let d_src = if duty_lines.is_empty() { all_lines } else { duty_lines };
    (
        must_lines.join("\n").to_lowercase(),
        bonus_lines.join("\n").to_lowercase(),
        d_src.join("\n").to_lowercase(),
    )
}

#[derive(Debug, Clone)]
pub struct ParsedSalary {
    pub min: Option<f64>,
    pub max: Option<f64>,
    pub mid: Option<f64>,
    pub raw: String,
    pub unit: &'static str,
}

fn round1(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

pub fn parse_salary_range_k(salary_text: &str) -> ParsedSalary {
    let raw = salary_text.trim().to_string();
    if raw.is_empty() || raw.contains("面议") {
        return ParsedSalary { min: None, max: None, mid: None, raw, unit: "UNKNOWN" };
    }
    static DAY_RANGE_RE: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| Regex::new(r"(\d+(?:\.\d+)?)\s*[-~到至]\s*(\d+(?:\.\d+)?)\s*元?\s*/\s*天").unwrap());
    if let Some(c) = DAY_RANGE_RE.captures(&raw) {
        let min = round1((c[1].parse::<f64>().unwrap_or(0.0) * 21.75) / 1000.0);
        let max = round1((c[2].parse::<f64>().unwrap_or(0.0) * 21.75) / 1000.0);
        return ParsedSalary { min: Some(min), max: Some(max), mid: Some(round1((min + max) / 2.0)), raw, unit: "DAY" };
    }
    static DAY_SINGLE_RE: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| Regex::new(r"(\d+(?:\.\d+)?)\s*元\s*/\s*天").unwrap());
    if let Some(c) = DAY_SINGLE_RE.captures(&raw) {
        let k = round1((c[1].parse::<f64>().unwrap_or(0.0) * 21.75) / 1000.0);
        return ParsedSalary { min: Some(k), max: Some(k), mid: Some(k), raw, unit: "DAY" };
    }
    static RANGE_K_RE: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| Regex::new(r"(\d+(?:\.\d+)?)\s*[-~到至]\s*(\d+(?:\.\d+)?)\s*[kK千]").unwrap());
    if let Some(c) = RANGE_K_RE.captures(&raw) {
        let min = c[1].parse::<f64>().unwrap_or(0.0);
        let max = c[2].parse::<f64>().unwrap_or(0.0);
        return ParsedSalary { min: Some(min), max: Some(max), mid: Some(round1((min + max) / 2.0)), raw, unit: "K" };
    }
    static RANGE_YUAN_RE: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| Regex::new(r"(\d{4,5})\s*[-~到至]\s*(\d{4,5})").unwrap());
    if let Some(c) = RANGE_YUAN_RE.captures(&raw) {
        let min = round1(c[1].parse::<f64>().unwrap_or(0.0) / 1000.0);
        let max = round1(c[2].parse::<f64>().unwrap_or(0.0) / 1000.0);
        return ParsedSalary { min: Some(min), max: Some(max), mid: Some(round1((min + max) / 2.0)), raw, unit: "YUAN" };
    }
    static SINGLE_K_RE: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| Regex::new(r"(\d+(?:\.\d+)?)\s*[kK千]").unwrap());
    if let Some(c) = SINGLE_K_RE.captures(&raw) {
        let k = c[1].parse::<f64>().unwrap_or(0.0);
        return ParsedSalary { min: Some(k), max: Some(k), mid: Some(k), raw, unit: "K" };
    }
    ParsedSalary { min: None, max: None, mid: None, raw, unit: "UNKNOWN" }
}

fn setting_str<'a>(settings: &'a HashMap<String, String>, key: &str) -> Option<&'a str> {
    settings.get(key).map(|s| s.as_str()).filter(|s| !s.is_empty())
}

fn setting_num(settings: &HashMap<String, String>, key: &str) -> Option<f64> {
    setting_str(settings, key).and_then(|s| s.parse::<f64>().ok())
}

pub fn evaluate_salary_fit(salary_text: &str, settings: &HashMap<String, String>) -> Value {
    let preset = settings.get("job_profile_preset").map(|s| s.as_str()).unwrap_or("");
    let is_legacy_qa = preset.is_empty() || preset == "qa_ai";

    let min_salary_k = setting_num(settings, "filter_min_salary_k").unwrap_or(if is_legacy_qa { 7.0 } else { 0.0 });
    let target_min_k = setting_num(settings, "target_salary_min_k").unwrap_or(if is_legacy_qa { 9.0 } else { 0.0 });
    let target_max_k = setting_num(settings, "target_salary_max_k").unwrap_or(if is_legacy_qa { 12.0 } else { 0.0 });

    let parsed = parse_salary_range_k(salary_text);
    let Some(p_min) = parsed.min else {
        return json!({
            "min": Value::Null, "max": Value::Null, "mid": Value::Null, "raw": parsed.raw, "unit": parsed.unit,
            "tier": "UNKNOWN",
            "label": if parsed.raw.is_empty() { "面议" } else { &parsed.raw },
            "highlighted": false,
            "below_min": false,
            "weight_bonus": 0,
            "rank": 1,
        });
    };

    if min_salary_k > 0.0 && p_min < min_salary_k {
        return json!({
            "min": p_min, "max": parsed.max, "mid": parsed.mid, "raw": parsed.raw, "unit": parsed.unit,
            "tier": "BELOW_MIN",
            "label": format!("低于{}K", min_salary_k as i64),
            "highlighted": false,
            "below_min": true,
            "weight_bonus": -15,
            "rank": 0,
        });
    }

    if target_min_k <= 0.0 || target_max_k <= 0.0 || target_max_k < target_min_k {
        return json!({
            "min": p_min, "max": parsed.max, "mid": parsed.mid, "raw": parsed.raw, "unit": parsed.unit,
            "tier": "OPEN",
            "label": if parsed.raw.is_empty() { "薪资达标" } else { &parsed.raw },
            "highlighted": false,
            "below_min": false,
            "weight_bonus": 0,
            "rank": 2,
        });
    }

    let eff_max = parsed.max.unwrap_or(p_min);
    let p_mid = parsed.mid.unwrap_or(p_min);
    let overlap = (eff_max.min(target_max_k) - p_min.max(target_min_k)).max(0.0);
    let inside_strict = p_min >= target_min_k && eff_max <= target_max_k;
    let centered_core = p_mid >= target_min_k
        && p_mid <= target_max_k
        && p_min >= target_min_k - 1.0
        && eff_max <= target_max_k + 1.0
        && overlap >= 2.0;

    if inside_strict || centered_core {
        return json!({
            "min": p_min, "max": parsed.max, "mid": parsed.mid, "raw": parsed.raw, "unit": parsed.unit,
            "tier": "TARGET_EXACT",
            "label": format!("{}-{}K理想薪资", target_min_k as i64, target_max_k as i64),
            "highlighted": true,
            "below_min": false,
            "weight_bonus": 14,
            "rank": 4,
        });
    }

    let covers_ideal = overlap >= 1.0 && p_min >= target_min_k - 1.0 && eff_max <= target_max_k + 4.0;
    if covers_ideal {
        return json!({
            "min": p_min, "max": parsed.max, "mid": parsed.mid, "raw": parsed.raw, "unit": parsed.unit,
            "tier": "TARGET_COVER",
            "label": format!("覆盖{}-{}K", target_min_k as i64, target_max_k as i64),
            "highlighted": true,
            "below_min": false,
            "weight_bonus": 9,
            "rank": 3,
        });
    }

    if eff_max <= target_min_k + 1.0 && p_min < target_min_k {
        return json!({
            "min": p_min, "max": parsed.max, "mid": parsed.mid, "raw": parsed.raw, "unit": parsed.unit,
            "tier": "LOWER_OK",
            "label": format!("{}-{}K过渡", min_salary_k as i64, target_min_k as i64),
            "highlighted": false,
            "below_min": false,
            "weight_bonus": -3,
            "rank": 1,
        });
    }

    json!({
        "min": p_min, "max": parsed.max, "mid": parsed.mid, "raw": parsed.raw, "unit": parsed.unit,
        "tier": if p_min > target_max_k { "ABOVE_TARGET" } else { "OVERLAP_WIDE" },
        "label": if p_min > target_max_k { "高薪竞聘" } else { "区间偏宽" },
        "highlighted": false,
        "below_min": false,
        "weight_bonus": if p_min >= target_min_k && p_min <= target_max_k { 3 } else { 0 },
        "rank": 2,
    })
}

pub fn parse_allowed_cities(settings: &HashMap<String, String>) -> Vec<String> {
    if let Some(raw_expected) = settings.get("expected_cities") {
        let trimmed = raw_expected.trim();
        if !trimmed.is_empty() {
            let cleaned: Vec<String> = parse_keyword_list(trimmed)
                .into_iter()
                .map(|c| c.trim_end_matches('市').trim().to_string())
                .filter(|c| !c.is_empty())
                .collect();
            if cleaned.iter().any(|c| c == "全国") {
                return Vec::new();
            }
            if !cleaned.is_empty() {
                return cleaned;
            }
        }
    }
    if let Some(city_name) = settings.get("search_city_name") {
        let s = city_name.trim_end_matches('市').trim();
        if s.is_empty() || s == "全国" {
            return Vec::new();
        }
        return vec![s.to_string()];
    }
    let preset = settings.get("job_profile_preset").map(|s| s.as_str()).unwrap_or("");
    if !preset.is_empty() && preset != "qa_ai" {
        return Vec::new();
    }
    vec!["广州".to_string()]
}

pub fn detect_explicit_remote_city(job: &Value, settings: &HashMap<String, String>) -> String {
    let allowed = parse_allowed_cities(settings);
    if allowed.is_empty() {
        return String::new();
    }
    let allowed_set: HashSet<&str> = allowed.iter().map(|s| s.as_str()).collect();
    let title = job.get("job_title").and_then(|v| v.as_str()).unwrap_or("");
    let jd_head: String = job.get("jd_text").and_then(|v| v.as_str()).unwrap_or("").chars().take(260).collect();
    let work_addr = job.get("work_address").and_then(|v| v.as_str()).unwrap_or("").trim();
    let job_city = job.get("city").and_then(|v| v.as_str()).unwrap_or("").trim().trim_end_matches('市').trim();

    let all_cities = known_china_cities();
    let others: Vec<&str> = all_cities.into_iter().filter(|c| !allowed_set.contains(c)).collect();
    if others.is_empty() {
        return String::new();
    }
    let others_alt = others.join("|");
    let contains_allowed = |text: &str| allowed.iter().any(|c| text.contains(c.as_str()));

    let explicit_re = Regex::new(&format!(r"(?i)(?:base|工作地点|办公地点|驻地|常驻)[:：\s【\(]*?(?:在)?({others_alt})")).unwrap();
    let title_bracket_re = Regex::new(&format!(r"(?i)[【\(（]base\s*({others_alt})[】\)）]?")).unwrap();
    if let Some(m) = explicit_re.captures(title).or_else(|| title_bracket_re.captures(title)) {
        if let Some(g) = m.get(1) {
            return g.as_str().to_string();
        }
    }
    if let Some(m) = explicit_re.captures(&jd_head) {
        if !contains_allowed(&jd_head) {
            if let Some(g) = m.get(1) {
                return g.as_str().to_string();
            }
        }
    }
    let branch_re = Regex::new(&format!(r"({others_alt})(?:公司|翻译|项目|分部|研发)?[|｜·]")).unwrap();
    if let Some(m) = branch_re.captures(title) {
        if !contains_allowed(work_addr) && !allowed_set.contains(job_city) {
            if let Some(g) = m.get(1) {
                return g.as_str().to_string();
            }
        }
    }
    if !work_addr.is_empty() && !contains_allowed(work_addr) {
        if let Some(&c) = others.iter().find(|&&c| work_addr.contains(&format!("{c}市")) || work_addr.starts_with(c)) {
            return c.to_string();
        }
    }
    if !job_city.is_empty() && others.contains(&job_city) {
        return job_city.to_string();
    }
    String::new()
}

#[derive(Debug, Clone)]
pub struct ExpRange {
    pub min: i64,
    pub max: i64,
    pub label: String,
    pub is_campus: bool,
    pub is_intern: bool,
}

pub fn parse_experience_years(exp_text: &str, jd_text: &str) -> ExpRange {
    let raw_exp = exp_text.trim();
    let jd_re = Regex::new(r"(\d+\s*[-~到至]\s*\d+\s*年|\d+\s*年以上|1年以内|经验不限)").unwrap();
    let combined = if !raw_exp.is_empty() {
        raw_exp.to_string()
    } else {
        jd_re.find(jd_text).map(|m| m.as_str().to_string()).unwrap_or_default()
    };
    if Regex::new(r"经验不限|不限经验").unwrap().is_match(raw_exp) {
        return ExpRange {
            min: 0, max: 3,
            label: if raw_exp.is_empty() { "经验不限".to_string() } else { raw_exp.to_string() },
            is_campus: false, is_intern: false,
        };
    }
    if Regex::new(r"在校|应届").unwrap().is_match(raw_exp) {
        return ExpRange { min: 0, max: 1, label: raw_exp.to_string(), is_campus: true, is_intern: false };
    }
    if Regex::new(r"(天/周|个月)").unwrap().is_match(raw_exp) {
        return ExpRange { min: 0, max: 1, label: raw_exp.to_string(), is_campus: false, is_intern: true };
    }
    let range_re = Regex::new(r"(\d+)\s*[-~到至]\s*(\d+)\s*年").unwrap();
    if let Some(c) = range_re.captures(&combined) {
        let min = c[1].parse::<i64>().unwrap_or(1);
        let max = c[2].parse::<i64>().unwrap_or(3);
        return ExpRange { min, max, label: format!("{min}-{max}年"), is_campus: false, is_intern: false };
    }
    let plus_re = Regex::new(r"(\d+)\s*年以上").unwrap();
    if let Some(c) = plus_re.captures(&combined) {
        let min = c[1].parse::<i64>().unwrap_or(1);
        return ExpRange { min, max: 99, label: format!("{min}年以上"), is_campus: false, is_intern: false };
    }
    if Regex::new(r"1年以内|1年以下").unwrap().is_match(&combined) {
        return ExpRange { min: 0, max: 1, label: "1年以内".to_string(), is_campus: false, is_intern: false };
    }
    ExpRange {
        min: 1, max: 3,
        label: if raw_exp.is_empty() { "1-3年".to_string() } else { raw_exp.to_string() },
        is_campus: false, is_intern: false,
    }
}

fn get_candidate_years(resume: &Value) -> i64 {
    let lbl = resume.get("years_label").and_then(|v| v.as_str()).unwrap_or("");
    let re = Regex::new(r"(\d+)").unwrap();
    if let Some(c) = re.captures(lbl) {
        if let Ok(n) = c[1].parse::<i64>() {
            return n;
        }
    }
    let exps_len = resume.get("experiences").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0);
    if exps_len >= 2 { 2 } else { 1 }
}

fn resume_skills_vec(resume: &Value) -> Vec<String> {
    resume
        .get("skills")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.trim().to_string())).filter(|s| !s.is_empty()).collect())
        .unwrap_or_default()
}

pub fn evaluate_job_eligibility(
    job: &Value,
    settings: &HashMap<String, String>,
    resume: Option<&Value>,
) -> Value {
    let title = job.get("job_title").and_then(|v| v.as_str()).unwrap_or("").trim();
    let jd = job.get("jd_text").and_then(|v| v.as_str()).unwrap_or("").trim();
    let exp_req = job.get("experience_req").and_then(|v| v.as_str()).unwrap_or("").trim();
    let salary_range = job.get("salary_range").and_then(|v| v.as_str()).unwrap_or("");
    let full_lower = format!("{title}\n{jd}").to_lowercase();

    let preset_key = settings
        .get("job_profile_preset")
        .map(|s| s.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            if settings.get("filter_exclude_non_qa").map(|s| s.as_str()) == Some("false") {
                "general"
            } else {
                "qa_ai"
            }
        });
    let preset: JobProfilePreset = get_job_profile_preset(preset_key);
    let is_qa = preset.key == "qa_ai";

    let exclude_intern = settings.get("filter_exclude_intern").map(|s| s.as_str()) != Some("false");
    let exclude_off_domain = if is_qa {
        settings.get("filter_exclude_non_qa").map(|s| s.as_str()) != Some("false")
    } else {
        settings.get("filter_exclude_off_domain").map(|s| s.as_str()) != Some("false")
            && settings.get("filter_exclude_non_qa").map(|s| s.as_str()) != Some("false")
    };
    let exclude_remote = settings.get("filter_exclude_remote").map(|s| s.as_str()) != Some("false");
    let target_city_name = settings.get("search_city_name").map(|s| s.trim()).unwrap_or("广州");
    let exp_mode = settings
        .get("filter_exp_mode")
        .map(|s| s.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("prefer_1_3_allow_3_5");
    let salary_fit = evaluate_salary_fit(salary_range, settings);

    let custom_exclude_kws = parse_keyword_list(settings.get("custom_exclude_keywords").map(|s| s.as_str()).unwrap_or(""));
    let custom_include_kws = parse_keyword_list(settings.get("custom_include_keywords").map(|s| s.as_str()).unwrap_or(""));

    // 1. 实习/兼职/校招拦截
    if exclude_intern {
        let title_intern = Regex::new(r"实习|兼职|校招|管培生|储备干部|暑期").unwrap().is_match(title);
        let exp_intern = Regex::new(r"(天/周|个月|实习|在校|应届)").unwrap().is_match(exp_req);
        let jd_head: String = jd.chars().take(220).collect();
        let jd_intern = Regex::new(r"纯线上实习|在校生实习|暑期实习|日常实习|按天计薪|每周至少出勤").unwrap().is_match(&jd_head);
        if title_intern || exp_intern || jd_intern {
            let reason_detail = if title_intern {
                "标题含实习/校招"
            } else if !exp_req.is_empty() {
                exp_req
            } else {
                "JD实习"
            };
            return json!({
                "eligible": false,
                "filter_status": "FILTERED",
                "filter_category": "INTERN_OR_PARTTIME",
                "filter_reason": format!("已过滤·实习/校招/兼职（{reason_detail}）"),
                "qa_relevance": 0,
                "exp_tier": "INTERN",
                "exp_badge": "实习/校招",
            });
        }
    }

    // 1.5 自定义排除词
    if let Some(hit_ex) = custom_exclude_kws.iter().find(|kw| matches_alias_lower(&full_lower, &kw.to_lowercase())) {
        return json!({
            "eligible": false,
            "filter_status": "FILTERED",
            "filter_category": "CUSTOM_EXCLUDED",
            "filter_reason": format!("已过滤·命中自定义排除词（{hit_ex}）"),
            "qa_relevance": 0,
            "exp_tier": "OFF_DOMAIN",
            "exp_badge": format!("排除·{hit_ex}"),
        });
    }

    let skills = resume.map(resume_skills_vec).unwrap_or_default();
    let custom_inc_raw = settings.get("custom_include_keywords").map(|s| s.as_str()).unwrap_or("");
    let mut active_taxonomy = preset.taxonomy.clone();
    active_taxonomy.extend(extract_dynamic_resume_capabilities(&skills, custom_inc_raw, &preset.taxonomy));

    let title_has_core_qa = Regex::new(r"(?i)软件测试|测试工程师|测试开发|测开|AI测试|AI应用测试|大模型测试|模型评测|AI评测|^测试$|功能测试|自动化测试|接口测试|QA|Quality").unwrap().is_match(title);
    let title_has_soft_test = Regex::new(r"测试|评测").unwrap().is_match(title);
    let title_has_prompt_trainer = Regex::new(r"(?i)提示词|prompt|ai训练").unwrap().is_match(title);
    let title_positive = if is_qa {
        title_has_core_qa || title_has_soft_test
    } else {
        preset
            .title_positive_pattern
            .and_then(|pat| Regex::new(pat).ok())
            .map(|re| re.is_match(title))
            .unwrap_or(false)
    };

    let jd_lower = jd.to_lowercase();
    let jd_matched_caps: Vec<&CapabilityItem> = active_taxonomy.iter().filter(|cap| has_capability(&jd_lower, cap)).collect();
    let core_qa_cnt = jd_matched_caps.iter().filter(|c| matches!(c.cluster.as_str(), "core_qa" | "automation_api" | "perf_infra")).count();
    let ai_eval_cnt = jd_matched_caps.iter().filter(|c| c.cluster == "ai_eval").count();

    let qa_relevance: i64 = if is_qa {
        let base = if title_has_core_qa { 50 } else if title_has_soft_test { 38 } else if title_has_prompt_trainer { 28 } else { 0 };
        (base + (core_qa_cnt * 7).min(35) + (ai_eval_cnt * 7).min(25)).min(100) as i64
    } else if matches!(preset.key, "general" | "custom") {
        let custom_hits = custom_include_kws.iter().filter(|kw| matches_alias_lower(&full_lower, &kw.to_lowercase())).count();
        let watch_kws = parse_keyword_list(settings.get("watchlist_keywords").map(|s| s.as_str()).unwrap_or(""));
        let watch_hits = watch_kws.iter().filter(|kw| matches_alias_lower(&full_lower, &kw.to_lowercase())).count();
        (45 + (jd_matched_caps.len() * 9).min(35) + ((custom_hits + watch_hits) * 10).min(20)).min(100) as i64
    } else {
        ((if title_positive { 55 } else { 0 }) + (jd_matched_caps.len() * 11).min(45)).min(100) as i64
    };

    // 2. 赛道杂岗过滤
    if is_qa && exclude_off_domain {
        let jd_500: String = jd.chars().take(500).collect();
        let jd_400: String = jd.chars().take(400).collect();
        let jd_360: String = jd.chars().take(360).collect();
        let jd_260: String = jd.chars().take(260).collect();

        let voice_exc = is_voice_outbound_job(job)
            || Regex::new(r"(?i)音箱|语音|音频|声学|ASR|TTS|唤醒|打断|外呼|对话机器人").unwrap().is_match(&format!("{title}\n{jd_500}"));
        let hard_non_voice = Regex::new(r"自动驾驶.*测试|智能驾驶测试|试驾|安全员|路测员|开车测试|车身域|整车集成|电子元器件|动环|电力监控|电磁兼容|EMC|安规|老化测试|仪器仪表")
            .unwrap()
            .is_match(&format!("{title}\n{jd_400}"));
        let soft_hw = Regex::new(r"实验室|射频测试|硬件测试").unwrap().is_match(&format!("{title}\n{jd_400}")) && !voice_exc;
        if hard_non_voice || soft_hw {
            return json!({
                "eligible": false, "filter_status": "FILTERED", "filter_category": "NON_QA_ROLE",
                "filter_reason": "已过滤·硬件/车身域/实验室/动环/驾驶路测等非软件AI测试",
                "qa_relevance": qa_relevance, "exp_tier": "OFF_DOMAIN", "exp_badge": "非软件测试",
            });
        }

        let head_360 = format!("{title}\n{jd_360}");
        let head_260 = format!("{title}\n{jd_260}");
        let pure_labeling = Regex::new(r"(?i)数据标注员|兼职标注|线上居家办公|居家标注|市场调研|商家服务|商品测评|接受小白|影视类专业|小语种翻译|母语者|native\s*speaker").unwrap().is_match(&head_360)
            || (Regex::new(r"翻译公司|(?:菲律宾语|印尼语|巴葡语|越南语|泰语|阿拉伯语).*(?:评测|标注)").unwrap().is_match(&head_260) && core_qa_cnt < 2)
            || (Regex::new(r"(?i)短剧.*评测|视频评测").unwrap().is_match(title) && core_qa_cnt < 2);
        if pure_labeling {
            return json!({
                "eligible": false, "filter_status": "FILTERED", "filter_category": "NON_QA_ROLE",
                "filter_reason": "已过滤·低壁垒数据标注/外语翻译标注/市场测评",
                "qa_relevance": qa_relevance, "exp_tier": "OFF_DOMAIN", "exp_badge": "纯标注/翻译",
            });
        }

        if Regex::new(r"产品经理|产品专家|产品专员|产品策划|产品助理|销售|商务|BD|客服|运营|讲师|老师|抽卡|漫剧|制作主管|视频剪辑|文案|设计|人力资源").unwrap().is_match(title) && !title_has_soft_test {
            return json!({
                "eligible": false, "filter_status": "FILTERED", "filter_category": "NON_QA_ROLE",
                "filter_reason": "已过滤·产品/运营/销售/内容等非测试岗",
                "qa_relevance": qa_relevance, "exp_tier": "OFF_DOMAIN", "exp_badge": "产品/运营/销售",
            });
        }

        if Regex::new(r"(?i)Java开发|前端开发|后端开发|全栈开发|算法工程师|大模型工程师|AI\s*Infra|架构师|解决方案工程师|实施工程师|应用开发|开发工程师|ai应用工程师|应用专员|落地专员").unwrap().is_match(title) && !title_has_soft_test {
            return json!({
                "eligible": false, "filter_status": "FILTERED", "filter_category": "NON_QA_ROLE",
                "filter_reason": "已过滤·开发/算法/Infra/落地专员等非测试岗",
                "qa_relevance": qa_relevance, "exp_tier": "OFF_DOMAIN", "exp_badge": "开发/算法/专员",
            });
        }

        if Regex::new(r"(?i)测试\s*[/／]\s*(C|C\+\+|Java|Python|开发)").unwrap().is_match(title) {
            return json!({
                "eligible": false, "filter_status": "FILTERED", "filter_category": "NON_QA_ROLE",
                "filter_reason": "已过滤·多方向混合研发外派池（非专注测试岗位）",
                "qa_relevance": qa_relevance, "exp_tier": "OFF_DOMAIN", "exp_badge": "混合外派池",
            });
        }

        if title_has_prompt_trainer && !title_has_soft_test {
            let valid = ai_eval_cnt >= 2 && !Regex::new(r"抽卡|漫剧|视频剪辑|电商文案").unwrap().is_match(&full_lower);
            if !valid {
                return json!({
                    "eligible": false, "filter_status": "FILTERED", "filter_category": "NON_QA_ROLE",
                    "filter_reason": "已过滤·非工程评测向提示词/AI训练岗",
                    "qa_relevance": qa_relevance, "exp_tier": "OFF_DOMAIN", "exp_badge": "非评测向",
                });
            }
        }

        if !title_has_soft_test && !title_has_prompt_trainer && qa_relevance < 45 {
            return json!({
                "eligible": false, "filter_status": "FILTERED", "filter_category": "NON_QA_ROLE",
                "filter_reason": "已过滤·标题与JD均未体现软件/AI测试核心职责",
                "qa_relevance": qa_relevance, "exp_tier": "OFF_DOMAIN", "exp_badge": "非测试岗",
            });
        }
    } else if preset.key == "custom" && exclude_off_domain && !custom_include_kws.is_empty() {
        let hit_inc = custom_include_kws.iter().any(|kw| matches_alias_lower(&full_lower, &kw.to_lowercase()));
        if !hit_inc {
            let preview: Vec<&str> = custom_include_kws.iter().take(3).map(|s| s.as_str()).collect();
            return json!({
                "eligible": false, "filter_status": "FILTERED", "filter_category": "NON_TARGET_ROLE",
                "filter_reason": format!("已过滤·未命中自定义目标词（{}）", preview.join("、")),
                "qa_relevance": qa_relevance, "exp_tier": "OFF_DOMAIN", "exp_badge": "未命中目标词",
            });
        }
    } else if !is_qa && preset.key != "general" && preset.key != "custom" && exclude_off_domain {
        if let Some(off_pat) = preset.off_domain_pattern {
            if Regex::new(off_pat).unwrap().is_match(title) && !title_positive {
                return json!({
                    "eligible": false, "filter_status": "FILTERED", "filter_category": "NON_TARGET_ROLE",
                    "filter_reason": format!("已过滤·明显偏离「{}」方向", preset.label),
                    "qa_relevance": qa_relevance, "exp_tier": "OFF_DOMAIN", "exp_badge": "偏离赛道",
                });
            }
        }
        if !title_positive && qa_relevance < 22 {
            return json!({
                "eligible": false, "filter_status": "FILTERED", "filter_category": "NON_TARGET_ROLE",
                "filter_reason": format!("已过滤·标题与JD未体现「{}」核心技能", preset.label),
                "qa_relevance": qa_relevance, "exp_tier": "OFF_DOMAIN", "exp_badge": "赛道相关性低",
            });
        }
    }

    // 2.5 最低薪资门槛
    if salary_fit.get("below_min").and_then(|v| v.as_bool()).unwrap_or(false) {
        let min_s = setting_str(settings, "filter_min_salary_k").unwrap_or("7");
        let raw_s = salary_fit.get("raw").and_then(|v| v.as_str()).unwrap_or("");
        let badge = salary_fit.get("label").and_then(|v| v.as_str()).unwrap_or("");
        return json!({
            "eligible": false,
            "filter_status": "FILTERED",
            "filter_category": "SALARY_TOO_LOW",
            "filter_reason": format!("已过滤·起薪低于 {min_s}K（{}）", if salary_range.is_empty() { raw_s } else { salary_range }),
            "qa_relevance": qa_relevance,
            "exp_tier": "LOW_SALARY",
            "exp_badge": badge,
        });
    }

    // 2.6 异地/跨城工作地过滤
    if exclude_remote {
        let remote_city = detect_explicit_remote_city(job, settings);
        if !remote_city.is_empty() {
            let allowed = parse_allowed_cities(settings);
            let allowed_txt = if allowed.len() > 1 {
                "期望城市"
            } else if let Some(first) = allowed.first() {
                first.as_str()
            } else if !target_city_name.is_empty() {
                target_city_name
            } else {
                "目标城市"
            };
            return json!({
                "eligible": false,
                "filter_status": "FILTERED",
                "filter_category": "REMOTE_CITY",
                "filter_reason": format!("已过滤·非{allowed_txt}工作地（检测到「{remote_city}」）"),
                "qa_relevance": qa_relevance,
                "exp_tier": "REMOTE",
                "exp_badge": format!("异地·{remote_city}"),
            });
        }
    }

    // 3. 经验年限筛选
    let req_exp = parse_experience_years(exp_req, jd);
    if exp_mode != "all" && exp_mode != "prefer_5_plus" {
        if exp_mode == "fresh_0_1" && req_exp.min >= 3 {
            return json!({
                "eligible": false, "filter_status": "FILTERED", "filter_category": "EXP_OUT_OF_RANGE",
                "filter_reason": format!("已过滤·当前设定仅保留应届/1年以内/不限（该岗要求 {}）", req_exp.label),
                "qa_relevance": qa_relevance, "exp_tier": "TOO_HIGH", "exp_badge": format!("{}超档", req_exp.label),
            });
        }
        if exp_mode == "prefer_3_5" && req_exp.min >= 10 {
            return json!({
                "eligible": false, "filter_status": "FILTERED", "filter_category": "EXP_OUT_OF_RANGE",
                "filter_reason": format!("已过滤·经验要求 {}（超出 3-5年档位上限）", req_exp.label),
                "qa_relevance": qa_relevance, "exp_tier": "TOO_HIGH", "exp_badge": format!("{}超档", req_exp.label),
            });
        }
        if matches!(exp_mode, "1_3_only" | "prefer_1_3_allow_3_5") && req_exp.min >= 5 {
            return json!({
                "eligible": false, "filter_status": "FILTERED", "filter_category": "EXP_OUT_OF_RANGE",
                "filter_reason": format!("已过滤·经验要求 {}（超出 1-3年 / 3-5年冲刺上限）", req_exp.label),
                "qa_relevance": qa_relevance, "exp_tier": "TOO_HIGH", "exp_badge": format!("{}超档", req_exp.label),
            });
        }
        if matches!(exp_mode, "1_3_only" | "prefer_1_3_allow_3_5") && req_exp.min >= 3 {
            if exp_mode == "1_3_only" {
                return json!({
                    "eligible": false, "filter_status": "FILTERED", "filter_category": "EXP_OUT_OF_RANGE",
                    "filter_reason": format!("已过滤·当前设定仅保留 1-3年及不限（该岗要求 {}）", req_exp.label),
                    "qa_relevance": qa_relevance, "exp_tier": "STRETCH_3_5", "exp_badge": req_exp.label,
                });
            }
            let highly_related = if is_qa {
                title_has_core_qa && (core_qa_cnt >= 2 || ai_eval_cnt >= 2) && qa_relevance >= 62
            } else {
                title_positive && qa_relevance >= 60
            };
            if !highly_related {
                return json!({
                    "eligible": false, "filter_status": "FILTERED", "filter_category": "EXP_OUT_OF_RANGE",
                    "filter_reason": format!("已过滤·要求 {} 且核心匹配度不足以冲刺", req_exp.label),
                    "qa_relevance": qa_relevance, "exp_tier": "STRETCH_3_5", "exp_badge": format!("{}·相关性不足", req_exp.label),
                });
            }
            return json!({
                "eligible": true, "filter_status": "PASS", "filter_category": "PASS", "filter_reason": "",
                "qa_relevance": qa_relevance, "exp_tier": "STRETCH_3_5",
                "exp_badge": format!("3-5年·{}强相关可冲刺", if is_qa { "测试" } else { "方向" }),
            });
        }
    }

    let badge = if req_exp.label == "经验不限" {
        "经验不限·契合".to_string()
    } else {
        format!("{}·契合", req_exp.label)
    };
    json!({
        "eligible": true, "filter_status": "PASS", "filter_category": "PASS", "filter_reason": "",
        "qa_relevance": qa_relevance,
        "exp_tier": if exp_mode == "all" { "FLEXIBLE" } else { "IDEAL_1_3" },
        "exp_badge": badge,
    })
}

pub fn fact_guard_check(original_resume: &Value, tailored_resume: &Value) -> Value {
    if let Some(greeting) = tailored_resume.as_str() {
        let mut issues = Vec::new();
        let corpus = serde_json::to_string(original_resume)
            .unwrap_or_default()
            .to_lowercase();
        let year_claim_re =
            Regex::new(r"(\d+)\s*年(?:经验|开发|测试|工作|从业|后端|前端|产品|运营|设计)").unwrap();
        for captures in year_claim_re.captures_iter(greeting) {
            if let Some(years) = captures.get(1) {
                let claim = format!("{}年", years.as_str());
                if !corpus.contains(&claim) {
                    issues.push(format!("打招呼语出现简历未声明的年限：{claim}"));
                }
            }
        }
        let company_re =
            Regex::new(r"([\p{Han}A-Za-z0-9（）()·]{2,32}(?:股份有限公司|有限责任公司|有限公司|集团))").unwrap();
        for captures in company_re.captures_iter(greeting) {
            if let Some(company) = captures.get(1) {
                let raw = company.as_str();
                let stem = raw
                    .trim_end_matches("股份有限公司")
                    .trim_end_matches("有限责任公司")
                    .trim_end_matches("有限公司")
                    .trim_end_matches("集团");
                if stem.chars().count() >= 2
                    && !corpus.contains(&raw.to_lowercase())
                    && !corpus.contains(&stem.to_lowercase())
                {
                    issues.push(format!("打招呼语出现简历未出现过的公司：{raw}"));
                }
            }
        }
        const TECH_TOKENS: &[&str] = &[
            "rust", "golang", "go", "python", "java", "typescript", "javascript", "react",
            "vue", "next.js", "node.js", "mysql", "postgresql", "redis", "kafka", "docker",
            "kubernetes", "k8s", "playwright", "selenium", "pytest", "jmeter", "langchain",
            "rag", "llm", "asr", "tts", "aws", "azure", "gcp",
        ];
        for token in TECH_TOKENS {
            if matches_alias_lower(&greeting.to_lowercase(), token)
                && !matches_alias_lower(&corpus, token)
            {
                issues.push(format!("打招呼语出现简历未出现的技术栈：{token}"));
            }
        }
        return json!({
            "passed": issues.is_empty(),
            "issues": issues,
            "checked_at": chrono::Utc::now().to_rfc3339(),
        });
    }

    let mut issues = Vec::new();
    let orig_exps = original_resume.get("experiences").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let tail_exps = tailored_resume.get("experiences").and_then(|v| v.as_array()).cloned().unwrap_or_default();

    if orig_exps.len() != tail_exps.len() {
        issues.push(format!("工作经历段数发生变化（原 {} 段 -> 改写后 {} 段）", orig_exps.len(), tail_exps.len()));
    } else {
        for (oe, te) in orig_exps.iter().zip(tail_exps.iter()) {
            let oc = oe.get("company").and_then(|v| v.as_str()).unwrap_or("");
            let tc = te.get("company").and_then(|v| v.as_str()).unwrap_or("");
            if oc != tc {
                issues.push(format!("公司名称被修改：{oc} -> {tc}"));
            }
            let op = oe.get("period").and_then(|v| v.as_str()).unwrap_or("");
            let tp = te.get("period").and_then(|v| v.as_str()).unwrap_or("");
            if op != tp {
                issues.push(format!("工作时间线被修改：{op} -> {tp}"));
            }
        }
    }
    let orig_edu = serde_json::to_string(original_resume.get("education").unwrap_or(&json!([]))).unwrap_or_default();
    let tail_edu = serde_json::to_string(tailored_resume.get("education").unwrap_or(&json!([]))).unwrap_or_default();
    if orig_edu != tail_edu {
        issues.push("教育背景字段与母版不一致".to_string());
    }
    json!({
        "passed": issues.is_empty(),
        "issues": issues,
        "checked_at": chrono::Utc::now().to_rfc3339(),
    })
}

pub fn build_greeting_templates(
    _job: &Value,
    _resume: &Value,
    _matched_keywords: &[String],
    _missing_must_haves: &[String],
    _apply_advice: &str,
    _preset: &JobProfilePreset,
) -> Vec<Value> {
    // 打招呼语必须来自用户配置的常用语或 AI 基于真实简历生成，不再批量灌入套话。
    Vec::new()
}

pub fn match_resume_to_job(job: &Value, resume: &Value, settings: &HashMap<String, String>) -> Value {
    let eligibility = evaluate_job_eligibility(job, settings, Some(resume));
    let preset_key = settings
        .get("job_profile_preset")
        .map(|s| s.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            if settings.get("filter_exclude_non_qa").map(|s| s.as_str()) == Some("false") {
                "general"
            } else {
                "qa_ai"
            }
        });
    let preset = get_job_profile_preset(preset_key);
    let is_qa = preset.key == "qa_ai";

    let job_title = job.get("job_title").and_then(|v| v.as_str()).unwrap_or("");
    let jd_text = job.get("jd_text").and_then(|v| v.as_str()).unwrap_or("");
    let full_jd_lower = format!("{job_title}\n{jd_text}").to_lowercase();
    let title_lower = job_title.to_lowercase();
    let (must_lower, bonus_lower, duty_lower) = split_must_vs_bonus(jd_text);

    let skills = resume_skills_vec(resume);
    let summary = resume.get("summary").and_then(|v| v.as_str()).unwrap_or("");
    let exps = resume.get("experiences").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let projs = resume.get("projects").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let raw_text = resume.get("raw_text").and_then(|v| v.as_str()).unwrap_or("");

    let mut work_parts = vec![summary.to_string()];
    for e in &exps {
        work_parts.push(format!(
            "{} {}",
            e.get("role").and_then(|v| v.as_str()).unwrap_or(""),
            e.get("content").and_then(|v| v.as_str()).unwrap_or("")
        ));
    }
    for p in &projs {
        work_parts.push(format!(
            "{} {} {}",
            p.get("name").and_then(|v| v.as_str()).unwrap_or(""),
            p.get("role").and_then(|v| v.as_str()).unwrap_or(""),
            p.get("content").and_then(|v| v.as_str()).unwrap_or("")
        ));
    }
    let work_blob_lower = work_parts.join("\n").to_lowercase();

    let mut resume_parts = vec![summary.to_string(), skills.join("\n")];
    for e in &exps {
        resume_parts.push(format!(
            "{} {} {}",
            e.get("company").and_then(|v| v.as_str()).unwrap_or(""),
            e.get("role").and_then(|v| v.as_str()).unwrap_or(""),
            e.get("content").and_then(|v| v.as_str()).unwrap_or("")
        ));
    }
    resume_parts.push(work_parts.join("\n"));
    resume_parts.push(raw_text.to_string());
    let resume_blob = resume_parts.join("\n");
    let resume_lower = resume_blob.to_lowercase();

    let custom_inc_raw = settings.get("custom_include_keywords").map(|s| s.as_str()).unwrap_or("");
    let mut active_taxonomy = preset.taxonomy.clone();
    active_taxonomy.extend(extract_dynamic_resume_capabilities(&skills, custom_inc_raw, &preset.taxonomy));

    struct EvaluatedCap<'a> {
        cap: &'a CapabilityItem,
        is_bonus: bool,
        eff_weight: f64,
    }
    let jd_caps: Vec<EvaluatedCap> = active_taxonomy
        .iter()
        .filter(|cap| has_capability(&full_jd_lower, cap))
        .map(|cap| {
            let in_must = has_capability(&must_lower, cap) || has_capability(&title_lower, cap);
            let in_bonus = !in_must && has_capability(&bonus_lower, cap);
            EvaluatedCap {
                cap,
                is_bonus: in_bonus,
                eff_weight: cap.weight * if in_bonus { 0.7 } else { 1.5 },
            }
        })
        .collect();

    let matched_caps: Vec<&EvaluatedCap> = jd_caps.iter().filter(|c| has_capability(&resume_lower, c.cap)).collect();
    let missing_caps: Vec<&EvaluatedCap> = jd_caps.iter().filter(|c| !has_capability(&resume_lower, c.cap)).collect();
    let matched_keywords: Vec<String> = matched_caps.iter().map(|c| c.cap.key.clone()).collect();
    let missing_keywords: Vec<String> = missing_caps.iter().map(|c| c.cap.key.clone()).collect();
    let missing_must_haves: Vec<String> = missing_caps.iter().filter(|c| !c.is_bonus).map(|c| c.cap.key.clone()).collect();

    // D1: 核心工作内容重合度 (35)
    let jd_duty_caps: Vec<&EvaluatedCap> = jd_caps.iter().filter(|c| has_capability(&duty_lower, c.cap) || !c.is_bonus).collect();
    let duty_denom: f64 = jd_duty_caps.iter().map(|c| c.cap.weight).sum();
    let duty_num: f64 = jd_duty_caps
        .iter()
        .filter(|c| has_capability(&work_blob_lower, c.cap) || has_capability(&resume_lower, c.cap))
        .map(|c| c.cap.weight)
        .sum();

    let mut active_clusters: Vec<String> = Vec::new();
    for c in &jd_caps {
        if !active_clusters.contains(&c.cap.cluster) {
            active_clusters.push(c.cap.cluster.clone());
        }
    }
    let matched_clusters: Vec<String> = active_clusters
        .iter()
        .filter(|cl| matched_caps.iter().any(|c| &c.cap.cluster == *cl))
        .cloned()
        .collect();

    let mut work_content_score: i64 = 4;
    if !jd_caps.is_empty() && duty_denom > 0.0 && !active_clusters.is_empty() {
        let duty_ratio = duty_num / duty_denom;
        let cluster_ratio = matched_clusters.len() as f64 / active_clusters.len() as f64;
        work_content_score = ((duty_ratio * 0.68 + cluster_ratio * 0.32) * 35.0).min(35.0).round() as i64;
    } else if is_qa && Regex::new(r"测试|评测").unwrap().is_match(job_title) && jd_text.chars().count() > 20 {
        work_content_score = 18;
    } else if !is_qa && jd_text.chars().count() > 20 && eligibility.get("eligible").and_then(|v| v.as_bool()).unwrap_or(false) {
        work_content_score = if !matched_caps.is_empty() { 22 } else { 14 };
    }

    // D2: 关键技能栈命中率 (25)
    let tech_denom: f64 = jd_caps.iter().map(|c| c.eff_weight).sum();
    let tech_num: f64 = matched_caps.iter().map(|c| c.eff_weight).sum();
    let tech_stack_score: i64 = if jd_caps.is_empty() {
        if is_qa { 4 } else { 10 }
    } else if tech_denom > 0.0 {
        ((tech_num / tech_denom) * 25.0).min(25.0).round() as i64
    } else {
        6
    };

    // D3: 目标岗位方向契合度 (15)
    let elig_ok = eligibility.get("eligible").and_then(|v| v.as_bool()).unwrap_or(false);
    let elig_cat = eligibility.get("filter_category").and_then(|v| v.as_str()).unwrap_or("");
    let elig_rel = eligibility.get("qa_relevance").and_then(|v| v.as_i64()).unwrap_or(0);
    let mut role_score: i64 = 4;
    if is_qa {
        let pure_qa = Regex::new(r"(?i)AI应用测试|AI测试|大模型测试|模型评测|AI评测|测试工程师|软件测试|QA|测试开发|测开|^测试$").unwrap().is_match(job_title);
        let prompt_tr = Regex::new(r"(?i)提示词|Prompt|AI训练").unwrap().is_match(job_title);
        if !elig_ok && elig_cat == "NON_QA_ROLE" {
            role_score = 2;
        } else if pure_qa && !jd_caps.is_empty() {
            role_score = 15;
        } else if pure_qa {
            role_score = 13;
        } else if prompt_tr && elig_rel >= 40 {
            role_score = 11;
        } else if Regex::new(r"测试|评测").unwrap().is_match(job_title) {
            role_score = 12;
        }
    } else if !elig_ok && matches!(elig_cat, "NON_TARGET_ROLE" | "CUSTOM_EXCLUDED") {
        role_score = 2;
    } else if preset
        .title_positive_pattern
        .and_then(|pat| Regex::new(pat).ok())
        .map(|re| re.is_match(job_title))
        .unwrap_or(false)
    {
        role_score = if !jd_caps.is_empty() { 15 } else { 13 };
    } else {
        let mut user_kws = parse_keyword_list(settings.get("watchlist_keywords").map(|s| s.as_str()).unwrap_or(""));
        user_kws.extend(parse_keyword_list(custom_inc_raw));
        user_kws.extend(skills.iter().cloned());
        let title_kw_hit = user_kws
            .iter()
            .filter(|k| k.trim().chars().count() >= 2)
            .any(|k| title_lower.contains(&k.to_lowercase()));
        role_score = if title_kw_hit { 14 } else if matched_caps.len() >= 2 { 12 } else { 9 };
    }

    // D4: 硬性资历与学历门槛 (15)
    let cand_years = get_candidate_years(resume);
    let req_exp = parse_experience_years(job.get("experience_req").and_then(|v| v.as_str()).unwrap_or(""), jd_text);
    let exp_mode = settings.get("filter_exp_mode").map(|s| s.as_str()).filter(|s| !s.is_empty()).unwrap_or("prefer_1_3_allow_3_5");
    let mut exp_pts: i64 = 10;
    let mut exp_note = format!("经验要求契合（{}）", req_exp.label);
    if matches!(exp_mode, "all" | "prefer_5_plus") {
        exp_pts = 10;
        exp_note = format!("经验要求 {}", req_exp.label);
    } else if req_exp.min >= 5 {
        exp_pts = 10;
        exp_note = format!("经验要求 {}（按放宽口径处理）", req_exp.label);
    } else if req_exp.min >= 3 {
        exp_pts = if elig_ok { 7 } else { 4 };
        exp_note = if elig_ok {
            format!("{}强相关岗，可冲刺（建议突出核心交付闭环）", req_exp.label)
        } else {
            format!("要求 {}，当前 {cand_years}年经验偏弱", req_exp.label)
        };
    } else if elig_cat == "INTERN_OR_PARTTIME" {
        exp_pts = 2;
        exp_note = format!("实习/校招岗（{}）", req_exp.label);
    } else if is_qa {
        exp_note = "经验要求契合（1-3年/不限黄金档）".to_string();
    }

    let deg_req = job.get("education_req").and_then(|v| v.as_str()).unwrap_or("");
    let edu_text = serde_json::to_string(resume.get("education").unwrap_or(&json!([]))).unwrap_or_default();
    let mut edu_pts: i64 = 5;
    if Regex::new(r"硕士|博士").unwrap().is_match(deg_req) && !Regex::new(r"硕士|博士").unwrap().is_match(&edu_text) {
        edu_pts = 1;
        exp_note.push_str(&format!("；学历要求{deg_req}"));
    }
    let hard_gate_score = exp_pts + edu_pts;

    // D5: 项目经历与业务场景相关性 (10)
    let domain_tokens = [
        "web", "saas", "android", "ios", "客户端", "自动化", "知识库", "rag", "prompt", "评测",
        "大模型", "agent", "微服务", "高并发", "react", "vue", "typescript", "java", "golang",
        "python", "sql", "产品", "增长", "运营", "设计", "figma", "企业", "电商", "金融", "营销",
    ];
    let domain_hits = domain_tokens.iter().filter(|tok| full_jd_lower.contains(**tok) && resume_lower.contains(**tok)).count();
    let has_quantifiable = Regex::new(r"\d+\+|%|闭环|独立负责|全流程|主导|搭建|优化").unwrap().is_match(&resume_blob);
    let project_score: i64 = if jd_caps.is_empty() && is_qa {
        2
    } else {
        let base = if domain_hits >= 3 { 7 } else { domain_hits as i64 * 2 + 2 };
        (base + if has_quantifiable { 3 } else { 1 }).min(10)
    };

    let salary_fit = evaluate_salary_fit(job.get("salary_range").and_then(|v| v.as_str()).unwrap_or(""), settings);
    let salary_bonus = salary_fit.get("weight_bonus").and_then(|v| v.as_i64()).unwrap_or(0);
    let core_score = work_content_score + tech_stack_score + role_score + hard_gate_score + project_score;
    let match_score = (core_score + salary_bonus).clamp(0, 99);

    let zone = job.get("zone").and_then(|v| v.as_str()).unwrap_or("GREEN");
    let hard_blocked = !elig_ok || zone == "SKIP";

    let years_desc = resume.get("years_label").and_then(|v| v.as_str()).unwrap_or("");
    let domain_noun = if is_qa {
        "测试"
    } else if matches!(preset.key, "general" | "custom") {
        "岗位"
    } else {
        preset.label.split('/').next().unwrap_or("岗位").trim()
    };

    let (apply_advice, advice_label, mut advice_summary) = if !elig_ok {
        (
            "LOW_FIT",
            "已过滤",
            eligibility.get("filter_reason").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        )
    } else if hard_blocked || match_score < 55 {
        (
            "LOW_FIT",
            "匹配偏低",
            format!(
                "岗位核心职责与{}经历重合度偏低（{match_score}分），建议优先沟通高契合岗位。",
                if years_desc.is_empty() { "当前简历" } else { years_desc }
            ),
        )
    } else if eligibility.get("exp_tier").and_then(|v| v.as_str()) == Some("STRETCH_3_5") {
        let kws = if matched_keywords.is_empty() {
            domain_noun.to_string()
        } else {
            matched_keywords.iter().take(4).cloned().collect::<Vec<_>>().join("、")
        };
        (
            "REVISE_FIRST",
            "3-5年可冲刺",
            format!("虽标 {} 但核心方向高度契合（命中：{kws}），可在招呼语中突出核心项目交付成果直接冲刺。", req_exp.label),
        )
    } else if core_score >= 72 && match_score >= 76 && missing_must_haves.len() <= 2 {
        let cl_txt = if matched_clusters.is_empty() {
            domain_noun.to_string()
        } else {
            matched_clusters.iter().map(|c| cluster_label(c)).collect::<Vec<_>>().join("、")
        };
        (
            "DIRECT_APPLY",
            "强烈推荐沟通",
            format!("经验要求与核心能力（{cl_txt}）高度契合，建议直接一键打招呼并附简历。"),
        )
    } else {
        let s = if !missing_must_haves.is_empty() {
            let miss: Vec<String> = missing_must_haves.iter().take(3).cloned().collect();
            format!("核心能力栈契合，JD 额外关注「{}」，可在打招呼话术中突出相近实战快速破冰。", miss.join("、"))
        } else {
            format!("整体契合度良好（{match_score}分，{exp_note}），可直接打招呼沟通具体业务场景。")
        };
        ("REVISE_FIRST", "匹配良好·可沟通", s)
    };

    if elig_ok && salary_fit.get("highlighted").and_then(|v| v.as_bool()).unwrap_or(false) {
        let sal_r = job.get("salary_range").and_then(|v| v.as_str()).unwrap_or("");
        let sal_lbl = salary_fit.get("label").and_then(|v| v.as_str()).unwrap_or("");
        advice_summary.push_str(&format!(" 薪资「{sal_r}」命中 {sal_lbl}（权重 +{salary_bonus} 分）。"));
    }

    let mut revise_suggestions = Vec::new();
    if !missing_must_haves.is_empty() && elig_ok {
        let m: Vec<String> = missing_must_haves.iter().take(3).cloned().collect();
        revise_suggestions.push(format!("若真实具备「{}」相关实战，请在个人优势第1-2行与对应项目首句前置写出关键词及指标。", m.join("、")));
    }
    if is_qa
        && missing_caps.iter().any(|c| c.cap.cluster == "ai_eval")
        && Regex::new(r"(?i)rag|prompt|大模型|评测").unwrap().is_match(&resume_blob)
    {
        revise_suggestions.push("可将过往 AI/Prompt/RAG 问答效果验证经验具体化为评测用例规模与准确率提升数据。".to_string());
    }
    if eligibility.get("exp_tier").and_then(|v| v.as_str()) == Some("STRETCH_3_5") {
        revise_suggestions.push(format!("该岗要求 {}，建议前置突出「独立负责核心模块 / 可量化业务成果 / 提效闭环」成熟度。", req_exp.label));
    }
    if revise_suggestions.is_empty() && elig_ok {
        revise_suggestions.push("核心工作职责与当前简历经历契合度高，保持现有真实时间线直接投递即可。".to_string());
    }

    let company_name = job.get("company_name").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).unwrap_or("目标团队");
    let role_hint = if !job_title.is_empty() { job_title } else if is_qa { "目标岗位" } else { preset.label };
    let default_focus = if is_qa { "软件与AI应用全流程质量保障".to_string() } else { "核心岗位职责与项目落地能力".to_string() };
    let focus = if !matched_keywords.is_empty() {
        matched_keywords.iter().take(5).cloned().collect::<Vec<_>>().join(" / ")
    } else {
        default_focus
    };
    let prefix = format!("【针对「{company_name} · {role_hint}」适配侧重】重点突出 {focus} 实战交付经验。");
    let tailored_summary = if summary.trim().is_empty() {
        format!("{prefix}建议结合简历中真实项目经历补充核心技术栈与可量化业务成果。")
    } else if !missing_must_haves.is_empty() {
        let miss: Vec<String> = missing_must_haves.iter().take(3).cloned().collect();
        format!("{prefix}\n{}\n（建议按真实项目酌情补充：{}）", summary.trim(), miss.join("、"))
    } else {
        format!("{prefix}\n{}", summary.trim())
    };

    let tailored_projects: Vec<Value> = projs
        .iter()
        .map(|proj| {
            let p_content = proj.get("content").and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
            let highlighted = jd_caps.iter().any(|c| has_capability(&p_content, c.cap));
            let note = if !matched_keywords.is_empty() {
                let k: Vec<String> = matched_keywords.iter().take(4).cloned().collect();
                format!("前置突出：{} 对应场景的实战交付与量化成果", k.join("、"))
            } else {
                format!("补充与「{}」直接相关的项目产出与数据结果", if job_title.is_empty() { "目标岗位" } else { job_title })
            };
            let mut obj = proj.as_object().cloned().unwrap_or_default();
            obj.insert("highlighted".to_string(), json!(highlighted));
            obj.insert("tailored_note".to_string(), json!(note));
            Value::Object(obj)
        })
        .collect();

    let tailored_experiences: Vec<Value> = exps
        .iter()
        .map(|exp| {
            let note = if !missing_must_haves.is_empty() {
                let k: Vec<String> = missing_must_haves.iter().take(3).cloned().collect();
                format!("可按真实经历前置强调与「{}」相关的工程协作细节", k.join("、"))
            } else {
                "当前工作职责与 JD 核心要求吻合度高，保留真实数据成果即可".to_string()
            };
            let mut obj = exp.as_object().cloned().unwrap_or_default();
            obj.insert("tailored_focus".to_string(), json!(note));
            Value::Object(obj)
        })
        .collect();

    let greeting_templates = build_greeting_templates(job, resume, &matched_keywords, &missing_must_haves, apply_advice, &preset);
    let rec_title = job.get("recruiter_title").and_then(|v| v.as_str()).unwrap_or("");
    let is_tech_recruiter = Regex::new(r"(?i)总监|经理|CTO|老板|创始人|CEO|Lead").unwrap().is_match(rec_title);
    let default_tpl_idx = if is_tech_recruiter { 1 } else if apply_advice == "REVISE_FIRST" { 2 } else { 0 };
    let custom_greeting = greeting_templates
        .get(default_tpl_idx)
        .and_then(|t| t.get("text"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let mut emphasized = matched_keywords.clone();
    for s in &skills {
        if !emphasized.contains(s) {
            emphasized.push(s.clone());
        }
    }
    emphasized.truncate(14);

    let mut tailored_resume = json!({
        "track_key": resume.get("track_key").and_then(|v| v.as_str()).unwrap_or("A"),
        "years_label": years_desc,
        "candidate_name": resume.get("candidate_name").and_then(|v| v.as_str()).unwrap_or(""),
        "original_summary": summary,
        "tailored_summary": tailored_summary,
        "emphasized_skills": emphasized,
        "experiences": tailored_experiences,
        "projects": tailored_projects,
        "education": resume.get("education").cloned().unwrap_or_else(|| json!([])),
        "gap_tips": revise_suggestions.join(" "),
    });
    let fg = fact_guard_check(resume, &tailored_resume);
    if let Some(obj) = tailored_resume.as_object_mut() {
        obj.insert("fact_guard".to_string(), fg);
    }

    let cluster_names: Vec<&str> = matched_clusters.iter().map(|c| cluster_label(c)).collect();

    json!({
        "match_score": match_score,
        "apply_advice": apply_advice,
        "advice_label": advice_label,
        "advice_summary": advice_summary,
        "eligibility": eligibility,
        "salary_fit": salary_fit,
        "dimensions": {
            "work_content": { "score": work_content_score, "max": 35, "label": "工作内容重合" },
            "tech_stack": { "score": tech_stack_score, "max": 25, "label": "技能栈命中" },
            "role_alignment": { "score": role_score, "max": 15, "label": "岗位方向契合" },
            "hard_gate": { "score": hard_gate_score, "max": 15, "label": "资历门槛", "note": exp_note },
            "project_context": { "score": project_score, "max": 10, "label": "项目场景相关" },
        },
        "matched_clusters": cluster_names,
        "matched_keywords": matched_keywords,
        "missing_keywords": missing_keywords,
        "missing_must_haves": missing_must_haves,
        "revise_suggestions": revise_suggestions,
        "greeting_templates": greeting_templates,
        "custom_greeting": custom_greeting,
        "tailored_resume": tailored_resume,
    })
}

pub fn pick_greeting_by_template_style(job: &Value, template_style: &str) -> String {
    let style = template_style.trim();
    let templates = job
        .get("match")
        .and_then(|m| m.get("greeting_templates"))
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    if !style.is_empty() && style != "auto" {
        if let Some(found) = templates.iter().find(|t| t.get("key").and_then(|v| v.as_str()) == Some(style)) {
            if let Some(txt) = found.get("text").and_then(|v| v.as_str()) {
                if !txt.is_empty() {
                    return txt.to_string();
                }
            }
        }
    }
    let cg = job.get("custom_greeting").and_then(|v| v.as_str()).unwrap_or("");
    if !cg.is_empty() {
        return cg.to_string();
    }
    templates
        .first()
        .and_then(|t| t.get("text"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string()
}

pub fn select_top_batch_job_ids(jobs: &[Value], limit: usize, active_profile_id: &str) -> Vec<i64> {
    if limit == 0 {
        return Vec::new();
    }
    let mut picked = Vec::new();
    for j in jobs {
        let fs = j.get("filter_status").and_then(|v| v.as_str()).unwrap_or("PASS");
        let bl = j.get("blacklisted").map(|v| !v.is_null()).unwrap_or(false);
        if fs == "FILTERED" || bl {
            continue;
        }
        let st = j.get("status").and_then(|v| v.as_str()).unwrap_or("NEW");
        if matches!(st, "PREPARED" | "DELIVERED" | "REPLIED" | "INTERVIEW") {
            continue;
        }
        let hist = j.get("company_history").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        let blocked = hist.iter().any(|h| {
            let hst = h.get("status").and_then(|v| v.as_str()).unwrap_or("");
            let hpid = h.get("profile_id").and_then(|v| v.as_str()).unwrap_or("");
            hst != "DRAFT" && (hpid.is_empty() || hpid == active_profile_id)
        });
        if blocked {
            continue;
        }
        if let Some(id) = j.get("id").and_then(|v| v.as_i64()) {
            picked.push(id);
            if picked.len() >= limit {
                break;
            }
        }
    }
    picked
}
