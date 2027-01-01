#[path = "patrol_result.rs"]
mod patrol_result;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use chrono::Timelike;
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use crate::commute::{calc_amap_commute_for_jobs, commute_city, commute_skip};
use crate::db::{
    now_iso, normalize_company_name, today_date_str, Database, JobFilter, DEFAULT_DAILY_LIMIT,
    DEFAULT_FOLLOWUP_PROMPT, DEFAULT_PROFILE_ID, PLATFORM_DEFS,
};
use crate::ego::{
    build_boss_search_url, build_job51_search_url, build_liepin_search_url,
    build_nowcoder_search_url, build_zhaopin_search_url, check_ego_environment,
    extract_boss_encrypt_job_id, extract_streamed_items, make_search_intel_placeholder,
    normalize_parsed_resume, parse_marked_json, parse_patrol_progress_line,
    run_ego_script_in_slot, search_companies_intel_via_ego, SlotManager, DELIVER_BOSS_JS,
    DELIVER_JOB51_JS, DELIVER_LIEPIN_JS, DELIVER_NOWCODER_JS, DELIVER_ZHAOPIN_JS,
    FETCH_CHAT_MSGS_JS, FETCH_PHONE_JS, FINISH_SPACE_JS, OPEN_BOSS_JOB_JS, OPEN_BOSS_CHAT_JS,
    RENDER_RESUME_IMAGE_JS, RENDER_RESUME_PDF_JS, RESUME_PRINT_HTML, SCRAPE_BOSS_JS,
    SCRAPE_JOB51_JS, SCRAPE_LIEPIN_JS, SCRAPE_NOWCODER_JS, SCRAPE_ZHAOPIN_JS,
    SEARCH_OFFICIAL_CONTACT_JS, SEND_BOSS_REPLY_JS, SYNC_BOSS_CHATS_JS, SYNC_RESUME_JS,
};
use crate::llm::{
    analyze_job_with_llm, enrich_job_with_llm, fetch_models, generate_greeting_with_llm,
    is_llm_configured, refine_company_intel_with_llm, test_llm_connection,
};
use crate::matcher::{
    is_voice_outbound_job, match_resume_to_job, pick_greeting_by_template_style,
};
use crate::platform_sync::{
    normalize_platform, platform_label, reconcile_platform_items_with_mode,
};
use crate::profiles::{
    company_risk_modes, experience_mode_options, find_boss_city_by_code, find_boss_city_by_name,
    get_job_profile_preset, llm_provider_presets, matches_smart_tag, normalize_company_risk_mode,
    normalize_quick_greetings, parse_keyword_list, parse_smart_tags, serialize_profile_presets,
    BOSS_CITY_OPTIONS,
};
use crate::reply_advisor::generate_contextual_replies;
use crate::scoring::{
    build_raw_company_report, evaluate_job_risk, normalize_company_report,
    should_trigger_web_search,
};
use crate::updater::{
    check_github_update, download_and_prepare_update_with_sha256, get_current_version,
    is_asset_compatible_with_platform, launch_update_installer, DEFAULT_GITHUB_REPO,
};

pub trait EventSink: Send + Sync {
    fn emit(&self, event_name: &str, payload: Value);
    fn request_exit(&self) {}
}

pub struct NoopEventSink;
impl EventSink for NoopEventSink {
    fn emit(&self, _event_name: &str, _payload: Value) {}
}

#[derive(Clone)]
pub struct AppState {
    profile_lock: Arc<Mutex<()>>,
    pub db: Arc<Database>,
    pub slots: Arc<SlotManager>,
    pub recent_logs: Arc<Mutex<Vec<Value>>>,
    pub patrol_running: Arc<AtomicBool>,
    pub desktop_mode: Arc<AtomicBool>,
    pub event_sink: Arc<dyn EventSink>,
}

fn add_u64(total: &mut Option<u64>, value: Option<u64>) {
    if let Some(v) = value {
        *total = Some(total.unwrap_or(0).saturating_add(v));
    }
}

#[derive(Default)]
pub(crate) struct SingleRunTally {
    pub inserted: usize,
    pub updated: usize,
    pub kept: usize,
    pub filtered: usize,
}

impl SingleRunTally {
    pub fn record(&mut self, inserted: bool, kept: bool) {
        if inserted {
            self.inserted += 1;
        } else {
            self.updated += 1;
        }
        if kept {
            self.kept += 1;
        } else {
            self.filtered += 1;
        }
    }

    pub fn summary(&self, keyword: &str, profile_id: &str, scanned: usize) -> String {
        format!(
            "单词采集「{keyword}」({profile_id}) 扫描 {scanned} 条 · 新增 {} · 更新 {} · 留下 {} 条",
            self.inserted, self.updated, self.kept
        )
    }
}

pub(crate) fn format_result_summary(run_summary: &Value, auto_status: Option<&Value>) -> String {
    let num = |value: Option<&Value>| -> String {
        value
            .and_then(Value::as_u64)
            .map(|n| n.to_string())
            .unwrap_or_else(|| "未知".to_string())
    };
    let mut parts = vec![
        format!("上限 {}", num(run_summary.get("limit"))),
        format!("采集返回 {}", num(run_summary.get("returned"))),
        format!("过滤 {}", num(run_summary.get("filtered"))),
        format!("保留 {}", num(run_summary.get("kept"))),
        format!("新增 {}", num(run_summary.get("inserted"))),
        format!("更新已有 {}", num(run_summary.get("updated"))),
    ];
    match auto_status {
        Some(st) => {
            let sent = st.get("sentCount").and_then(Value::as_u64);
            parts.push(format!(
                "实际招呼 {}",
                sent.map(|n| n.to_string()).unwrap_or_else(|| "未知".to_string())
            ));
            let zero = if sent.unwrap_or(0) > 0 {
                "无（已发送）".to_string()
            } else {
                st.get("zeroSendReason")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                    .unwrap_or_else(|| "未记录明确原因".to_string())
            };
            parts.push(format!("零发送原因：{zero}"));
        }
        None => {
            parts.push("实际招呼 0".to_string());
            parts.push("零发送原因：未开启本轮自动首招呼".to_string());
        }
    }
    let scrape = run_summary.get("scrape");
    let has_diag = run_summary.get("mode").and_then(Value::as_str) == Some("SINGLE")
        || scrape
            .and_then(Value::as_object)
            .map(|obj| {
                ["scannedCards", "skippedExisting", "skippedPreFilter"]
                    .iter()
                    .any(|key| obj.get(*key).map(Value::is_number).unwrap_or(false))
            })
            .unwrap_or(false)
        || run_summary
            .get("earlyStops")
            .and_then(Value::as_array)
            .map(|rows| !rows.is_empty())
            .unwrap_or(false);
    if has_diag {
        parts.push(format!(
            "实际浏览 {}",
            num(scrape.and_then(|s| s.get("scannedCards")))
        ));
        parts.push(format!(
            "跳过 已存 {} / 预筛 {}",
            num(scrape.and_then(|s| s.get("skippedExisting"))),
            num(scrape.and_then(|s| s.get("skippedPreFilter")))
        ));
        let early_reason = if let Some(rows) = run_summary.get("earlyStops").and_then(Value::as_array)
        {
            if let Some(first) = rows.first() {
                let others = if rows.len() > 1 {
                    format!(" 等 {} 词", rows.len())
                } else {
                    String::new()
                };
                let keyword = first
                    .get("keyword")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .or_else(|| {
                        run_summary
                            .get("keyword")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                    })
                    .unwrap_or("未知");
                format!(
                    "关键词「{}」连续命中 {} 个已知岗位（阈值 {}，浏览 {} 张）{}",
                    keyword,
                    num(first.get("knownStreak")),
                    num(first.get("threshold")),
                    num(first.get("scanned")),
                    others
                )
            } else if run_summary.get("earlyStopKnown").and_then(Value::as_bool) == Some(true) {
                "未提前停止".to_string()
            } else {
                "未知".to_string()
            }
        } else {
            "未知".to_string()
        };
        parts.push(format!("提前停止原因：{early_reason}"));
    }
    parts.join(" · ")
}

pub fn normalize_log_line(message: &str, level: &str) -> (String, String) {
    if let Some(info) = crate::ego::parse_patrol_info_line(message) {
        let text = info
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or(message)
            .to_string();
        let next_level = info
            .get("level")
            .and_then(Value::as_str)
            .filter(|value| matches!(*value, "info" | "warn" | "error"))
            .unwrap_or("info")
            .to_string();
        return (text, next_level);
    }
    if message.contains("[EARLY_STOP]") {
        let cleaned = message.trim_start();
        let cleaned = cleaned.strip_prefix("[error]").map(str::trim_start).unwrap_or(cleaned);
        let cleaned = cleaned.strip_prefix("[EARLY_STOP]").map(str::trim_start).unwrap_or(cleaned);
        return (
            if cleaned.is_empty() { message.trim().to_string() } else { cleaned.to_string() },
            "info".to_string(),
        );
    }
    (message.to_string(), level.to_string())
}

impl AppState {
    pub fn new(db: Arc<Database>, event_sink: Arc<dyn EventSink>) -> Self {
        Self {
            db,
            slots: Arc::new(SlotManager::new()),
            profile_lock: Arc::new(Mutex::new(())),
            recent_logs: Arc::new(Mutex::new(Vec::new())),
            patrol_running: Arc::new(AtomicBool::new(false)),
            desktop_mode: Arc::new(AtomicBool::new(false)),
            event_sink,
        }
    }

    pub fn for_profile(&self, target_profile_id: &str) -> Result<Arc<Self>, String> {
        Ok(Arc::new(Self {
            db: Arc::new(self.db.for_profile(target_profile_id)?),
            ..self.clone()
        }))
    }

    fn check_binding(&self, value: &Value) -> Result<(), ApiResponse> {
        let Some(profile) = value.as_str().filter(|p| crate::db::valid_profile_id(p)) else {
            return Err(ApiResponse::err(400, "无效的账号绑定"));
        };
        if profile != self.db.active_profile_id()
            && (self.patrol_running.load(Ordering::SeqCst) || crate::auto_greet::status()["running"] == true) {
            return Err(ApiResponse::err(409, "巡检或自动首招呼运行中，禁止切换账号"));
        }
        Ok(())
    }

    pub fn mark_desktop_mode(&self) {
        self.desktop_mode.store(true, Ordering::SeqCst);
    }

    pub fn is_desktop_mode(&self) -> bool {
        self.desktop_mode.load(Ordering::SeqCst)
    }

    pub fn log_event(&self, message: &str, level: &str) {
        let (message, level) = normalize_log_line(message, level);
        let entry = json!({
            "time": now_iso(),
            "level": level,
            "message": message,
        });
        {
            let mut logs = self.recent_logs.lock().unwrap();
            logs.push(entry.clone());
            if logs.len() > 200 {
                let drain_n = logs.len() - 200;
                logs.drain(0..drain_n);
            }
        }
        self.event_sink.emit("log", entry);
    }

    pub fn emit_event(&self, kind: &str, payload: Value) {
        self.event_sink.emit(kind, payload);
    }
}

#[derive(Debug, Clone)]
pub struct ApiResponse {
    pub status: u16,
    pub body: Value,
}

impl ApiResponse {
    pub fn ok(body: Value) -> Self {
        Self { status: 200, body }
    }
    pub fn accepted(body: Value) -> Self {
        Self { status: 202, body }
    }
    pub fn err(status: u16, msg: impl Into<String>) -> Self {
        Self {
            status,
            body: json!({ "error": msg.into() }),
        }
    }
    pub fn err_payload(status: u16, body: Value) -> Self {
        Self { status, body }
    }
}

fn get_active_profile_id(db: &Database) -> String {
    db.active_profile_id()
}

fn parse_watchlist_keywords(settings: &HashMap<String, String>) -> Vec<String> {
    if let Some(raw) = settings.get("watchlist_keywords") {
        let list = parse_keyword_list(raw);
        if !list.is_empty() {
            return list;
        }
    }
    if let Some(raw) = settings.get("patrol_keywords") {
        let list = parse_keyword_list(raw);
        if !list.is_empty() {
            return list;
        }
    }
    if let Some(q) = settings.get("search_query").or_else(|| settings.get("search_keywords")) {
        let list = parse_keyword_list(q);
        if !list.is_empty() {
            return list;
        }
    }
    Vec::new()
}

fn resolve_boss_filter_params(settings: &HashMap<String, String>) -> (String, String, String) {
    let job_type = if settings.get("boss_fulltime_only").map(|s| s.as_str()) == Some("false") {
        String::new()
    } else {
        "1901".to_string()
    };
    let exp_mode = settings
        .get("filter_exp_mode")
        .or_else(|| settings.get("experience_mode"))
        .map(|s| s.as_str())
        .unwrap_or("all");
    let experience = match exp_mode {
        "fresh_1_3" => "108,102,103,104".to_string(),
        "3_5" => "105".to_string(),
        _ => String::new(),
    };
    let min_k = settings
        .get("filter_min_salary_k")
        .or_else(|| settings.get("expected_salary_min_k"))
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(0);
    let salary = if min_k >= 20 {
        "406".to_string()
    } else if min_k >= 10 {
        "405".to_string()
    } else if min_k >= 5 {
        "404".to_string()
    } else {
        String::new()
    };
    (job_type, experience, salary)
}

fn pick_match_payload(m: &Value) -> Value {
    json!({
        "matched_keywords": m.get("matched_keywords").cloned().unwrap_or(json!([])),
        "missing_keywords": m.get("missing_keywords").cloned().unwrap_or(json!([])),
        "missing_must_haves": m.get("missing_must_haves").cloned().unwrap_or(json!([])),
        "matched_clusters": m.get("matched_clusters").cloned().unwrap_or(json!([])),
        "dimensions": m.get("dimensions").cloned().unwrap_or(json!({})),
        "eligibility": m.get("eligibility").cloned().unwrap_or(json!({})),
        "salary_fit": m.get("salary_fit").cloned().unwrap_or(Value::Null),
        "apply_advice": m.get("apply_advice").cloned().unwrap_or(json!("REVISE_FIRST")),
        "advice_label": m.get("advice_label").cloned().unwrap_or(json!("")),
        "advice_summary": m.get("advice_summary").cloned().unwrap_or(json!("")),
        "revise_suggestions": m.get("revise_suggestions").cloned().unwrap_or(json!([])),
        "greeting_templates": m.get("greeting_templates").cloned().unwrap_or(json!([])),
        "used_llm": m.get("llm_refined").and_then(|v| v.as_bool()).or_else(|| m.get("used_llm").and_then(|v| v.as_bool())).unwrap_or(false),
        "llm_refined": m.get("llm_refined").cloned().unwrap_or(json!(false)),
    })
}

fn intel_payload_with_raw_report(job: &Value, intel: Option<&Value>) -> Value {
    let mut payload = intel.cloned().unwrap_or_else(|| json!({}));
    let existing_llm_report = job
        .pointer("/intel_json/company_report")
        .filter(|r| r.get("generated_by").and_then(|v| v.as_str()) == Some("llm"))
        .cloned();
    payload["company_report"] = existing_llm_report
        .unwrap_or_else(|| build_raw_company_report(job, intel));
    payload
}

fn normalize_auto_ai_mode(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "true" | "all" => "true",
        "selective" => "selective",
        _ => "false",
    }
}

fn is_likely_outsource_job(job: &Value) -> bool {
    use std::sync::OnceLock;
    const VENDORS: &[&str] = &[
        "软通", "中软", "博彦", "文思海辉", "法本", "德科", "科锐", "诚迈",
        "华钦", "佰钧成", "润和", "宇信", "长亮", "神州信息", "东软", "柯莱特",
        "中电金信", "高伟达", "新致软件", "信雅达", "赢时胜", "亿达", "微创软件",
    ];
    let company = job.get("company_name").and_then(|v| v.as_str()).unwrap_or("");
    if VENDORS.iter().any(|v| company.contains(v)) {
        return true;
    }
    let title = job.get("job_title").and_then(|v| v.as_str()).unwrap_or("");
    static NEG_RE: OnceLock<Regex> = OnceLock::new();
    static KW_RE: OnceLock<Regex> = OnceLock::new();
    static OD_RE: OnceLock<Regex> = OnceLock::new();
    let neg_re = NEG_RE.get_or_init(|| {
        Regex::new(r"(?:绝非|并非|不是|不做|不涉及|没有|无需|不用|非|不|无|免|零)\s*(?:外包|驻场|人力外派|劳务派遣|外派|驻点|外协|OD)").unwrap()
    });
    let cleaned = neg_re.replace_all(title, "");
    let kw_re = KW_RE.get_or_init(|| Regex::new(r"(?:外包|驻场|人力外派|劳务派遣|外派至|驻点|外协)").unwrap());
    if kw_re.is_match(&cleaned) {
        return true;
    }
    let od_re = OD_RE.get_or_init(|| Regex::new(r"(?i)(?:^|[^a-z0-9])od(?:[^a-z0-9]|$)").unwrap());
    od_re.is_match(&cleaned)
}

fn commute_for_display(settings: &std::collections::HashMap<String, String>, job: &Value) -> Value {
    let home = settings.get("home_city").map(String::as_str).unwrap_or("");
    if let Some(skip) = commute_skip(home, job) { return skip; }
    let comm = &job["commute"];
    if matches!(comm["status"].as_str(), Some("CROSS_CITY" | "CITY_UNKNOWN"))
        || (comm["status"] == "DONE" && (comm["home_address"].as_str() != settings.get("home_address").map(String::as_str)
            || comm["home_city"].as_str() != Some(commute_city(home).as_str()))) {
        return json!({});
    }
    comm.clone()
}

fn hydrate_job_detail(state: &AppState, mut job: Value) -> Value {
    job["commute"] = commute_for_display(&state.db.get_settings(), &job);
    let cname = job
        .get("company_name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let db_intel = state
        .db
        .get_company_intel(&cname)
        .unwrap_or_else(|| json!({}));
    let stored_intel = job
        .get("intel_json")
        .filter(|v| v.as_object().map(|o| !o.is_empty()).unwrap_or(false))
        .cloned()
        .unwrap_or_else(|| json!({}));
    let mut merged_intel = db_intel;
    if let (Some(target), Some(source)) = (merged_intel.as_object_mut(), stored_intel.as_object()) {
        for (key, value) in source {
            target.insert(key.clone(), value.clone());
        }
    }
    if merged_intel
        .pointer("/company_report")
        .and_then(|v| v.as_object())
        .map(|o| o.is_empty())
        .unwrap_or(true)
    {
        merged_intel["company_report"] = build_raw_company_report(&job, Some(&merged_intel));
    }
    job["intel"] = merged_intel;
    job["company_history"] = json!(state.db.get_company_delivery_history(&cname));
    job["blacklisted"] = state.db.check_blacklisted(&cname).unwrap_or(Value::Null);
    job
}

fn normalize_ai_scope(raw: Option<&str>) -> &'static str {
    match raw.unwrap_or("all").trim().to_ascii_lowercase().as_str() {
        "intel" | "company" | "company_intel" => "intel",
        "analysis" | "match" | "score" => "analysis",
        "greeting" | "greet" => "greeting",
        _ => "all",
    }
}

fn finalize_company_report_into_intel(
    state: &AppState,
    job: &Value,
    intel: &mut Value,
    raw_report: Option<&Value>,
    company_name: &str,
    normalized: &str,
    fetched_web: bool,
    used_model: &str,
    elapsed_ms: i64,
) -> (Value, usize) {
    let mut report = normalize_company_report(raw_report, "llm");
    let allowed_urls: std::collections::HashSet<String> = intel
        .get("snippets")
        .and_then(|v| v.as_array())
        .into_iter()
        .flatten()
        .chain(
            intel
                .pointer("/company_report/sources")
                .and_then(|v| v.as_array())
                .into_iter()
                .flatten(),
        )
        .filter_map(|item| item.get("url").and_then(|v| v.as_str()))
        .map(str::trim)
        .filter(|url| !url.is_empty())
        .map(String::from)
        .collect();
    if !allowed_urls.is_empty() {
        if let Some(sources) = report.get_mut("sources").and_then(|v| v.as_array_mut()) {
            sources.retain(|item| {
                item.get("url")
                    .and_then(|v| v.as_str())
                    .map(|url| allowed_urls.contains(url))
                    .unwrap_or(false)
            });
        }
    } else {
        report["sources"] = json!([]);
    }
    if report
        .get("sources")
        .and_then(|v| v.as_array())
        .map(|a| a.is_empty())
        .unwrap_or(true)
    {
        report["sources"] = build_raw_company_report(job, Some(intel))["sources"].clone();
    }
    let sources_count = report
        .get("sources")
        .and_then(|v| v.as_array())
        .map(|a| a.len())
        .unwrap_or(0);
    report["ai_model"] = json!(used_model);
    report["ai_elapsed_ms"] = json!(elapsed_ms);
    report["web_searched"] = json!(fetched_web);
    report["sources_count"] = json!(sources_count);
    report["updated_at"] = json!(now_iso());

    intel["company_report"] = report.clone();
    intel["company_name"] = json!(company_name);
    intel["normalized_company"] = json!(normalized);
    intel["searched_at"] = json!(if fetched_web {
        now_iso()
    } else {
        state
            .db
            .get_company_intel(company_name)
            .and_then(|v| v.get("searched_at").and_then(|s| s.as_str()).map(String::from))
            .unwrap_or_else(now_iso)
    });
    let _ = state.db.upsert_company_intel(intel);
    (report, sources_count)
}

fn store_assessment(fields: &mut Map<String, Value>, scope: &str, result: &Value) {
    let name = if scope == "analysis" { "岗位匹配分（独立分析）" } else { "综合推荐分（综合分析）" };
    fields.insert("score_scope".into(), json!(scope));
    fields.insert(format!("{scope}_assessment"), json!({
        "name":name, "score":result["match_score"], "rubric":result["rubric"],
        "ratings":result["ratings"], "deductions":result["deductions"], "reason":result["match_reason"],
        "gaps":result["gap_points"], "verdict":result["match_verdict"], "updated_at":now_iso()
    }));
}

async fn enrich_stored_job(
    state: &AppState,
    job: &Value,
    run_web_search: bool,
    force_intel_refresh: bool,
    scope: &str,
    style: Option<&str>,
) -> Result<Value, String> {
    let total_started = std::time::Instant::now();
    let eff_scope = normalize_ai_scope(Some(scope));
    let mut settings = state.db.get_settings();
    if let Some(style) = style {
        settings.insert("greeting_prompt".into(), style.into());
    }
    if !is_llm_configured(&settings) {
        return Err("请先在设置中配置 AI 模型".to_string());
    }
    let resume = state.db.get_primary_resume();
    let company_name = job
        .get("company_name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let normalized = job
        .get("normalized_company")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| normalize_company_name(&company_name));

    let cached_fresh = if force_intel_refresh {
        None
    } else {
        state.db.get_fresh_company_report(&normalized, 7 * 24 * 60 * 60)
    };
    let cache_is_llm = cached_fresh
        .as_ref()
        .map(|r| {
            r.get("generated_by").and_then(|v| v.as_str()) == Some("llm")
                && r.get("sources")
                    .and_then(|v| v.as_array())
                    .map(|a| !a.is_empty())
                    .unwrap_or(false)
        })
        .unwrap_or(false);
    let should_fetch_web = (eff_scope == "intel" || eff_scope == "all")
        && run_web_search
        && (force_intel_refresh || !cache_is_llm);

    let mut intel = job
        .get("intel_json")
        .filter(|v| v.as_object().map(|o| !o.is_empty()).unwrap_or(false))
        .cloned()
        .or_else(|| state.db.get_company_intel(&company_name))
        .unwrap_or_else(|| crate::ego::make_search_intel_placeholder(&company_name));
    let mut fetched_web = false;
    if should_fetch_web && !company_name.is_empty() {
        let custom_bin = settings.get("ego_browser_path").map(|s| s.as_str()).unwrap_or("");
        let pid = get_active_profile_id(&state.db);
        state.log_event(
            &format!("正在为「{company_name}」抓取企业背景与真实口碑片段..."),
            "info",
        );
        let intel_map = search_companies_intel_via_ego(
            &state.slots,
            custom_bin,
            &[company_name.clone()],
            &pid,
            |line| state.log_event(line, "info"),
        )
        .await;
        if let Some(found) = intel_map.get(&company_name) {
            let _ = state.db.upsert_company_intel(found);
            intel = found.clone();
            fetched_web = true;
        } else {
            intel["search_status"] = json!("SKIPPED");
        }
    }
    if let Some(report) = cached_fresh {
        let current_ready = intel
            .pointer("/company_report/generated_by")
            .and_then(|v| v.as_str())
            == Some("llm");
        if !current_ready {
            intel["company_report"] = report;
        }
    }

    let job_id = job.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
    let mut match_obj = job
        .get("match")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();

    // SCOPE 1: 仅企业背调 AI 提炼（绝不修改评分、招呼语与追问）
    if eff_scope == "intel" {
        let llm_res = refine_company_intel_with_llm(job, Some(&intel), &settings).await;
        if llm_res.get("used_llm").and_then(|v| v.as_bool()) != Some(true) {
            return Err(llm_res
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("AI 企业背调提炼失败")
                .to_string());
        }
        let used_model = llm_res
            .get("model")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .or_else(|| settings.get("llm_model").map(|s| s.as_str()))
            .unwrap_or("")
            .to_string();
        let elapsed_ms = total_started.elapsed().as_millis() as i64;
        // Re-read freshest match/greeting state isn't needed here because intel only patches intel_json & intel_summary
        let (report, _sources_count) = finalize_company_report_into_intel(
            state,
            job,
            &mut intel,
            llm_res.get("company_report"),
            &company_name,
            &normalized,
            fetched_web,
            &used_model,
            elapsed_ms,
        );
        let mut patch = Map::new();
        patch.insert(
            "intel_summary".into(),
            json!(report.get("business").and_then(|v| v.as_str()).unwrap_or("")),
        );
        patch.insert("intel_json".into(), intel);
        return state
            .db
            .update_job_fields(job_id, &patch)
            .map(|updated| hydrate_job_detail(state, updated.unwrap_or_else(|| job.clone())));
    }

    // SCOPE 2: 仅 AI 定制打招呼语（绝不修改评分、追问与企业背调；重读最新 match 防并发写覆盖）
    if eff_scope == "greeting" {
        let llm_res = generate_greeting_with_llm(job, &resume, Some(&intel), &settings).await;
        if llm_res.get("used_llm").and_then(|v| v.as_bool()) != Some(true) {
            return Err(llm_res
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("AI 生成招呼语失败")
                .to_string());
        }
        let used_model = llm_res
            .get("model")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .or_else(|| settings.get("llm_model").map(|s| s.as_str()))
            .unwrap_or("")
            .to_string();
        let greeting_out = llm_res
            .get("greeting")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let elapsed_ms = total_started.elapsed().as_millis() as i64;
        let fresh_job = state.db.get_job_by_id(job_id).unwrap_or_else(|| job.clone());
        let mut fresh_match = fresh_job
            .get("match")
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();
        fresh_match.insert(
            "ai_greeting_fact_guard".to_string(),
            llm_res
                .get("greeting_fact_guard")
                .cloned()
                .unwrap_or_else(|| json!({})),
        );
        fresh_match.insert(
            "ai_greeting_generated".to_string(),
            json!(!greeting_out.trim().is_empty()),
        );
        fresh_match.insert("ai_greeting_model".to_string(), json!(used_model));
        fresh_match.insert("ai_greeting_updated_at".to_string(), json!(now_iso()));
        fresh_match.insert("ai_greeting_elapsed_ms".to_string(), json!(elapsed_ms));

        let mut patch = Map::new();
        if !greeting_out.trim().is_empty() {
            patch.insert("custom_greeting".into(), json!(greeting_out));
        }
        patch.insert("match".into(), Value::Object(fresh_match));
        return state
            .db
            .update_job_fields(job_id, &patch)
            .map(|updated| hydrate_job_detail(state, updated.unwrap_or_else(|| job.clone())));
    }

    // SCOPE 3: 仅 AI 岗位深度评估 + 3 条追问（绝不覆写招呼语或企业背调；重读最新 match 防并发写覆盖）
    if eff_scope == "analysis" {
        let llm_started = std::time::Instant::now();
        let llm_res = analyze_job_with_llm(job, &resume, Some(&intel), &settings).await;
        let llm_elapsed_ms = llm_started.elapsed().as_millis() as i64;
        if llm_res.get("used_llm").and_then(|v| v.as_bool()) != Some(true) {
            return Err(llm_res
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("AI 深度分析失败")
                .to_string());
        }
        let used_model = llm_res
            .get("model")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .or_else(|| settings.get("llm_model").map(|s| s.as_str()))
            .unwrap_or("")
            .to_string();
        let probe_count = llm_res
            .get("probe_questions")
            .and_then(|v| v.as_array())
            .map(|a| a.len())
            .unwrap_or(0);
        let matched_pts = llm_res.get("matched_points").cloned().unwrap_or(json!([]));
        let gap_pts = llm_res.get("gap_points").cloned().unwrap_or(json!([]));
        let fresh_job = state.db.get_job_by_id(job_id).unwrap_or_else(|| job.clone());
        let mut fresh_match = fresh_job
            .get("match")
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();
        if !fresh_match.contains_key("rule_score") {
            let was_ai = fresh_match.get("ai_enriched").and_then(|v| v.as_bool()).unwrap_or(false);
            let baseline = if !was_ai {
                fresh_job.get("match_score").and_then(|v| v.as_i64()).unwrap_or(0)
            } else {
                let re_rule = match_resume_to_job(&fresh_job, &resume, &settings);
                re_rule.get("match_score").and_then(|v| v.as_i64()).unwrap_or(0)
            };
            fresh_match.insert("rule_score".to_string(), json!(baseline));
        }
        store_assessment(&mut fresh_match, "analysis", &llm_res);
        fresh_match.insert("ai_enriched".to_string(), json!(true));
        if let Some(sc) = llm_res.get("match_score").and_then(|v| v.as_i64()) {
            fresh_match.insert("ai_score".to_string(), json!(sc));
        }
        fresh_match.insert("ai_match_reason".to_string(), llm_res.get("match_reason").cloned().unwrap_or(json!("")));
        fresh_match.insert("ai_verdict".to_string(), llm_res.get("match_verdict").cloned().unwrap_or(json!("")));
        fresh_match.insert("ai_interview_questions".to_string(), llm_res["interview_questions"].clone());
        fresh_match.insert("ai_probe_questions".to_string(), llm_res.get("probe_questions").cloned().unwrap_or(json!([])));
        fresh_match.insert("matched_points".to_string(), matched_pts.clone());
        fresh_match.insert("ai_hits".to_string(), matched_pts);
        fresh_match.insert("gap_points".to_string(), gap_pts.clone());
        fresh_match.insert("ai_concerns".to_string(), gap_pts);
        fresh_match.insert("ai_rubric".to_string(), llm_res.get("rubric").cloned().unwrap_or(json!({})));
        fresh_match.insert("used_llm".to_string(), json!(true));
        fresh_match.insert("llm_refined".to_string(), json!(true));
        fresh_match.insert("ai_model".to_string(), json!(used_model));
        fresh_match.insert("ai_updated_at".to_string(), json!(now_iso()));
        fresh_match.insert("ai_elapsed_ms".to_string(), json!(total_started.elapsed().as_millis() as i64));
        fresh_match.insert("ai_llm_elapsed_ms".to_string(), json!(llm_elapsed_ms));
        fresh_match.insert("ai_probe_count".to_string(), json!(probe_count));

        let mut patch = Map::new();
        patch.insert(
            "match_score".into(),
            llm_res.get("match_score").cloned().unwrap_or(json!(fresh_job.get("match_score").cloned().unwrap_or(json!(0)))),
        );
        patch.insert("match".into(), Value::Object(fresh_match));
        return state
            .db
            .update_job_fields(job_id, &patch)
            .map(|updated| hydrate_job_detail(state, updated.unwrap_or_else(|| job.clone())));
    }

    // Preserve pre-AI rule score for "all" scope
    if !match_obj.contains_key("rule_score") {
        let was_ai = match_obj.get("ai_enriched").and_then(|v| v.as_bool()).unwrap_or(false);
        let baseline = if !was_ai {
            job.get("match_score").and_then(|v| v.as_i64()).unwrap_or(0)
        } else {
            let re_rule = match_resume_to_job(job, &resume, &settings);
            re_rule.get("match_score").and_then(|v| v.as_i64()).unwrap_or(0)
        };
        match_obj.insert("rule_score".to_string(), json!(baseline));
    }

    // SCOPE 4 ("all"): 兼容全量一次分析（用于新岗自动分析开关与旧调用）
    let llm_started = std::time::Instant::now();
    let llm_res = enrich_job_with_llm(job, &resume, Some(&intel), &settings).await;
    let llm_elapsed_ms = llm_started.elapsed().as_millis() as i64;
    if llm_res.get("used_llm").and_then(|v| v.as_bool()) != Some(true) {
        return Err(llm_res
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("AI 深度分析失败")
            .to_string());
    }
    let used_model = llm_res
        .get("model")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .or_else(|| settings.get("llm_model").map(|s| s.as_str()))
        .unwrap_or("")
        .to_string();
    let total_elapsed_ms = total_started.elapsed().as_millis() as i64;
    let (report, sources_count) = finalize_company_report_into_intel(
        state,
        job,
        &mut intel,
        llm_res.get("company_report"),
        &company_name,
        &normalized,
        fetched_web,
        &used_model,
        total_elapsed_ms,
    );

    // Independent analysis may have completed during the combined request.
    if let Some(fresh) = state.db.get_job_by_id(job_id) {
        if let Some(prior) = fresh.pointer("/match/analysis_assessment") {
            match_obj.insert("analysis_assessment".into(), prior.clone());
        }
    }
    store_assessment(&mut match_obj, "all", &llm_res);
    match_obj.insert("ai_enriched".to_string(), json!(true));
    if let Some(sc) = llm_res.get("match_score").and_then(|v| v.as_i64()) {
        match_obj.insert("ai_score".to_string(), json!(sc));
    }
    match_obj.insert(
        "ai_match_reason".to_string(),
        llm_res.get("match_reason").cloned().unwrap_or(json!("")),
    );
    match_obj.insert(
        "ai_verdict".to_string(),
        llm_res.get("match_verdict").cloned().unwrap_or(json!("")),
    );
    match_obj.insert("ai_interview_questions".to_string(), llm_res["interview_questions"].clone());
    match_obj.insert(
        "ai_probe_questions".to_string(),
        llm_res.get("probe_questions").cloned().unwrap_or(json!([])),
    );
    let matched_pts = llm_res.get("matched_points").cloned().unwrap_or(json!([]));
    let gap_pts = llm_res.get("gap_points").cloned().unwrap_or(json!([]));
    match_obj.insert("matched_points".to_string(), matched_pts.clone());
    match_obj.insert("ai_hits".to_string(), matched_pts);
    match_obj.insert("gap_points".to_string(), gap_pts.clone());
    match_obj.insert("ai_concerns".to_string(), gap_pts);
    match_obj.insert(
        "ai_rubric".to_string(),
        llm_res.get("rubric").cloned().unwrap_or(json!({})),
    );
    match_obj.insert(
        "ai_greeting_fact_guard".to_string(),
        llm_res
            .get("greeting_fact_guard")
            .cloned()
            .unwrap_or_else(|| json!({})),
    );
    match_obj.insert("used_llm".to_string(), json!(true));
    match_obj.insert("llm_refined".to_string(), json!(true));
    let greeting_out = llm_res
        .get("greeting")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let probe_count = llm_res
        .get("probe_questions")
        .and_then(|v| v.as_array())
        .map(|a| a.len())
        .unwrap_or(0);
    let ai_updated_at = now_iso();
    match_obj.insert("ai_model".to_string(), json!(used_model));
    match_obj.insert("ai_updated_at".to_string(), json!(ai_updated_at));
    match_obj.insert("ai_elapsed_ms".to_string(), json!(total_elapsed_ms));
    match_obj.insert("ai_llm_elapsed_ms".to_string(), json!(llm_elapsed_ms));
    match_obj.insert("ai_web_searched".to_string(), json!(fetched_web));
    match_obj.insert("ai_web_sources_count".to_string(), json!(sources_count));
    match_obj.insert("ai_greeting_generated".to_string(), json!(!greeting_out.trim().is_empty()));
    match_obj.insert("ai_greeting_model".to_string(), json!(used_model));
    match_obj.insert("ai_greeting_updated_at".to_string(), json!(ai_updated_at));
    match_obj.insert("ai_probe_count".to_string(), json!(probe_count));
    match_obj.insert("ai_intel_refined".to_string(), json!(true));

    let mut patch = Map::new();
    patch.insert(
        "match_score".into(),
        llm_res.get("match_score").cloned().unwrap_or(json!(job.get("match_score").cloned().unwrap_or(json!(0)))),
    );
    if !greeting_out.is_empty() {
        patch.insert("custom_greeting".into(), json!(greeting_out));
    }
    patch.insert("match".into(), Value::Object(match_obj));
    patch.insert(
        "intel_summary".into(),
        json!(report
            .get("business")
            .and_then(|v| v.as_str())
            .unwrap_or("")),
    );
    patch.insert("intel_json".into(), intel);
    state
        .db
        .update_job_fields(job_id, &patch)
        .map(|updated| hydrate_job_detail(state, updated.unwrap_or_else(|| job.clone())))
}

async fn score_and_store_job(
    state: &AppState,
    raw_job: &Value,
    run_web_search: bool,
    use_llm: bool,
) -> Result<Value, String> {
    score_and_store_job_ex(state, raw_job, run_web_search, use_llm)
        .await
        .map(|(job, _)| job)
}

async fn score_and_store_job_ex(
    state: &AppState,
    raw_job: &Value,
    run_web_search: bool,
    use_llm: bool,
) -> Result<(Value, bool), String> {
    let settings = state.db.get_settings();
    let resume = state.db.get_primary_resume();
    let company_name = raw_job
        .get("company_name")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let blacklisted = state.db.check_blacklisted(company_name);

    let mut intel = state.db.get_company_intel(company_name);
    if run_web_search && intel.is_none() && !company_name.is_empty() && blacklisted.is_none() {
        let elig = crate::matcher::evaluate_job_eligibility(raw_job, &settings, Some(&resume));
        if elig.get("eligible").and_then(|v| v.as_bool()).unwrap_or(false) {
            let (needed, _) = should_trigger_web_search(raw_job);
            if needed {
                let custom_bin = settings.get("ego_browser_path").map(|s| s.as_str()).unwrap_or("");
                let pid = get_active_profile_id(&state.db);
                let map = search_companies_intel_via_ego(
                    &state.slots,
                    custom_bin,
                    &[company_name.to_string()],
                    &pid,
                    |m| state.log_event(m, "info"),
                )
                .await;
                if let Some(found) = map.get(company_name) {
                    let _ = state.db.upsert_company_intel(found);
                    intel = Some(found.clone());
                }
            }
        }
    }

    let risk_mode = normalize_company_risk_mode(
        settings
            .get("company_risk_mode")
            .map(|s| s.as_str())
            .unwrap_or("balanced"),
    );
    let risk = evaluate_job_risk(raw_job, intel.as_ref(), blacklisted.as_ref(), risk_mode);

    let mut merged = raw_job.clone();
    if let (Some(m_obj), Some(r_obj)) = (merged.as_object_mut(), risk.as_object()) {
        for (k, v) in r_obj {
            m_obj.insert(k.clone(), v.clone());
        }
    }

    let match_res = match_resume_to_job(&merged, &resume, &settings);

    let manual_restored = raw_job.get("filter_reason").and_then(|v| v.as_str()) == Some("人工放行");
    let filter_status = if manual_restored {
        "PASS".to_string()
    } else {
        match_res
            .pointer("/eligibility/filter_status")
            .and_then(|v| v.as_str())
            .unwrap_or("PASS")
            .to_string()
    };
    let filter_reason = if manual_restored {
        "人工放行".to_string()
    } else {
        match_res
            .pointer("/eligibility/filter_reason")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };

    let apply_advice_raw = match_res
        .get("apply_advice")
        .and_then(|v| v.as_str())
        .unwrap_or("REVISE_FIRST");
    let apply_advice = if manual_restored && apply_advice_raw == "LOW_FIT" {
        "REVISE_FIRST"
    } else {
        apply_advice_raw
    };

    let mut to_save = merged;
    to_save["match_score"] = match_res.get("match_score").cloned().unwrap_or(json!(0));
    to_save["apply_advice"] = json!(apply_advice);
    to_save["filter_status"] = json!(filter_status);
    to_save["filter_reason"] = json!(filter_reason);
    let mut picked_match = pick_match_payload(&match_res);
    if raw_job
        .pointer("/match/ai_enriched")
        .and_then(|v| v.as_bool())
        == Some(true)
    {
        for key in [
            "score_scope",
            "analysis_assessment",
            "all_assessment",
            "rule_score",
            "ai_enriched",
            "ai_score",
            "ai_match_reason",
            "ai_verdict",
            "ai_probe_questions",
            "ai_interview_questions",
            "matched_points",
            "gap_points",
            "ai_rubric",
            "ai_greeting_fact_guard",
            "ai_model",
            "ai_updated_at",
            "ai_elapsed_ms",
            "ai_llm_elapsed_ms",
            "ai_web_searched",
            "ai_web_sources_count",
            "ai_greeting_generated",
            "ai_greeting_model",
            "ai_greeting_updated_at",
            "ai_greeting_elapsed_ms",
            "ai_probe_count",
            "ai_intel_refined",
        ] {
            if let Some(value) = raw_job.pointer(&format!("/match/{key}")) {
                picked_match[key] = value.clone();
            }
        }
    }
    if let Some(score) = picked_match["ai_score"].as_i64() {
        picked_match["rule_score"] = to_save["match_score"].clone();
        to_save["match_score"] = json!(score);
    }
    to_save["match"] = picked_match;
    to_save["tailored_resume"] = match_res.get("tailored_resume").cloned().unwrap_or(json!({}));
    to_save["custom_greeting"] = match_res.get("custom_greeting").cloned().unwrap_or(json!(""));
    if let Some(sum) = intel.as_ref().and_then(|i| i.get("summary")).and_then(|v| v.as_str()) {
        to_save["intel_summary"] = json!(sum);
    }
    let intel_payload = intel_payload_with_raw_report(&to_save, intel.as_ref());
    let has_llm_report = intel_payload
        .pointer("/company_report/generated_by")
        .and_then(|v| v.as_str())
        == Some("llm");
    if intel.is_some() && !company_name.trim().is_empty() && !has_llm_report {
        let mut cache_payload = intel_payload.clone();
        cache_payload["company_name"] = json!(company_name);
        cache_payload["normalized_company"] = json!(normalize_company_name(company_name));
        cache_payload["searched_at"] = json!(now_iso());
        let _ = state.db.upsert_company_intel(&cache_payload);
    }
    to_save["intel_json"] = intel_payload;

    let (id, is_new) = state.db.upsert_job(&to_save)?;
    let mut stored = state.db.get_job_by_id(id).unwrap_or(to_save);
    let is_pass = stored.get("filter_status").and_then(|v| v.as_str()).unwrap_or("PASS") == "PASS";
    let llm_ready = is_llm_configured(&settings);
    let auto_enrich_mode = normalize_auto_ai_mode(
        settings
            .get("auto_ai_enrich_on_scrape")
            .map(|s| s.as_str())
            .unwrap_or("false"),
    );
    let should_auto_enrich = match auto_enrich_mode {
        "true" => true,
        "selective" => {
            let sc = stored.get("match_score").and_then(|v| v.as_i64()).unwrap_or(0);
            let zone = stored.get("zone").and_then(|v| v.as_str()).unwrap_or("GREEN");
            sc >= 80 && zone != "RED" && !is_likely_outsource_job(&stored)
        }
        _ => false,
    };
    if is_pass && llm_ready && (use_llm || (is_new && should_auto_enrich)) {
        match enrich_stored_job(state, &stored, false, false, "all", None).await {
            Ok(enriched) => stored = enriched,
            Err(e) => state.log_event(&format!("AI 深度分析未完成：{e}"), "warn"),
        }
    }
    Ok((stored, is_new))
}

pub fn build_state_payload(state: &AppState) -> Value {
    let settings = state.db.get_settings();
    let tracks: Vec<Value> = state
        .db
        .get_tracks()
        .into_iter()
        .map(|mut t| {
            let pid = t.get("profile_id").and_then(|v| v.as_str()).unwrap_or(DEFAULT_PROFILE_ID);
            let td = state.db.count_today_deliveries(pid);
            t["today_delivered"] = json!(td);
            t
        })
        .collect();

    let mut masked_settings = Map::new();
    for (k, v) in &settings {
        if k.starts_with("email_") && !crate::email_summary::mail_config::EMAIL_PUBLIC_KEYS.contains(&k.as_str()) {continue;}
        if k == "llm_api_key" || k == "amap_api_key" {
            masked_settings.insert(
                k.clone(),
                json!(if v.is_empty() { "" } else { "******" }),
            );
        } else {
            masked_settings.insert(k.clone(), json!(v));
        }
    }
    let has_llm_key = settings
        .get("llm_api_key")
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    let has_amap_key = settings
        .get("amap_api_key")
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    masked_settings.insert("has_llm_key".to_string(), json!(has_llm_key));
    masked_settings.insert("has_amap_key".to_string(), json!(has_amap_key));

    let ui_locale = settings
        .get("ui_locale")
        .and_then(|s| crate::locale::normalize_ui_locale_pref(s))
        .unwrap_or("auto");
    let system_locale = crate::locale::detect_system_locale();
    let resolved_locale = crate::locale::resolve_ui_locale(&ui_locale, system_locale);

    let all_jobs = state.db.get_jobs_for_state();
    let smart_tags_raw = settings
        .get("custom_smart_tags")
        .or_else(|| settings.get("smart_tags_json"))
        .map(|s| s.as_str())
        .unwrap_or("");
    let smart_tags = parse_smart_tags(smart_tags_raw);
    let history_map = state.db.get_company_history_map();
    let blacklist_map = state.db.get_blacklist_map();
    let blacklist_names: HashSet<&str> = blacklist_map
        .values()
        .filter_map(|b| b.get("company_name").and_then(|v| v.as_str()))
        .collect();

    let active_pid_for_yu = get_active_profile_id(&state.db);
    let yu_locks = state.db.load_unread_followup_locks(&active_pid_for_yu, "boss");
    let yu_ledger = state.db.list_unread_followup_ledger(&active_pid_for_yu);
    let yu_now_ms = chrono::Utc::now().timestamp_millis();

    let slim_jobs: Vec<Value> = all_jobs
        .iter()
        .map(|j| {
            let cname = j.get("company_name").and_then(|v| v.as_str()).unwrap_or("");
            let ncomp = j.get("normalized_company").and_then(|v| v.as_str()).unwrap_or("");
            let jtitle = j.get("job_title").and_then(|v| v.as_str()).unwrap_or("");
            let jd_text = j.get("jd_text").and_then(|v| v.as_str()).unwrap_or("");
            let mquery = j.get("matched_query").and_then(|v| v.as_str()).unwrap_or("");
            let comm = commute_for_display(&settings, j);

            let tag_ids: Vec<String> = smart_tags
                .iter()
                .filter(|t| matches_smart_tag(jtitle, jd_text, mquery, t))
                .map(|t| t.id.clone())
                .collect();

            let hist_key = if !ncomp.is_empty() { ncomp } else { cname };
            let comp_hist = history_map.get(hist_key).cloned().unwrap_or_default();
            let is_bl = (!ncomp.is_empty() && blacklist_map.contains_key(ncomp))
                || blacklist_names.contains(cname);

            let matched_kws: Vec<Value> = j
                .pointer("/match/matched_keywords")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().take(8).cloned().collect())
                .unwrap_or_default();
            let welfare_tags = j.get("welfare_tags").cloned().unwrap_or_else(|| {
                j.pointer("/external_meta/welfare_tags")
                    .cloned()
                    .unwrap_or(json!([]))
            });
            let work_time_hint = j
                .get("work_time_hint")
                .cloned()
                .or_else(|| j.pointer("/external_meta/work_time_hint").cloned())
                .unwrap_or(json!(""));
            let ai_enriched = j
                .pointer("/match/ai_enriched")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let ai_match_reason = j
                .pointer("/match/ai_match_reason")
                .cloned()
                .unwrap_or(json!(""));
            let ai_verdict = j
                .pointer("/match/ai_verdict")
                .cloned()
                .unwrap_or(json!(""));
            let company_report_ready = j
                .get("company_report_ready")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);

            json!({
                "id": j.get("id").cloned().unwrap_or(json!(0)),
                "external_id": j.get("external_id").cloned().unwrap_or(Value::Null),
                "job_title": jtitle,
                "company_name": cname,
                "normalized_company": ncomp,
                "scale": j.get("scale").cloned().unwrap_or(json!("")),
                "financing": j.get("financing").cloned().unwrap_or(json!("")),
                "industry": j.get("industry").cloned().unwrap_or(json!("")),
                "city": j.get("city").cloned().unwrap_or(json!("")),
                "area_district": j.get("area_district").cloned().unwrap_or(json!("")),
                "work_address": j.get("work_address").cloned().unwrap_or(json!("")),
                "recruiter_title": j.get("recruiter_title").cloned().unwrap_or(json!("")),
                "recruiter_name": j.get("recruiter_name").cloned().unwrap_or(json!("")),
                "recruiter_active": j.get("recruiter_active").cloned().unwrap_or(json!("")),
                "salary_range": j.get("salary_range").cloned().unwrap_or(json!("")),
                "experience_req": j.get("experience_req").cloned().unwrap_or(json!("")),
                "education_req": j.get("education_req").cloned().unwrap_or(json!("")),
                "job_url": j.get("job_url").cloned().unwrap_or(json!("")),
                "source_profile_id": j.get("source_profile_id").cloned().unwrap_or(json!("")),
                "assigned_profile_id": j.get("assigned_profile_id").cloned().unwrap_or(Value::Null),
                "risk_score": j.get("risk_score").cloned().unwrap_or(json!(10)),
                "zone": j.get("zone").cloned().unwrap_or(json!("GREEN")),
                "recommended_track": j.get("recommended_track").cloned().unwrap_or(json!("常规直投")),
                "manual_track": j.get("manual_track").cloned().unwrap_or(Value::Null),
                "match_score": j.get("match_score").cloned().unwrap_or(json!(0)),
                "matched_query": mquery,
                "apply_advice": j.get("apply_advice").cloned().unwrap_or(json!("REVISE_FIRST")),
                "filter_status": j.get("filter_status").cloned().unwrap_or(json!("PASS")),
                "filter_reason": j.get("filter_reason").cloned().unwrap_or(json!("")),
                "status": j.get("status").cloned().unwrap_or(json!("NEW")),
                "notes": j.get("notes").cloned().unwrap_or(json!("")),
                "platform": j.get("platform").cloned().unwrap_or(json!("boss")),
                "platform_stage_key": j["platform_stage_key"],
                "platform_stage": j.get("platform_stage").cloned().unwrap_or(json!("")),
                "last_synced_at": j.get("last_synced_at").cloned().unwrap_or(json!("")),
                "external_meta": j.get("external_meta").cloned().unwrap_or(json!({})),
                "welfare_tags": welfare_tags,
                "work_time_hint": work_time_hint,
                "ai_enriched": ai_enriched,
                "ai_match_reason": ai_match_reason,
                "ai_verdict": ai_verdict,
                "company_report_ready": company_report_ready,
                "boss_unread_count": j.get("boss_unread_count").cloned().unwrap_or(json!(0)),
                "boss_stage": j.get("boss_stage").cloned().unwrap_or(json!("")),
                "is_favorite": j.get("is_favorite").cloned().unwrap_or(json!(false)),
                "is_voice_outbound": is_voice_outbound_job(j),
                "smart_tag_ids": tag_ids,
                "jd_text": jd_text,
                "customer_brand": j["customer_brand"],
                "customer_address": j["customer_address"],
                "created_at": j.get("created_at").cloned().unwrap_or(json!("")),
                "updated_at": j.get("updated_at").cloned().unwrap_or(json!("")),
                "commute": if comm.get("status").is_some() { comm } else { json!({}) },
                "match": {
                    "apply_advice": j.pointer("/match/apply_advice").cloned().unwrap_or_else(|| j.get("apply_advice").cloned().unwrap_or(json!("REVISE_FIRST"))),
                    "advice_label": j.pointer("/match/advice_label").cloned().unwrap_or(json!("")),
                    // Historical jobs may have been scored against an older salary range.
                    "salary_fit": crate::matcher::evaluate_salary_fit(j["salary_range"].as_str().unwrap_or(""), &settings),
                    "matched_keywords": matched_kws,
                    "ai_enriched": ai_enriched,
                    "score_scope": j.pointer("/match/score_scope"),
                    "analysis_assessment": j.pointer("/match/analysis_assessment"),
                    "all_assessment": j.pointer("/match/all_assessment"),
                    "ai_score": j.pointer("/match/ai_score").or_else(|| j.get("match_score")).cloned().unwrap_or(json!(0)),
                    "ai_verdict": ai_verdict,
                    "ai_match_reason": ai_match_reason,
                },
                "tailored_resume": {
                    "image_delivery": j.pointer("/tailored_resume/image_delivery").cloned().unwrap_or(json!("NONE")),
                },
                "chat_messages": j.get("chat_messages").cloned().unwrap_or(json!([])),
                "yesterday_unread": crate::unread_followup::evaluate_yesterday_unread(j, &yu_locks, yu_now_ms),
                "company_history": comp_hist,
                "blacklisted": is_bl,
            })
        })
        .collect();

    let smart_tags_json: Vec<Value> = smart_tags
        .iter()
        .map(|t| json!({ "id": t.id, "label": t.label, "keywords": t.keywords }))
        .collect();

    let recent_events = state.recent_logs.lock().unwrap().clone();

    let active_pid = get_active_profile_id(&state.db);
    let today_by_plat = state.db.count_today_deliveries_by_platform(&active_pid);
    let plat_limits = state.db.get_platform_daily_limits();
    let mut platform_quotas = Map::new();
    for p in ["boss", "zhaopin", "job51", "nowcoder", "liepin", "official"] {
        let used = today_by_plat.get(p).copied().unwrap_or(0);
        let limit = plat_limits
            .get(p)
            .copied()
            .unwrap_or_else(|| Database::default_platform_daily_limit(p));
        let max_safe = Database::max_safe_platform_daily_limit(p);
        platform_quotas.insert(
            p.to_string(),
            json!({
                "used": used,
                "limit": limit,
                "maxSafe": max_safe,
            }),
        );
    }

    json!({
        "version": get_current_version(),
        "settings": Value::Object(masked_settings),
        "llmConfigured": is_llm_configured(&settings),
        "defaultFollowupPrompt": DEFAULT_FOLLOWUP_PROMPT,
        "tracks": tracks,
        "platform_quotas": platform_quotas,
        "browser_concurrency": state.slots.max_browser_concurrency(),
        "resumes": state.db.get_all_resumes(),
        "resume_image": state.db.get_resume_image_meta(),
        "active_profile_id": active_pid,
        "legacy_unknown_count": state.db.count_legacy_unknown_jobs(),
        "jobs": slim_jobs,
        "unread_followup_ledger": yu_ledger,
        "blacklist": state.db.list_blacklist(),
        "funnel": state.db.get_funnel_stats_from_jobs(&all_jobs, None),
        "patrol_runs": state.db.list_patrol_runs(25),
        "patrol_outcomes": state.db.latest_patrol_outcomes(),
        "scrape_telemetry": state.db.get_scrape_telemetry_from_jobs(&all_jobs),
        "logs": state.db.list_delivery_logs(400),
        "platform_defs": PLATFORM_DEFS.iter().map(|d| json!({ "platform": d.platform, "label": d.label, "short_label": d.short_label })).collect::<Vec<_>>(),
        "platforms_status": state.db.get_platform_sync_states(),
        "unnotified_events": state.db.list_sync_events_filtered(true, None, 50),
        "recentEvents": recent_events,
        "email_summary": crate::email_summary::status_payload(&state.db),
        "activeLock": state.slots.get_active_summary(),
        "patrolRunning": state.patrol_running.load(Ordering::Relaxed),
        "monitorPaused": crate::monitor::is_paused() || settings.get("monitor_paused").is_some_and(|v|v=="true"),
        "defaultWatchlist": parse_watchlist_keywords(&settings),
        "profile_presets": serialize_profile_presets(),
        "city_options": BOSS_CITY_OPTIONS.iter().map(|c| json!({ "code": c.code, "name": c.name })).collect::<Vec<_>>(),
        "llm_presets": llm_provider_presets(),
        "risk_modes": company_risk_modes(),
        "exp_modes": experience_mode_options(),
        "smart_tags": smart_tags_json,
        "ui_locale": ui_locale,
        "system_locale": system_locale,
        "resolved_locale": resolved_locale,
        "os_info": { "platform": std::env::consts::OS, "arch": std::env::consts::ARCH },
    })
}

pub async fn sync_boss_chats_once(
    state: &AppState,
    profile_id: &str,
    mode: &str,
) -> Result<Value, String> {
    let scoped = state.for_profile(profile_id)?;
    let state = scoped.as_ref();
    let mode = if mode == "full" { "full" } else { "incremental" };
    let settings = state.db.get_settings();
    let custom_bin = settings.get("ego_browser_path").map(|s| s.as_str()).unwrap_or("");
    // 全量模式尽量覆盖历史沟通会话；增量模式只触达最近活跃/未读，降低风控概率。
    let max_items = if mode == "full" { 300 } else { 30 };
    let label = if mode == "full" {
        "全量同步 Boss 沟通记录"
    } else {
        "增量同步 Boss 最近活跃/未读会话"
    };
    let sync_start = crate::db::now_iso();
    let timeout_secs = if mode == "full" { 150 } else { 75 };
    let run_res = run_ego_script_in_slot(
        &state.slots,
        profile_id,
        &format!("{label} ({profile_id})"),
        "INTERACTIVE",
        custom_bin,
        SYNC_BOSS_CHATS_JS,
        json!({
            "profileId": profile_id,
            "maxItems": max_items,
            "mode": mode,
            "handOffOnVerify": true
        }),
        timeout_secs,
        |line| state.log_event(line, "info"),
    )
    .await;
    let (combined, timed_out, aborted) = run_res?;
    if timed_out || aborted {return Err("同步超时或取消".into());}
    let parsed = parse_marked_json(&combined)?;
    if matches!(parsed["status"].as_str(),Some("VERIFICATION_REQUIRED"|"AUTH_EXPIRED")) {
        crate::auto_greet::trip_platform(state,"boss",parsed["status"].as_str().unwrap());
        let mut out = parsed;
        out["mode"] = json!(mode);
        return Ok(out);
    }
    if parsed["status"]!="OK" {return Err("会话同步未就绪".into());}
    let chats = parsed
        .get("chats")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let norm_items: Vec<Value> = chats
        .iter()
        .enumerate()
        .map(|(idx, ch)| {
            let mut item = crate::platform_sync::normalize_boss_chat_item(ch);
            if item.get("list_order").and_then(Value::as_i64).is_none() {
                item["list_order"] = json!(idx as i64);
            }
            item
        })
        .collect();
    let sync_mode = if mode == "full" {
        "full_history"
    } else {
        "incremental"
    };
    let rec = reconcile_platform_items_with_mode(&state.db, "boss", &norm_items, profile_id, sync_mode);
    if state.is_desktop_mode() && sync_mode != "full_history" {
        let new_events = rec
            .get("newEvents")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        crate::email_summary::trigger_after_sync(state.db.clone(), &new_events);
    }
    let new_ev_cnt = rec["newEvents"].as_array().map(|a| a.len()).unwrap_or(0);
    state.db.update_platform_sync_state_for(
        profile_id, "boss",
        &json!({
            "status": "OK",
            "breaker_date": "",
            "breaker_reason": "",
            "last_sync_at": sync_start,
            "last_ok_at": crate::db::now_iso(),
            "last_summary": {
                "fetched": chats.len(),
                "syncedCount": rec["syncedCount"],
                "updatedCount": rec["updatedCount"],
                "newEventsCount": new_ev_cnt
            }
        }),
    )?;
    Ok(json!({
        "ok": true,
        "status": "OK",
        "mode": mode,
        "fetchedCount": chats.len(),
        "syncedCount": rec["syncedCount"],
        "updatedCount": rec["updatedCount"],
        "matchedCompanies": rec["matchedCompanies"],
        "matchedJobIds": rec["matchedJobIds"],
        "updatedJobIds": rec["updatedJobIds"],
        "newEvents": rec["newEvents"],
        "newEventsCount": new_ev_cnt,
        "platforms_status": state.db.get_platform_sync_states(),
    }))
}

pub fn find_chrome_executable() -> Option<String> {
    let candidates: Vec<PathBuf> = if cfg!(target_os = "windows") {
        let pf = std::env::var("PROGRAMFILES").unwrap_or_else(|_| "C:\\Program Files".into());
        let pf86 = std::env::var("PROGRAMFILES(X86)").unwrap_or_else(|_| "C:\\Program Files (x86)".into());
        let local = dirs::data_local_dir().unwrap_or_else(|| PathBuf::from("C:\\Users\\Default\\AppData\\Local"));
        vec![
            PathBuf::from(&pf).join("Google\\Chrome\\Application\\chrome.exe"),
            PathBuf::from(&pf86).join("Google\\Chrome\\Application\\chrome.exe"),
            local.join("Google\\Chrome\\Application\\chrome.exe"),
        ]
    } else if cfg!(target_os = "macos") {
        vec![
            PathBuf::from("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
            PathBuf::from("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"),
            PathBuf::from("/Applications/Chromium.app/Contents/MacOS/Chromium"),
        ]
    } else {
        vec![
            PathBuf::from("/usr/bin/google-chrome"),
            PathBuf::from("/usr/bin/google-chrome-stable"),
            PathBuf::from("/usr/bin/chromium"),
            PathBuf::from("/usr/bin/chromium-browser"),
            PathBuf::from("/usr/bin/brave-browser"),
            PathBuf::from("/usr/bin/microsoft-edge"),
        ]
    };

    for c in candidates {
        if c.exists() {
            return Some(c.to_string_lossy().to_string());
        }
    }
    None
}

pub fn validate_safe_https_url(target_url: &str) -> Result<String, String> {
    let trimmed = target_url.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return Err("链接不能为空或过长".to_string());
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err("链接包含非法控制字符".to_string());
    }
    let parsed = url::Url::parse(trimmed).map_err(|_| "无效的 URL 格式".to_string())?;
    if parsed.scheme() != "https" || parsed.host_str().unwrap_or("").is_empty() {
        return Err("仅允许打开合法的 https:// 外部链接".to_string());
    }
    Ok(parsed.to_string())
}

pub fn open_external_https_url(target_url: &str) -> Result<Value, String> {
    let safe_url = validate_safe_https_url(target_url)?;
    #[cfg(target_os = "windows")]
    {
        Command::new("explorer.exe")
            .arg(&safe_url)
            .spawn()
            .map_err(|e| format!("打开系统浏览器失败: {e}"))?;
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(&safe_url)
            .spawn()
            .map_err(|e| format!("打开系统浏览器失败: {e}"))?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Command::new("xdg-open")
            .arg(&safe_url)
            .spawn()
            .map_err(|e| format!("打开系统浏览器失败: {e}"))?;
    }
    Ok(json!({ "ok": true, "url": safe_url }))
}

pub fn open_url_in_google_chrome(target_url: &str) -> Result<Value, String> {
    if let Some(chrome_bin) = find_chrome_executable() {
        Command::new(&chrome_bin)
            .arg(target_url)
            .spawn()
            .map_err(|e| format!("启动 Chrome 失败: {e}"))?;
        return Ok(json!({ "browser": "Google Chrome", "url": target_url }));
    }

    #[cfg(target_os = "windows")]
    {
        Command::new("cmd")
            .args(["/C", "start", "", target_url])
            .spawn()
            .map_err(|e| format!("打开系统浏览器失败: {e}"))?;
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(target_url)
            .spawn()
            .map_err(|e| format!("打开系统浏览器失败: {e}"))?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = Command::new("xdg-open").arg(target_url).spawn();
    }

    Ok(json!({ "browser": "系统默认浏览器", "url": target_url }))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PatrolAutoGreetGate {
    pub risk: bool,
    pub boss_ready: bool,
    pub failures: Vec<String>,
}

/// A top-level safety signal is global only when it cannot be traced to a specific site.
pub(crate) fn evaluate_patrol_auto_greet_gate(
    status: &str,
    platform_results: Option<&serde_json::Map<String, Value>>,
) -> PatrolAutoGreetGate {
    let mut risk = matches!(status, "VERIFICATION_REQUIRED" | "AUTH_EXPIRED");
    let mut boss_seen = false;
    let mut boss_ready = false;
    let mut failures = Vec::new();
    match platform_results {
        Some(results) => {
            for (plat, result) in results {
                let st = result.get("status").and_then(Value::as_str).unwrap_or("");
                if matches!(st, "VERIFICATION_REQUIRED" | "AUTH_EXPIRED") {
                    risk = false;
                }
                if plat == "boss" {
                    boss_seen = true;
                    boss_ready = st == "OK";
                    if !boss_ready {
                        failures.push(format!("boss:{st}"));
                    }
                } else if st != "OK" && st != "SKIPPED_BREAKER" {
                    failures.push(format!("{plat}:{st}"));
                }
            }
            if !boss_seen {
                boss_ready = true;
            }
        }
        None => {
            boss_ready = false;
        }
    }
    PatrolAutoGreetGate {
        risk,
        boss_ready,
        failures,
    }
}

pub(crate) fn parse_auto_greet_max(value: Option<&Value>) -> Option<usize> {
    let raw = match value {
        Some(Value::Number(n)) => n.as_i64().or_else(|| n.as_u64().and_then(|v| i64::try_from(v).ok())),
        Some(Value::String(s)) => s.trim().parse::<i64>().ok(),
        _ => None,
    }?;
    (raw > 0).then(|| raw.clamp(1, 50) as usize)
}

pub async fn run_daily_patrol(state: &Arc<AppState>, opts: &Value) -> Result<Value, String> {
    let auto_greet = opts.get("autoGreet").and_then(Value::as_bool) == Some(true);
    if auto_greet && !state.is_desktop_mode(){return Err("自动投递仅允许桌面端单次授权".into());}
    if auto_greet && opts.get("platforms").is_some_and(|v|!v.as_array().is_some_and(|a|!a.is_empty() && a.iter().all(|p|
        matches!(p.as_str(),Some("boss"|"job51"|"zhaopin"|"nowcoder"|"liepin"))))) {
        return Err("投递平台列表无效".into());
    }
    let auto_greet_image_first =
        opts.get("autoGreetImageFirst").and_then(Value::as_bool) == Some(true);
    if auto_greet_image_first && !auto_greet {
        return Err("先图片再文字仅依赖本轮明确手动首招呼授权".to_string());
    }
    let scoped = {
        let _guard = state.profile_lock.lock().unwrap();
        let profile = state.db.active_profile_id();
        if opts.get("profileId").is_some_and(|p| p.as_str() != Some(&profile)) {
            return Err("巡检账号与当前账号不一致".into());
        }
        let scoped = state.for_profile(&profile)?;
        if state.patrol_running.swap(true, Ordering::SeqCst) {
            return Err("已有巡检任务正在执行中，请稍候".to_string());
        }
        scoped
    };
    let state = &scoped;
    let auto_greet_max = parse_auto_greet_max(opts.get("autoGreetMax"));
    let mut run = if auto_greet {
        let begun = crate::auto_greet::begin_with_options(
            state.as_ref(),
            auto_greet_image_first,
            auto_greet_max,
        );
        match begun {
            Ok(run) => {
                if auto_greet_image_first {
                    run.log("本轮已授权先图片再文字（使用当前上传图片简历）");
                }
                Some(run)
            }
            Err(e) => {
                state.patrol_running.store(false, Ordering::SeqCst);
                return Err(e);
            }
        }
    } else {
        None
    };
    let res = run_daily_patrol_inner(state, opts, auto_greet).await;
    match res {
        Ok((mut payload, jobs, patrol_run_id)) => {
            let jobs_for_outcomes = jobs.clone();
            let mut auto_status: Option<Value> = None;
            if let Some(mut run) = run.take() {
                if let Some(id) = patrol_run_id {
                    run.set_patrol_run_id(id);
                }
                let status = payload.get("status").and_then(|v| v.as_str()).unwrap_or("OK");
                let gate = evaluate_patrol_auto_greet_gate(
                    status,
                    payload.get("platformResults").and_then(|v| v.as_object()),
                );
                if gate.risk {
                    run.risk();
                } else if let Some(results)=payload["platformResults"].as_object() {
                    for (platform,result) in results {
                        let code=result["status"].as_str().unwrap_or("FAILED");
                        run.record(platform,code,0,"");
                    }
                    let eligible=jobs.into_iter().filter(|j|j["platform"].as_str().is_some_and(|p|
                        results.get(p).is_some_and(|r|r["status"]=="OK"))).collect();
                    crate::auto_greet::finish(&mut run,state.as_ref(),eligible).await;
                } else {
                    run.set_zero_reason("巡检结果缺失，禁止发送");
                }
                drop(run);
                auto_status = Some(crate::auto_greet::status());
                payload["autoGreet"]=json!(auto_status);
            }
            if let Some(id) = patrol_run_id {
                // Ensure every new job from this patrol batch has an explicit outcome.
                let profile = get_active_profile_id(&state.db);
                let existing_ids: HashSet<i64> = state
                    .db
                    .list_patrol_outcomes(id, &profile)
                    .into_iter()
                    .filter_map(|o| o.get("job_id").and_then(Value::as_i64))
                    .collect();
                let mut fallback: Vec<Value> = Vec::new();
                for job in &jobs_for_outcomes {
                    let Some(jid) = job.get("id").and_then(Value::as_i64) else {
                        continue;
                    };
                    if existing_ids.contains(&jid) {
                        continue;
                    }
                    let filter_status = job
                        .get("filter_status")
                        .and_then(Value::as_str)
                        .unwrap_or("PASS");
                    let (code, reason) = if filter_status != "PASS" {
                        let fr = job.get("filter_reason").and_then(Value::as_str).unwrap_or("");
                        (
                            "FILTERED_OUT",
                            if fr.trim().is_empty() {
                                "岗位未通过筛选，未发起打招呼".to_string()
                            } else {
                                format!("岗位未通过筛选（{}），未发起打招呼", fr.trim())
                            },
                        )
                    } else if job.get("status").and_then(Value::as_str) == Some("PREPARED") {
                        (
                            "PREPARED_HANDOFF",
                            "已打开聊天页但未收到平台发送回执，为防重复未自动补发，请打开原页核实"
                                .to_string(),
                        )
                    } else if auto_status.is_none() {
                        (
                            "PATROL_ONLY",
                            "本轮仅巡检未开启自动首招呼，未发起打招呼".to_string(),
                        )
                    } else {
                        (
                            "NOT_SELECTED_CAP",
                            "本轮自动打招呼已达发送上限或未排入发送队列，未发起打招呼"
                                .to_string(),
                        )
                    };
                    fallback.push(json!({
                        "job_id": jid,
                        "outcome_code": code,
                        "reason_text": reason,
                        "evidence": {
                            "source": "patrol",
                            "filter_status": filter_status,
                            "job_status": job.get("status").cloned().unwrap_or(json!("NEW")),
                        }
                    }));
                }
                if !fallback.is_empty() {
                    let _ = state.db.insert_patrol_outcomes(id, &profile, &fallback);
                }
                let final_summary = payload
                    .get("runSummary")
                    .map(|rs| format_result_summary(rs, auto_status.as_ref()))
                    .unwrap_or_else(|| payload.get("summary").and_then(Value::as_str).unwrap_or("").to_string());
                payload["summary"] = json!(final_summary);
                let _ = state.db.update_patrol_run_summary(id, &final_summary);
            }
            state.patrol_running.store(false, Ordering::SeqCst);
            Ok(payload)
        }
        Err(e) => {
            if let Some(run) = run.take() {
                run.log(&e);
            }
            state.patrol_running.store(false, Ordering::SeqCst);
            Err(e)
        }
    }
}

async fn run_daily_patrol_inner(
    state: &Arc<AppState>,
    opts: &Value,
    collect_new: bool,
) -> Result<(Value, Vec<Value>, Option<i64>), String> {
    let settings = state.db.get_settings();
    let tracks = state.db.get_tracks();
    let profile_id = opts
        .get("profileId")
        .and_then(|v| v.as_str())
        .map(String::from)
        .unwrap_or_else(|| get_active_profile_id(&state.db));

    let configured = settings.get("auto_greet_platforms")
        .and_then(|s| serde_json::from_str::<Vec<String>>(s).ok())
        .unwrap_or_default();
    let mut target_platforms = match opts.get("platforms").and_then(Value::as_array) {
        Some(arr) => arr.iter().filter_map(Value::as_str).map(normalize_platform)
            .filter(|p| matches!(p.as_str(), "boss" | "zhaopin" | "job51" | "nowcoder" | "liepin"))
            .collect::<Vec<_>>(),
        None if collect_new => configured.clone(),
        _ => Vec::new(),
    };
    let mut seen = HashSet::new();
    target_platforms.retain(|p| seen.insert(p.clone()));
    if target_platforms.is_empty() {
        if collect_new {
            return Err("请先启用自动投递平台".into());
        }
        target_platforms.push("boss".to_string());
    }

    let boss_breaker = tracks
        .iter()
        .find(|t| t.get("profile_id").and_then(|v| v.as_str()) == Some(&profile_id))
        .and_then(|t| t.get("breaker_active"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let plat_states = state.db.get_platform_sync_states();
    let mut runnable_platforms = Vec::new();
    let mut platform_results = json!({});
    for p in &target_platforms {
        let channel = plat_states.iter().find(|s| s["platform"] == p.as_str());
        let disabled = (collect_new && !configured.contains(p))
            || channel.is_none_or(|s| s["enabled"] != true);
        let broken = (p == "boss" && boss_breaker)
            || channel.is_some_and(|s| s["breaker_active"] == true);
        if disabled || broken {
            let status = if disabled { "DISABLED" } else { "SKIPPED_BREAKER" };
            platform_results[p] = json!({"status":status,"jobIds":[]});
            state.log_event(&format!("{p} 已停用或熔断，本轮跳过"), "warn");
        } else {
            runnable_platforms.push(p.clone());
        }
    }
    if runnable_platforms.is_empty() {
        if collect_new {
            return Ok((json!({"status":"SKIPPED","platformResults":platform_results,
                "scanned":0,"savedCount":0,"kept":0,"filtered":0,
                "summary":"所选自动投递渠道均已停用或熔断"}), Vec::new(), None));
        }
        return Err(format!("所选巡检渠道均已触发当日防封熔断（{profile_id}），请先解除熔断或切换渠道"));
    }

    let keywords: Vec<String> = if let Some(arr) = opts.get("keywords").and_then(|v| v.as_array()) {
        arr.iter()
            .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
            .filter(|s| !s.is_empty())
            .collect()
    } else {
        parse_watchlist_keywords(&settings)
    };
    if keywords.is_empty() {
        return Err("请先设置巡检关键词或先完成初始配置向导".to_string());
    }

    let city = opts
        .get("city")
        .and_then(|v| v.as_str())
        .map(String::from)
        .or_else(|| settings.get("search_city").cloned())
        .unwrap_or_else(|| "100010000".to_string());
    let city_obj = find_boss_city_by_code(&city);
    let target_city_name = city_obj
        .map(|c| c.name.to_string())
        .or_else(|| settings.get("search_city_name").cloned())
        .unwrap_or_default();

    let max_per_kw = opts
        .get("maxPerKeyword")
        .and_then(|v| v.as_i64())
        .unwrap_or(8)
        .clamp(1, 25);
    let min_hr_active = opts
        .get("minHrActive")
        .and_then(|v| v.as_str())
        .or_else(|| settings.get("min_hr_active").map(|s| s.as_str()))
        .unwrap_or("week");

    let custom_bin = settings.get("ego_browser_path").map(|s| s.as_str()).unwrap_or("");
    let (job_type, experience, salary) = resolve_boss_filter_params(&settings);
    let preset = settings.get("job_profile_preset").map(|s| s.as_str()).unwrap_or("general");
    let exclude_non_qa = preset == "qa_ai" && settings.get("filter_exclude_non_qa").map(|s| s.as_str()) != Some("false");
    let custom_exclude = parse_keyword_list(
        settings
            .get("custom_exclude_keywords")
            .or_else(|| settings.get("exclude_keywords"))
            .map(|s| s.as_str())
            .unwrap_or(""),
    );
    let filter_min_k = settings
        .get("filter_min_salary_k")
        .or_else(|| settings.get("expected_salary_min_k"))
        .and_then(|s| s.parse::<f64>().ok())
        .unwrap_or(0.0);
    let exclude_intern = settings.get("filter_exclude_intern").map(|s| s.as_str()) != Some("false");

    let known_ids = state.db.list_known_external_ids();
    let started_at = now_iso();
    let mut total_scanned = 0usize;
    let mut total_new = 0usize;
    let mut total_updated = 0usize;
    let mut total_returned = 0usize;
    let mut total_kept = 0usize;
    let mut total_filtered = 0usize;
    let mut total_scanned_cards: Option<u64> = None;
    let mut total_skipped_existing: Option<u64> = None;
    let mut total_skipped_prefilter: Option<u64> = None;
    let mut total_early_stopped: Option<u64> = None;
    let mut early_stops: Vec<Value> = Vec::new();
    let mut early_stop_known = false;
    let mut details: Vec<Value> = Vec::new();
    let mut verification_hit: Option<Value> = None;
    let mut new_delivery_jobs: Vec<Value> = Vec::new();

    if let Some(first_kw) = keywords.first() {
        state.emit_event(
            "patrol-progress",
            json!({ "step": 1, "total": keywords.len(), "keyword": first_kw, "profileId": profile_id, "savedCount": 0 }),
        );
    }

    let kw_count = (keywords.len() as u64).max(1);
    let timeout_secs = (((max_per_kw as u64) + 5) * 22 * kw_count) + 120;
    let job51_min = settings.get("delay_min_ms").and_then(|s| s.parse::<u64>().ok()).unwrap_or(4500).clamp(3000, 20000);
    let job51_max = settings.get("delay_max_ms").and_then(|s| s.parse::<u64>().ok()).unwrap_or(8500).clamp(4000, 30000).max(job51_min);
    let total_kw_len = keywords.len();
    let default_kw = keywords.first().cloned().unwrap_or_default();

    let (log_tx, mut log_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    let work_fut = async {
        let futs = runnable_platforms.iter().map(|plat| {
            let plat = plat.clone();
            let tx = log_tx.clone();
            let prof = profile_id.clone();
            let known_ids = known_ids.clone();
            let custom_exclude = custom_exclude.clone();
            let target_city_name = target_city_name.clone();
            let keywords = keywords.clone();
            let city = city.clone();
            let job_type = job_type.clone();
            let experience = experience.clone();
            let salary = salary.clone();
            let state_ev = state.clone();

            async move {
                let (script, scope, label, searches): (&'static str, String, String, Vec<Value>) = if plat == "zhaopin" {
                    let s: Vec<Value> = keywords
                        .iter()
                        .map(|kw| json!({ "keyword": kw, "searchUrl": build_zhaopin_search_url(kw, &target_city_name) }))
                        .collect();
                    (
                        SCRAPE_ZHAOPIN_JS,
                        format!("zhaopin:{prof}"),
                        format!("智联多词巡检（{} 词 · {prof}）", keywords.len()),
                        s,
                    )
                } else if plat == "job51" {
                    let s: Vec<Value> = keywords
                        .iter()
                        .map(|kw| json!({ "keyword": kw, "searchUrl": build_job51_search_url(kw, &target_city_name) }))
                        .collect();
                    (
                        SCRAPE_JOB51_JS,
                        format!("job51:{prof}"),
                        format!("51job 多词巡检（{} 词 · {prof}）", keywords.len()),
                        s,
                    )
                } else if plat == "nowcoder" {
                    let s: Vec<Value> = keywords
                        .iter()
                        .map(|kw| json!({ "keyword": kw, "searchUrl": build_nowcoder_search_url(kw, &target_city_name) }))
                        .collect();
                    (
                        SCRAPE_NOWCODER_JS,
                        format!("nowcoder:{prof}"),
                        format!("牛客多词巡检（{} 词 · {prof}）", keywords.len()),
                        s,
                    )
                } else if plat == "liepin" {
                    let s: Vec<Value> = keywords
                        .iter()
                        .map(|kw| json!({ "keyword": kw, "searchUrl": build_liepin_search_url(kw, &target_city_name) }))
                        .collect();
                    (
                        SCRAPE_LIEPIN_JS,
                        format!("liepin:{prof}"),
                        format!("猎聘多词巡检（{} 词 · {prof}）", keywords.len()),
                        s,
                    )
                } else {
                    let s: Vec<Value> = keywords
                        .iter()
                        .map(|kw| json!({ "keyword": kw, "searchUrl": build_boss_search_url(kw, &city, &job_type, &experience, &salary) }))
                        .collect();
                    (
                        SCRAPE_BOSS_JS,
                        prof.clone(),
                        format!("Boss 多词巡检（{} 词 · {prof}）", keywords.len()),
                        s,
                    )
                };

                let (min_delay, max_delay) = if plat == "job51" { (job51_min, job51_max) } else { (4500, 8500) };
                let timeout_secs = timeout_secs + (max_delay.saturating_sub(8500) + 999) / 1000 * (max_per_kw as u64 + 1) * kw_count;
                let args = json!({
                    "profileId": prof,
                    "searches": searches,
                    "searchUrl": searches.first().and_then(|s| s.get("searchUrl")).cloned().unwrap_or(json!("")),
                    "existingIds": known_ids,
                    "skipExisting": true,
                    "filterMinSalaryK": filter_min_k,
                    "excludeIntern": exclude_intern,
                    "excludeNonQa": exclude_non_qa,
                    "jobProfilePreset": preset,
                    "customExcludeKeywords": custom_exclude,
                    "targetCityName": target_city_name.trim_end_matches('市'),
                    "safeMax": max_per_kw,
                    "safeMinDelay": min_delay,
                    "safeMaxDelay": max_delay,
                    "maxClickBudget": (max_per_kw + 5).min(45),
                    "earlyStopKnownStreak": if collect_new { 60 } else { 15 },
                    "minHrActive": min_hr_active,
                });

                let run_res = run_ego_script_in_slot(
                    &state_ev.slots,
                    &scope,
                    &label,
                    "PATROL",
                    custom_bin,
                    script,
                    args,
                    timeout_secs,
                    |line| {
                        let trimmed = line.trim_start();
                        if let Some(prog) = parse_patrol_progress_line(trimmed) {
                            state_ev.emit_event(
                                "patrol-progress",
                                json!({
                                    "step": prog.get("step").cloned().unwrap_or(json!(1)),
                                    "total": prog.get("total").cloned().unwrap_or(json!(total_kw_len)),
                                    "keyword": prog.get("keyword").cloned().unwrap_or(json!("")),
                                    "platform": plat,
                                    "profileId": prof,
                                    "savedCount": prog.get("savedCount").cloned().unwrap_or(json!(0)),
                                }),
                            );
                        } else if !trimmed.starts_with("ITEM_JSON:") {
                            let _ = tx.send(line.to_string());
                        }
                    },
                )
                .await;
                (plat, run_res)
            }
        });
        let res = futures_util::future::join_all(futs).await;
        drop(log_tx);
        res
    };
    let drain_fut = async {
        while let Some(line) = log_rx.recv().await {
            state.log_event(&line, "info");
        }
    };
    let (outcomes, ()) = futures_util::join!(work_fut, drain_fut);

    let mut kw_kept_map: HashMap<String, usize> = HashMap::new();
    let mut kw_early_map: HashMap<String, Value> = HashMap::new();
    let mut seen_external: HashSet<String> = HashSet::new();

    for (plat, run_res) in outcomes {
        let mut job_ids = Vec::new();
        let mut save_failed = 0;
        let mut duplicates = 0;
        match run_res {
            Ok((combined, timed_out, aborted)) => {
                let parsed_opt = parse_marked_json(&combined).ok();
                let st = parsed_opt
                    .as_ref()
                    .and_then(|p| p.get("status"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("OK")
                    .to_string();
                let mut jobs: Vec<Value> = parsed_opt
                    .as_ref()
                    .and_then(|p| p.get("jobs"))
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                if jobs.is_empty() {
                    jobs = extract_streamed_items(&combined);
                }
                if let Some(stats) = parsed_opt.as_ref().and_then(|p| p.get("stats")) {
                    add_u64(&mut total_scanned_cards, stats.get("scannedCards").and_then(Value::as_u64));
                    add_u64(&mut total_skipped_existing, stats.get("skippedExisting").and_then(Value::as_u64));
                    add_u64(&mut total_skipped_prefilter, stats.get("skippedPreFilter").and_then(Value::as_u64));
                    add_u64(&mut total_early_stopped, stats.get("earlyStoppedKeywords").and_then(Value::as_u64));
                }
                if let Some(rows) = parsed_opt
                    .as_ref()
                    .and_then(|p| p.get("keywordStats"))
                    .and_then(Value::as_array)
                {
                    early_stop_known = true;
                    for row in rows {
                        if row.get("earlyStopped").and_then(Value::as_bool) != Some(true) {
                            continue;
                        }
                        early_stops.push(json!({
                            "platform": plat,
                            "keyword": row.get("keyword").cloned().unwrap_or(Value::Null),
                            "scanned": row.get("scanned").cloned().unwrap_or(Value::Null),
                            "knownStreak": row.get("earlyStopKnownStreak").cloned().unwrap_or(Value::Null),
                            "threshold": row.get("earlyStopThreshold").cloned().unwrap_or(json!(15)),
                            "stopReason": row.get("stopReason").cloned().unwrap_or(Value::Null),
                        }));
                        if let Some(kw) = row.get("keyword").and_then(Value::as_str) {
                            kw_early_map.insert(
                                kw.to_string(),
                                json!({
                                    "early_stopped": true,
                                    "early_stop_scanned": row.get("scanned").cloned().unwrap_or(Value::Null),
                                    "early_stop_known_streak": row.get("earlyStopKnownStreak").cloned().unwrap_or(Value::Null),
                                    "early_stop_threshold": row.get("earlyStopThreshold").cloned().unwrap_or(json!(15)),
                                }),
                            );
                        }
                    }
                }
                if timed_out && !aborted {
                    state.log_event(&format!("⏰ 【{plat}】巡检达到超时上限，已保存当前已采集到的岗位"), "warn");
                }

                let collected = jobs.len();
                total_returned += collected;
                for mut item in jobs {
                    let ext = item
                        .get("external_id")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    if !ext.is_empty() && !seen_external.insert(ext) {
                        duplicates += 1;
                        continue;
                    }
                    let kw = item
                        .get("matched_query")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.trim().is_empty())
                        .map(String::from)
                        .unwrap_or_else(|| default_kw.clone());
                    item["matched_query"] = json!(kw.clone());
                    item["source_profile_id"] = json!(profile_id);
                    if item.get("platform").and_then(|v| v.as_str()).unwrap_or("").is_empty() {
                        item["platform"] = json!(plat);
                    }
                    match score_and_store_job_ex(state, &item, false, false).await {
                        Ok((saved, is_new)) => {
                            if let Some(id) = saved["id"].as_i64() {
                                job_ids.push(id);
                                if is_new {
                                    if let Some(row) = state.db.get_job_by_id(id) {
                                        if row.get("platform").and_then(|v| v.as_str()) == Some(plat.as_str())
                                            && !new_delivery_jobs.iter().any(|j| j["id"].as_i64() == Some(id))
                                        {
                                            new_delivery_jobs.push(row);
                                        }
                                    }
                                }
                            }
                            total_scanned += 1;
                            if is_new {
                                total_new += 1;
                            } else {
                                total_updated += 1;
                            }
                            if saved.get("filter_status").and_then(|v| v.as_str()) == Some("PASS") {
                                total_kept += 1;
                                *kw_kept_map.entry(kw).or_insert(0) += 1;
                            } else {
                                total_filtered += 1;
                            }
                        }
                        Err(_) => {
                            save_failed += 1;
                        }
                    }
                }

                let outcome = if st != "OK" { st.as_str() }
                    else if aborted { "CANCELLED" }
                    else if timed_out { "TIMEOUT" }
                    else if parsed_opt.as_ref().and_then(|p| p["status"].as_str()).is_none() { "INVALID_RESULT" }
                    else if save_failed > 0 { "SAVE_FAILED" }
                    else { "OK" };
                platform_results[&plat] = patrol_result::report(
                    outcome, parsed_opt.as_ref().unwrap_or(&Value::Null),
                    job_ids, collected, duplicates, save_failed,
                );
                if st == "VERIFICATION_REQUIRED" || st == "AUTH_EXPIRED" {
                    if let Some(parsed) = parsed_opt {
                        crate::auto_greet::trip_platform(state,&plat,&st);
                        if verification_hit.is_none() {
                            verification_hit = Some(parsed.clone());
                        }
                        state.emit_event("verification", parsed);
                    }
                }
            }
            Err(err_msg) => {
                platform_results[&plat] = json!({"status":"FAILED","jobIds":[]});
                state.log_event(&format!("【{plat}】巡检采集失败: {err_msg}"), "warn");
            }
        }
    }

    for kw in &keywords {
        let mut detail = json!({
            "keyword": kw,
            "kept": kw_kept_map.get(kw).copied().unwrap_or(0),
        });
        if let (Some(obj), Some(meta)) = (detail.as_object_mut(), kw_early_map.get(kw).and_then(Value::as_object)) {
            for (key, value) in meta {
                obj.insert(key.clone(), value.clone());
            }
        }
        details.push(detail);
    }

    let status_str = if verification_hit.is_some() { "VERIFICATION_REQUIRED" } else { "OK" };
    let summary_text = format!("巡检 {} 词 · 扫描 {} · 精选 {} · 过滤 {}", keywords.len(), total_scanned, total_kept, total_filtered);
    let patrol_quota = max_per_kw * (keywords.len() as i64);
    let patrol_run_summary = json!({
        "mode": "PATROL",
        "limit": patrol_quota,
        "maxPerKeyword": max_per_kw,
        "keywordCount": keywords.len(),
        "returned": total_returned,
        "filtered": total_filtered,
        "kept": total_kept,
        "inserted": total_new,
        "updated": total_updated,
        "scrape": {
            "scannedCards": total_scanned_cards,
            "skippedExisting": total_skipped_existing,
            "skippedPreFilter": total_skipped_prefilter,
            "earlyStoppedKeywords": total_early_stopped,
        },
        "earlyStops": if early_stop_known { Value::Array(early_stops) } else { Value::Null },
        "earlyStopKnown": early_stop_known,
        "status": status_str,
    });
    let patrol_run_id = state
        .db
        .insert_patrol_run(&json!({
            "run_date": today_date_str(),
            "mode": "PATROL",
            "profiles": [profile_id],
            "keywords": keywords,
            "planned_quota": max_per_kw * (keywords.len() as i64),
            "scanned_count": total_scanned,
            "new_count": total_new,
            "kept_count": total_kept,
            "filtered_count": total_filtered,
            "status": status_str,
            "summary": summary_text,
            "details": details,
            "started_at": started_at,
            "finished_at": now_iso(),
        }))
        .ok();
    state.emit_event("patrol-progress", json!({ "done": true }));

    if let Some(vh) = verification_hit {
        return Ok((json!({
            "status": "VERIFICATION_REQUIRED",
            "taskSpaceId": vh.get("taskSpaceId").cloned().unwrap_or(Value::Null),
            "url": vh.get("url").cloned().unwrap_or(json!("")),
            "platformResults": platform_results, "scanned": total_scanned,
            "savedCount": total_scanned,
            "kept": total_kept,
            "summary": summary_text,
            "runSummary": patrol_run_summary,
        }), new_delivery_jobs, patrol_run_id));
    }

    Ok((json!({
        "status": "OK",
        "platformResults": platform_results, "scanned": total_scanned,
        "savedCount": total_scanned,
        "kept": total_kept,
        "filtered": total_filtered,
        "summary": summary_text,
        "runSummary": patrol_run_summary,
    }), new_delivery_jobs, patrol_run_id))
}

fn normalize_boss_chat_text(raw: &str) -> String {
    raw.replace("\r\n", "\n")
        .replace('\r', "\n")
        .split('\n')
        .map(str::trim)
        .filter(|line| {
            !line.is_empty()
                && !matches!(
                    *line,
                    "已读" | "送达" | "已送达" | "未读" | "等待对方确认" | "发送失败"
                )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn canonical_boss_chat_message(msg: &Value) -> Option<Value> {
    let obj = msg.as_object()?;
    let id = ["id", "messageId", "mid"]
        .iter()
        .find_map(|k| obj.get(*k).and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let sender = match obj
        .get("sender")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_ascii_uppercase()
        .as_str()
    {
        "ME" => "ME",
        "HR" => "HR",
        "SYSTEM" => "SYSTEM",
        _ => return None,
    };
    let file = obj.get("file").and_then(Value::as_str).unwrap_or("").trim();
    let text = normalize_boss_chat_text(obj.get("text").and_then(Value::as_str).unwrap_or(""));
    if text.is_empty() {
        return None;
    }
    let raw_kind = obj.get("kind").and_then(Value::as_str).unwrap_or("").trim();
    let image = raw_kind == "image"
        || obj
            .get("imageUrl")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty());
    let kind = if !raw_kind.is_empty() {
        raw_kind.to_string()
    } else if sender != "ME"
        && Regex::new(r"想要.*简历|请求.*简历|索要.*简历|请发.*简历|发.*简历.*[吗么？?]")
            .ok()
            .is_some_and(|re| re.is_match(&text))
    {
        "resume_request".to_string()
    } else if !file.is_empty()
        || Regex::new(r"(?i)附件简历|\.pdf\b")
            .ok()
            .is_some_and(|re| re.is_match(&text))
    {
        "resume".to_string()
    } else if image {
        "image".to_string()
    } else {
        "text".to_string()
    };
    Some(json!({
        "id": id,
        "sender": sender,
        "kind": kind,
        "text": text,
        "file": file,
    }))
}

fn focus_ego_main_window() {
    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        use std::os::windows::process::CommandExt;
        let ps = r#"Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class W32EgoF { [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h); [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int n); [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h); [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, IntPtr pid); [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool f); [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr h, bool altTab); [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId(); }' -ErrorAction SilentlyContinue; $ps = Get-Process ego -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -ne '' }; $p = $ps | Where-Object { $_.MainWindowTitle -like '*BOSS*' -or $_.MainWindowTitle -like '*直聘*' -or $_.MainWindowTitle -like '*测试工程师*' } | Select-Object -First 1; if (-not $p) { $p = $ps | Select-Object -First 1 }; if ($p) { $h = $p.MainWindowHandle; $fg = [W32EgoF]::GetForegroundWindow(); $ft = [W32EgoF]::GetWindowThreadProcessId($fg, [IntPtr]::Zero); $ct = [W32EgoF]::GetCurrentThreadId(); [W32EgoF]::AttachThreadInput($ct, $ft, $true) | Out-Null; [W32EgoF]::ShowWindowAsync($h, 9) | Out-Null; [W32EgoF]::BringWindowToTop($h) | Out-Null; [W32EgoF]::SetForegroundWindow($h) | Out-Null; [W32EgoF]::SwitchToThisWindow($h, $true); [W32EgoF]::AttachThreadInput($ct, $ft, $false) | Out-Null }"#;
        let _ = std::process::Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", ps])
            .creation_flags(CREATE_NO_WINDOW)
            .output();
    }
}

fn canonical_boss_chat_snapshot(value: Option<&Value>) -> Result<Vec<Value>, &'static str> {
    let rows = value.and_then(Value::as_array).ok_or("INCOMPLETE")?;
    if rows.is_empty() {
        return Err("INCOMPLETE");
    }
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let canonical = canonical_boss_chat_message(row).ok_or("INCOMPLETE")?;
        let id = canonical["id"].as_str().unwrap_or("");
        if !seen.insert(id.to_string()) {
            return Err("INCOMPLETE");
        }
        out.push(canonical);
    }
    Ok(out)
}

fn monitor_status(db: &Database) -> Value {
    let settings = db.get_settings();
    let get = |k: &str| settings.get(k).map(String::as_str).unwrap_or("");
    let paused = get("monitor_paused") == "true";
    let enabled = get("reply_sync_enabled") == "true";
    let hours = get("reply_sync_active_hours");
    let now_local = chrono::Local::now();
    let in_active_hours = crate::is_within_reply_active_hours(hours, now_local.time());
    let selected: Vec<String> =
        serde_json::from_str::<Vec<String>>(get("reply_sync_platforms")).unwrap_or_default();
    let states = db.get_platform_sync_states();
    let eligible = crate::reply_sync_targets(db);
    let tracks = db.get_tracks();
    let mut skipped_platforms: Vec<Value> = Vec::new();
    for p in &selected {
        let row = states.iter().find(|s| s["platform"] == p.as_str());
        let boss_track_breaker = *p == "boss"
            && tracks
                .iter()
                .any(|t| t["breaker_active"] == true);
        let reason = if row.is_none() {
            Some("平台状态未初始化".to_string())
        } else if row.is_some_and(|s| s["enabled"] == false) {
            Some("平台已停用".to_string())
        } else if row.is_some_and(|s| s["breaker_active"] == true) {
            let detail = row
                .and_then(|s| s.get("breaker_reason"))
                .and_then(Value::as_str)
                .unwrap_or("今日已触发安全验证");
            Some(format!("平台今日防封熔断：{detail}"))
        } else if boss_track_breaker {
            let detail = tracks
                .iter()
                .find(|t| t["breaker_active"] == true)
                .and_then(|t| t.get("breaker_reason"))
                .and_then(Value::as_str)
                .unwrap_or("今日已触发安全验证");
            Some(format!("主账号今日防封熔断：{detail}"))
        } else {
            None
        };
        if let Some(reason) = reason {
            skipped_platforms.push(json!({ "platform": p, "reason": reason }));
        }
    }
    let inactive_reason = if paused {
        "监控已手动暂停，请恢复后继续自动刷新".to_string()
    } else if !enabled {
        "自动刷新开关未开启，开启后才会定时同步".to_string()
    } else if !in_active_hours {
        let start = hours
            .split_once('-')
            .map(|(a, _)| a.trim())
            .and_then(crate::parse_hhmm);
        let when = match start {
            Some(start_t) => {
                let now_t = chrono::NaiveTime::from_hms_opt(
                    now_local.hour(),
                    now_local.minute(),
                    now_local.second(),
                )
                .unwrap_or_else(|| chrono::NaiveTime::from_hms_opt(0, 0, 0).unwrap());
                if now_t < start_t {
                    format!("今日 {}", start_t.format("%H:%M"))
                } else {
                    format!("明日 {}", start_t.format("%H:%M"))
                }
            }
            None => "次日活跃时段开始时".to_string(),
        };
        format!("当前不在活跃时段（{hours}），下次恢复时间：{when}")
    } else if eligible.is_empty() {
        if selected.is_empty() {
            "尚未勾选自动刷新平台，请先选择平台".to_string()
        } else {
            "全部勾选平台均已熔断或停用，请先处理平台验证或启用平台".to_string()
        }
    } else {
        String::new()
    };
    json!({
        "ok": true,
        "paused": paused,
        "enabled": enabled,
        "reply_sync_enabled": enabled,
        "reply_sync_interval_min": crate::reply_sync_interval_minutes(get("reply_sync_interval_min")),
        "reply_sync_active_hours": hours,
        "in_active_hours": in_active_hours,
        "inactive_reason": inactive_reason,
        "reply_sync_platforms": selected,
        "eligible_platforms": eligible,
        "skipped_platforms": skipped_platforms,
        "last_reply_sync_at": get("last_reply_sync_at"),
        "last_reply_sync_summary": get("last_reply_sync_summary"),
        "catch_up_due": crate::reply_sync_overdue(&settings, chrono::Utc::now()),
        "platforms": states,
    })
}

pub(crate) fn native_delivery_args(
    job: &Value, body: &Value, profile_id: &str, auto_send: bool, desktop: bool,
) -> Value {
    // Only a requested template may fall back to the saved draft. A cleared
    // single-job input means apply without a greeting.
    let nonempty = |v: &Value| v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
    let greeting = nonempty(&body["greetingText"])
        .or_else(|| nonempty(&body["batchTarget"]["greetingText"]))
        .or_else(|| nonempty(&body["templateStyle"])
            .map(|style| pick_greeting_by_template_style(job, &style).trim().to_owned()))
        .unwrap_or_default();
    let strict_batch = body.get("batchTarget").is_some();
    // Zhaopin binds the current account itself. The other three scripts only
    // enter nativeDelivery on their strict path and read batchTarget.greetingText.
    let bind_desktop = desktop && !strict_batch && job["platform"] != "zhaopin"
        && auto_send && !greeting.is_empty() && body["chatGuard"].is_null();
    let target = json!({"company_name":job["company_name"],"job_title":job["job_title"]});
    let mut batch_target = if bind_desktop { target.clone() } else { body["batchTarget"].clone() };
    if batch_target.is_object() {
        batch_target["greetingText"] = json!(greeting);
    }
    json!({
        "profileId":profile_id, "targetUrl":job["job_url"], "autoSend":auto_send,
        "strictBatch":strict_batch || bind_desktop, "bindDesktop":bind_desktop,
        "chatGuard":body["chatGuard"], "batchTarget":batch_target,
        "greetingText":greeting, "job":target,
    })
}

pub(crate) fn record_native_delivery(
    db: &Database, job: &Value, args: &Value, action_code: &str, receipt: &Value,
) -> Result<(), String> {
    let id = job["id"].as_i64().ok_or("岗位编号缺失")?;
    let platform = job["platform"].as_str().unwrap_or_default();
    let previous = job["status"].as_str().unwrap_or("NEW");
    let status = receipt["status"].as_str().unwrap_or("PREPARED_HANDOFF");
    let existing = platform == "zhaopin" && status == "ALREADY_CONTACTED";
    let applied = receipt["applied"] == true || existing
        || (args["strictBatch"] == false && status == "SENT" && platform != "zhaopin");
    let greeted = receipt["textSent"] == true;
    let unknown = !applied && status == "UNKNOWN";
    let mut patch = Map::new();
    patch.insert("assigned_profile_id".into(), args["profileId"].clone());
    if applied {
        if !matches!(previous, "REPLIED" | "INTERVIEW" | "REJECTED") {
            patch.insert("status".into(), json!("DELIVERED"));
            patch.insert("platform_stage".into(), json!("已投递"));
        }
    } else if args["strictBatch"] == true && greeted {
        patch.insert("status".into(), json!("PREPARED"));
        patch.insert("platform_stage".into(), json!("已首招呼，未投简历"));
    } else if !matches!(previous, "DELIVERED" | "REPLIED" | "INTERVIEW") {
        patch.insert("status".into(), json!("PREPARED"));
    }
    let (action, log_status) = if unknown {
        (action_code, "UNKNOWN")
    } else if existing {
        ("ALREADY_CONTACTED", "ALREADY_CONTACTED")
    } else if applied {
        (action_code, "DELIVERED")
    } else if greeted {
        ("FIRST_GREETING", "PREPARED")
    } else {
        ("PREFILL_HANDOFF", "PREPARED")
    };
    db.update_job_fields(id, &patch)?;
    db.insert_delivery_log(&json!({
        "job_id":id, "company_name":job["company_name"], "job_title":job["job_title"],
        "track_key":"A", "profile_id":args["profileId"], "platform":platform,
        "action":action, "status":log_status,
        "greeting_text":if greeted { args["greetingText"].as_str() } else { None },
        "text_sent":greeted,
        "image_sent":receipt["imageSent"] == true,
        "image_status":if receipt["imageSent"] == true { "SENT" } else { "NONE" },
        "detail":if unknown { "投递结果未确认，请人工核实，禁止重复投递。" }
                 else { receipt["message"].as_str().unwrap_or(status) },
    }))?;
    Ok(())
}

pub async fn dispatch(
    state: Arc<AppState>, method: &str, raw_path: &str, body_str: &str,
) -> ApiResponse {
    if serde_json::from_str::<Value>(body_str)
        .ok()
        .is_some_and(|b| b["autoGreet"] == true || b["autoGreetImageFirst"] == true)
    {
        return ApiResponse::err(403, "自动首招呼只能从桌面端本轮授权入口启动");
    }
    dispatch_desktop(state, method, raw_path, body_str).await
}

pub(crate) async fn dispatch_desktop(
    state: Arc<AppState>,
    method: &str,
    raw_path: &str,
    body_str: &str,
) -> ApiResponse {
    let m = method.to_uppercase();
    let (pathname, query_str) = match raw_path.split_once('?') {
        Some((p, q)) => (p.to_string(), q.to_string()),
        None => (raw_path.to_string(), String::new()),
    };

    let query_params: HashMap<String, String> = url::form_urlencoded::parse(query_str.as_bytes())
        .into_owned()
        .collect();

    let body: Value = if body_str.trim().is_empty() {
        json!({})
    } else {
        serde_json::from_str(body_str).unwrap_or_else(|_| json!({}))
    };

    // Bind account work before the first await. Handlers that can switch
    // accounts serialize the change with patrol startup under profile_lock.
    let binding = m == "POST" && (matches!(pathname.as_str(),
        "/api/profile/switch" | "/api/profile/apply-preset" | "/api/settings")
        || pathname.starts_with("/api/tracks/") && pathname != "/api/tracks/sync-phones"
            && !pathname.ends_with("/clear-breaker"));
    let state = if binding {
        state
    } else {
        let sync = pathname.starts_with("/api/resumes/") && pathname.ends_with("/sync")
            || matches!(pathname.as_str(), "/api/deliveries/sync-boss" | "/api/deliveries/sync-platforms" | "/api/platforms/probe");
        let target_profile_id = match body.get("profileId").filter(|_| sync) {
            Some(value) => value.as_str().unwrap_or_default().to_owned(),
            None => state.db.active_profile_id(),
        };
        match state.for_profile(&target_profile_id) {
            Ok(scoped) => scoped,
            Err(e) => return ApiResponse::err(400, e),
        }
    };
    if pathname.starts_with("/api/jobs/") {
        if let Some(id) = pathname.split('/').nth(3).and_then(|v| v.parse::<i64>().ok()) {
            if !state.db.owns_job(id) {
                return ApiResponse::err(404, "岗位不存在");
            }
        }
        let owner = state.db.active_profile_id();
        let wrong_owner = |item: &Value| {
            ["profileId", "profile_id", "assigned_profile_id", "account_profile_id", "source_profile_id"]
                .iter().any(|k| item.get(*k).and_then(Value::as_str).is_some_and(|p| !p.is_empty() && p != owner))
        };
        if wrong_owner(&body) || body.get("profileId").is_some_and(|p| p.as_str() != Some(&owner))
            || body.as_array().or_else(|| body["jobs"].as_array()).is_some_and(|jobs| jobs.iter().any(wrong_owner)) {
            return ApiResponse::err(403, "岗位账号与当前账号不一致");
        }
        if let Some(ids) = body.get("jobIds") {
            let Some(ids) = ids.as_array() else { return ApiResponse::err(400, "岗位列表无效") };
            if ids.iter().any(|id| !id.as_i64().is_some_and(|id| state.db.owns_job(id))) {
                return ApiResponse::err(404, "岗位不存在");
            }
        }
    }

    if m=="GET" && pathname=="/api/platforms/meta" {
        return ApiResponse::ok(json!({"ok":true,"platforms":crate::platform_sync::platform_native_meta(),
            "counts":crate::platform_sync::stage_counts(&state.db.get_jobs_for_state())}));
    }
    if m=="GET" && pathname=="/api/monitor/status" {return ApiResponse::ok(monitor_status(&state.db));}
    if m == "POST" && pathname == "/api/platforms/probe" {
        let profile_id = body
            .get("profileId")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| get_active_profile_id(&state.db));
        let platforms = crate::platform_probe::normalize_requested_platforms(body.get("platforms"));
        let force = body.get("force").and_then(Value::as_bool).unwrap_or(false);
        let result = crate::platform_probe::probe_platforms(&state, &profile_id, &platforms, force).await;
        state.log_event(
            &format!(
                "已完成逐平台登录探测（{} · {} 个平台）",
                profile_id,
                result["results"].as_array().map(|a| a.len()).unwrap_or(0)
            ),
            "info",
        );
        return ApiResponse::ok(result);
    }
    if m == "POST" && pathname == "/api/profile/switch" {
        let Some(profile) = body
            .get("profileId")
            .or_else(|| body.get("profile_id"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return ApiResponse::err(400, "缺少有效的 profileId");
        };
        let _guard = state.profile_lock.lock().unwrap();
        if !crate::db::valid_profile_id(profile) {
            return ApiResponse::err(400, "账号绑定格式无效");
        }
        if state.patrol_running.load(Ordering::SeqCst) || crate::auto_greet::status()["running"] == true {
            return ApiResponse::err(409, "巡检或自动首招呼运行中，禁止切换账号");
        }
        let previous_profile = get_active_profile_id(&state.db);
        return match state.db.switch_profile(profile) {
            Ok(()) => {
                let state_payload = build_state_payload(&state);
                let summary = json!({
                    "active_profile_id": profile,
                    "jobs_count": state_payload["jobs"].as_array().map(|a| a.len()).unwrap_or(0),
                    "patrol_runs": state_payload["patrol_runs"].as_array().map(|a| a.len()).unwrap_or(0),
                    "platforms": state_payload["platforms_status"].as_array().map(|a| a.len()).unwrap_or(0),
                    "legacy_unknown_count": state_payload["legacy_unknown_count"],
                });
                state.log_event(&format!("已切换当前账号为 {profile}"), "info");
                state.emit_event("state-updated", json!({"reason":"profile-switch","active_profile_id":profile}));
                ApiResponse::ok(json!({
                    "ok": true,
                    "profileId": profile,
                    "previousProfileId": previous_profile,
                    "active_profile_id": profile,
                    "summary": summary,
                    "state": state_payload,
                }))
            }
            Err(e) => ApiResponse::err(400, e),
        };
    }
    if m == "GET" && pathname == "/api/deliveries" {
        let limit = query_params
            .get("limit")
            .and_then(|s| s.parse::<usize>().ok())
            .unwrap_or(200)
            .min(1000);
        let logs = state.db.list_delivery_logs(limit);
        return ApiResponse::ok(json!({
            "ok": true,
            "active_profile_id": get_active_profile_id(&state.db),
            "deliveries": logs,
            "logs": logs,
        }));
    }
    if m == "GET" && pathname == "/api/patrol/runs" {
        let limit = query_params
            .get("limit")
            .and_then(|s| s.parse::<usize>().ok())
            .unwrap_or(50)
            .min(500);
        let runs = state.db.list_patrol_runs(limit);
        return ApiResponse::ok(json!({
            "ok": true,
            "active_profile_id": get_active_profile_id(&state.db),
            "runs": runs,
            "patrol_runs": runs,
        }));
    }
    if m=="POST" && pathname=="/api/monitor/toggle" {
        if !body.as_object().is_some_and(|o|o.keys().all(|k|matches!(k.as_str(),"paused"|"enabled"))) || ["enabled","paused"].iter().any(|k|body.get(k).is_some_and(|v|!v.is_boolean())) {
            return ApiResponse::err(400,"paused 和 enabled 需要布尔值");
        }
        if !body_str.trim().is_empty() && serde_json::from_str::<Value>(body_str).is_err() {
            return ApiResponse::err(400,"监控请求格式错误");
        }
        let paused=body["paused"].as_bool().unwrap_or_else(|| if body["enabled"].is_boolean() {false}
            else {state.db.get_setting("monitor_paused").as_deref()!=Some("true")});
        let mut patch=Map::new();
        patch.insert("monitor_paused".into(),json!(paused));
        if let Some(on)=body["enabled"].as_bool(){patch.insert("reply_sync_enabled".into(),json!(on));}
        if state.db.set_settings_map(&patch).is_err(){return ApiResponse::err(500,"监控设置保存失败");}
        crate::monitor::set_paused(paused);
        let status=monitor_status(&state.db);
        state.emit_event("monitor-state",status.clone());
        return ApiResponse::ok(status);
    }
    if m == "GET" && pathname == "/api/auto-greet/status" {
        return ApiResponse::ok(crate::auto_greet::shared_status(&state,false));
    }
    if m == "POST" && pathname == "/api/auto-greet/stop" {
        return ApiResponse::ok(crate::auto_greet::shared_status(&state,true));
    }
    // GET /api/health
    if m == "GET" && pathname == "/api/health" {
        return ApiResponse::ok(json!({
            "ok": true,
            "version": get_current_version(),
            "runtime": "rust-tauri-native",
            "db_path": state.db.db_path.to_string_lossy().to_string(),
        }));
    }

    // GET /api/state
    if m == "GET" && pathname == "/api/state" {
        return ApiResponse::ok(build_state_payload(&state));
    }

    // GET /api/preflight
    if m == "GET" && matches!(pathname.as_str(),"/api/preflight"|"/api/onboarding/status") {
        let settings = state.db.get_settings();
        let probe = query_params.get("probeProfiles").map(|s| s == "1").unwrap_or(false);
        let custom_bin = settings.get("ego_browser_path").map(|s| s.as_str()).unwrap_or("");
        let ego = check_ego_environment(&state.slots, custom_bin, probe).await;
        let mut result=json!({
            "ok": true,
            "os": { "platform": std::env::consts::OS, "arch": std::env::consts::ARCH },
            "runtime": { "engine": "rust-native", "ok": true },
            "chrome_detected": find_chrome_executable().is_some(),
            "ego": ego,
            "llm": {
                "configured": is_llm_configured(&settings),
                "base_url": settings.get("llm_base_url").cloned().unwrap_or_default(),
                "model": settings.get("llm_model").cloned().unwrap_or_default(),
            },
            "profile": {
                "onboarding_completed": settings.get("onboarding_completed").map(|s| s == "true").unwrap_or(false),
                "preset": settings.get("job_profile_preset").cloned().unwrap_or_else(|| "general".to_string()),
                "risk_mode": settings.get("company_risk_mode").cloned().unwrap_or_else(|| "balanced".to_string()),
            }
        });
        if pathname=="/api/onboarding/status" {
            let resume=state.db.get_primary_resume();
            let ready=["summary","raw_text"].iter().any(|k|resume[k].as_str().is_some_and(|v|!v.trim().is_empty()))
                || ["skills","experiences","projects"].iter().any(|k|resume[k].as_array().is_some_and(|a|!a.is_empty()));
            let mut platforms=state.db.get_platform_sync_states();
            for row in platforms.iter_mut() {
                crate::platform_probe::decorate_platform_status(row);
            }
            let logged_in=platforms.iter().any(|p|p["enabled"]==true && p["login_status"]=="LOGGED_IN" && p["platform"]!="email163");
            result["readiness"]=json!({"environment":result["ego"]["installed"]==true,"platform":logged_in,
                "resume":ready,"ai":result["llm"]["configured"],"first_delivery":ready && logged_in && result["ego"]["installed"]==true});
            result["platforms"]=json!(platforms);
            result["resume"]=json!({"ready":ready,"image":state.db.get_resume_image_meta()});
            result["email"]=crate::email_summary::mail_config::format_public_status(&crate::email_summary::mail_config::public_config(&state.db));
            result["readiness"]["email"]=result["email"]["active"].clone();
            result["monitor"]=monitor_status(&state.db);
        }
        return ApiResponse::ok(result);
    }

    // POST /api/system/open-url (https:// only, for Tauri WebView external links)
    if m == "POST" && pathname == "/api/system/open-url" {
        let target = body.get("url").and_then(|v| v.as_str()).unwrap_or("");
        if let Err(msg) = validate_safe_https_url(target) {
            return ApiResponse::err(400, msg);
        }
        match open_external_https_url(target) {
            Ok(res) => return ApiResponse::ok(res),
            Err(e) => return ApiResponse::err(500, e),
        }
    }

    // GET /api/ego/profiles
    if m == "GET" && pathname == "/api/ego/profiles" {
        let settings = state.db.get_settings();
        let custom_bin = settings.get("ego_browser_path").map(|s| s.as_str()).unwrap_or("");
        let ego = check_ego_environment(&state.slots, custom_bin, true).await;
        return ApiResponse::ok(json!({
            "ok": true,
            "profiles": ego.get("profiles").cloned().unwrap_or(json!([])),
        }));
    }

    // GET /api/export
    if m == "GET" && pathname == "/api/export" {
        return ApiResponse::ok(json!({
            "exported_at": now_iso(),
            "version": get_current_version(),
            "jobs": state.db.get_jobs(&JobFilter::default()),
            "blacklist": state.db.list_blacklist(),
            "logs": state.db.list_delivery_logs(500),
            "patrol_runs": state.db.list_patrol_runs(100),
        }));
    }

    // GET /api/update/check
    if m == "GET" && pathname == "/api/update/check" {
        let settings = state.db.get_settings();
        let repo = settings
            .get("github_repo")
            .map(|s| s.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(DEFAULT_GITHUB_REPO);
        match check_github_update(Some(repo)).await {
            Ok(info) => return ApiResponse::ok(info),
            Err(e) => return ApiResponse::err(500, e),
        }
    }

    // POST /api/update/apply
    if m == "POST" && pathname == "/api/update/apply" {
        let direct_url = body.get("download_url").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
        let direct_name = body.get("file_name").and_then(|v| v.as_str()).unwrap_or("OfferRouter-update").trim().to_string();
        let direct_sha = body.get("sha256").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
        let (dl_url, fname, expected_sha) = if !direct_url.is_empty() {
            (
                direct_url,
                direct_name,
                if direct_sha.is_empty() { None } else { Some(direct_sha) },
            )
        } else {
            let settings = state.db.get_settings();
            let repo = settings
                .get("github_repo")
                .map(|s| s.as_str())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(DEFAULT_GITHUB_REPO);
            let info = match check_github_update(Some(repo)).await {
                Ok(v) => v,
                Err(e) => return ApiResponse::err(500, e),
            };
            let Some(asset) = info.get("asset").filter(|v| v.is_object()) else {
                return ApiResponse::err(404, "未找到适配当前操作系统的安装包");
            };
            let sha = asset
                .get("sha256")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from);
            (
                asset.get("download_url").or_else(|| asset.get("browser_download_url")).and_then(|v| v.as_str()).unwrap_or("").to_string(),
                asset.get("name").and_then(|v| v.as_str()).unwrap_or("OfferRouter-update").to_string(),
                sha,
            )
        };
        if dl_url.is_empty() {
            return ApiResponse::err(400, "安装包下载地址为空");
        }
        if !is_asset_compatible_with_platform(
            &fname,
            std::env::consts::OS,
            std::env::consts::ARCH,
        ) {
            return ApiResponse::err(
                400,
                "更新包与当前操作系统或 CPU 架构不匹配，已拒绝下载安装",
            );
        }
        let state_ev = state.clone();
        match download_and_prepare_update_with_sha256(
            &dl_url,
            &fname,
            &state.db.data_dir,
            expected_sha.as_deref(),
            |dl, total| {
                let pct = if total > 0 { ((dl as f64 / total as f64) * 100.0).round() as u64 } else { 0 };
                state_ev.emit_event(
                    "update-progress",
                    json!({ "downloaded": dl, "total": total, "percent": pct }),
                );
            },
        )
        .await
        {
            Ok(path) => match launch_update_installer(&path) {
                Ok(res) => {
                    if res.get("should_exit").and_then(|v| v.as_bool()) == Some(true) {
                        state.event_sink.request_exit();
                    }
                    return ApiResponse::ok(res);
                }
                Err(e) => return ApiResponse::err(500, e),
            },
            Err(e) => return ApiResponse::err(500, e),
        }
    }

    // POST /api/profile/apply-preset
    if m == "POST" && pathname == "/api/profile/apply-preset" {
        let preset_key = body
            .get("job_profile_preset")
            .and_then(|v| v.as_str())
            .unwrap_or("general")
            .trim();
        let preset = get_job_profile_preset(preset_key);
        let risk_mode = normalize_company_risk_mode(
            body.get("company_risk_mode")
                .and_then(|v| v.as_str())
                .unwrap_or("balanced"),
        );
        let watch_arr: Vec<String> = match body.get("watchlist_keywords") {
            Some(Value::String(s)) => parse_keyword_list(s),
            Some(Value::Array(a)) => a.iter().filter_map(|x| x.as_str().map(String::from)).collect(),
            _ => preset.default_watchlist.iter().map(|s| s.to_string()).collect(),
        };
        let expected_arr: Vec<String> = match body.get("expected_cities") {
            Some(Value::String(s)) => parse_keyword_list(s),
            Some(Value::Array(a)) => a.iter().filter_map(|x| x.as_str().map(String::from)).collect(),
            _ => Vec::new(),
        };
        let first_city_obj = expected_arr.first().and_then(|c| find_boss_city_by_name(c));
        let explicit_city_obj = body
            .get("search_city")
            .and_then(|v| v.as_str())
            .and_then(find_boss_city_by_code);
        let target_city_code = explicit_city_obj
            .or(first_city_obj)
            .map(|c| c.code)
            .unwrap_or("100010000");
        let target_city_name = explicit_city_obj
            .or(first_city_obj)
            .map(|c| c.name.to_string())
            .unwrap_or_else(|| expected_arr.first().cloned().unwrap_or_else(|| "全国".to_string()));

        let smart_tags_val = match body.get("custom_smart_tags") {
            Some(v) if !v.is_null() => {
                let raw = match v {
                    Value::String(s) => s.clone(),
                    other => other.to_string(),
                };
                serde_json::to_string(&parse_smart_tags(&raw)).unwrap_or_else(|_| "[]".to_string())
            }
            _ => {
                let list: Vec<Value> = preset
                    .default_smart_tags
                    .iter()
                    .map(|t| json!({ "id": t.id, "label": t.label, "keywords": t.keywords }))
                    .collect();
                serde_json::to_string(&list).unwrap_or_else(|_| "[]".to_string())
            }
        };

        let mut patch = Map::new();
        patch.insert("job_profile_preset".into(), json!(preset.key));
        patch.insert("job_profile_key".into(), json!(preset.key));
        patch.insert("company_risk_mode".into(), json!(risk_mode));
        if let Some(profile) = body.get("profile_id") {
            patch.insert("active_profile_id".into(), profile.clone());
        }
        patch.insert("onboarding_completed".into(), json!("true"));
        patch.insert("watchlist_keywords".into(), json!(serde_json::to_string(&watch_arr).unwrap_or_else(|_| "[]".into())));
        patch.insert("search_query".into(), json!(watch_arr.first().cloned().unwrap_or_default()));
        patch.insert("search_city".into(), json!(target_city_code));
        patch.insert("search_city_name".into(), json!(target_city_name));
        patch.insert("expected_cities".into(), json!(serde_json::to_string(&expected_arr).unwrap_or_else(|_| "[]".into())));
        let ex_intern = body.get("filter_exclude_intern").and_then(|v| v.as_bool()).unwrap_or(true);
        let ex_off = body.get("filter_exclude_off_domain").and_then(|v| v.as_bool()).unwrap_or(true);
        patch.insert("filter_exclude_intern".into(), json!(if ex_intern { "true" } else { "false" }));
        patch.insert("filter_exclude_non_qa".into(), json!(if preset.key == "qa_ai" && ex_off { "true" } else { "false" }));
        patch.insert("filter_exclude_off_domain".into(), json!(if ex_off { "true" } else { "false" }));
        let ex_remote = !expected_arr.is_empty() && !expected_arr.iter().any(|c| c == "全国");
        patch.insert("filter_exclude_remote".into(), json!(if ex_remote { "true" } else { "false" }));
        patch.insert("filter_min_salary_k".into(), json!(body.get("filter_min_salary_k").and_then(|v| v.as_i64()).unwrap_or(0).max(0).to_string()));
        patch.insert("target_salary_min_k".into(), json!(body.get("target_salary_min_k").and_then(|v| v.as_i64()).unwrap_or(0).max(0).to_string()));
        patch.insert("target_salary_max_k".into(), json!(body.get("target_salary_max_k").and_then(|v| v.as_i64()).unwrap_or(0).max(0).to_string()));
        patch.insert("filter_exp_mode".into(), json!(body.get("filter_exp_mode").and_then(|v| v.as_str()).unwrap_or("all")));
        patch.insert("home_address".into(), json!(body.get("home_address").and_then(|v| v.as_str()).unwrap_or("").trim()));
        if let Some(city) = body["home_city"].as_str() {
            patch.insert("home_city".into(), json!(city.trim()));
        }
        if let Some(key) = body["amap_api_key"].as_str().map(str::trim).filter(|k| !k.is_empty() && *k != "******") {
            patch.insert("amap_api_key".into(), json!(key));
        }
        patch.insert("custom_include_keywords".into(), json!(body.get("custom_include_keywords").and_then(|v| v.as_str()).unwrap_or("").trim()));
        patch.insert("custom_exclude_keywords".into(), json!(body.get("custom_exclude_keywords").and_then(|v| v.as_str()).unwrap_or("").trim()));
        patch.insert("custom_smart_tags".into(), json!(smart_tags_val));
        if let Some(quick) = body.get("user_quick_greetings") {
            patch.insert("user_quick_greetings".into(), json!(normalize_quick_greetings(quick)));
        }

        if let Some(u) = body.get("llm_base_url").and_then(|v| v.as_str()) {
            patch.insert("llm_base_url".into(), json!(u.trim()));
        }
        if let Some(m_name) = body.get("llm_model").and_then(|v| v.as_str()) {
            patch.insert("llm_model".into(), json!(m_name.trim()));
        }
        if let Some(k) = body.get("llm_api_key").and_then(|v| v.as_str()) {
            if !k.trim().is_empty() && k.trim() != "******" {
                patch.insert("llm_api_key".into(), json!(k.trim()));
            }
        }
        let state = {
            let _guard = state.profile_lock.lock().unwrap();
            if let Some(profile) = body.get("profile_id") {
                if let Err(e) = state.check_binding(profile) { return e; }
            }
            if state.db.set_settings_map(&patch).is_err() { return ApiResponse::err(500, "设置保存失败，请检查本机密钥保护和数据库权限"); }
            match state.for_profile(&state.db.active_profile_id()) {
                Ok(state) => state,
                Err(e) => return ApiResponse::err(400, e),
            }
        };
        if body.get("profile_id").is_some() || body.get("profile_name").is_some() || body.get("daily_limit").is_some() {
            let mut tr = state.db.get_tracks().into_iter().next().unwrap_or_else(|| json!({ "track_key": "A" }));
            if let Some(pid) = body.get("profile_id").and_then(|v| v.as_str()) {
                tr["profile_id"] = json!(pid.trim());
            }
            if let Some(pname) = body.get("profile_name").and_then(|v| v.as_str()) {
                tr["profile_name"] = json!(pname.trim());
            }
            if let Some(dl) = body.get("daily_limit").and_then(|v| v.as_i64()) {
                tr["daily_limit"] = json!(dl.clamp(1, DEFAULT_DAILY_LIMIT));
            }
            if let Err(e) = state.db.save_track(&tr, false) { return ApiResponse::err(400, e); }
        }

        if body.get("resume_summary").is_some() || body.get("resume_skills").is_some() || body.get("resume_years_label").is_some() {
            let mut cur = state.db.get_primary_resume();
            if let Some(s) = body.get("resume_summary").and_then(|v| v.as_str()) {
                cur["summary"] = json!(s.trim());
            }
            if let Some(y) = body.get("resume_years_label").and_then(|v| v.as_str()) {
                cur["years_label"] = json!(y.trim());
            }
            if let Some(sk) = body.get("resume_skills") {
                let raw = match sk {
                    Value::String(s) => parse_keyword_list(s),
                    Value::Array(a) => a.iter().filter_map(|x| x.as_str().map(String::from)).collect(),
                    _ => Vec::new(),
                };
                cur["skills"] = json!(raw);
            }
            if cur.get("source").and_then(|v| v.as_str()) == Some("template") {
                cur["source"] = json!("manual");
            }
            let tkey = cur.get("track_key").and_then(|v| v.as_str()).unwrap_or("A").to_string();
            let _ = state.db.upsert_resume(&tkey, &cur);
        }

        if body.get("recalculate").and_then(|v| v.as_bool()).unwrap_or(true) {
            let jobs = state.db.get_jobs(&JobFilter::default());
            for j in jobs {
                let _ = score_and_store_job(&state, &j, false, false).await;
            }
        }

        state.log_event(&format!("已应用岗位配置模板「{}」（风控模式：{}）", preset.label, risk_mode), "info");
        return ApiResponse::ok(json!({ "ok": true, "preset": preset.key, "state": build_state_payload(&state) }));
    }

    // POST /api/settings/email/secret — desktop-only, encrypted locally via DPAPI.
    if m == "POST" && pathname == "/api/settings/email/secret" {
        if !state.is_desktop_mode() {
            return ApiResponse::err(403, "邮件授权码仅允许桌面端本机调用保存");
        }
        let secret = body
            .get("secret")
            .or_else(|| body.get("authorization_code"))
            .and_then(Value::as_str)
            .unwrap_or("");
        match crate::email_summary::save_secret_desktop(&state.db, secret) {
            Ok(()) => {
                state.log_event("已更新本机加密邮件授权码", "info");
                return ApiResponse::ok(json!({
                    "ok": true,
                    "email_summary": crate::email_summary::status_payload(&state.db),
                }));
            }
            Err(msg) => return ApiResponse::err(400, msg),
        }
    }

    // The legacy route remains desktop-only. Both routes require confirmation and use saved settings.
    if m == "POST" && matches!(pathname.as_str(), "/api/settings/email/test"|"/api/email-notify/test") {
        if pathname=="/api/settings/email/test" && !state.is_desktop_mode() {
            return ApiResponse::err(403, "测试邮件仅允许桌面端本机调用");
        }
        if !body.as_object().is_some_and(|o|o.keys().all(|k|k=="confirm")) {
            return ApiResponse::err(400,"测试邮件只能使用已保存的配置");
        }
        if body.get("confirm").and_then(Value::as_bool) != Some(true) {
            return ApiResponse::err(400, "发送测试邮件需要手动确认");
        }
        return match crate::email_summary::send_test_email(&state.db) {
            Ok(result) => {
                let status = result.get("status").and_then(Value::as_str).unwrap_or("");
                let summary = crate::email_summary::status_payload(&state.db);
                if status == "SENT" {
                    ApiResponse::ok(json!({
                        "ok": true,
                        "result": result,
                        "email_summary": summary,
                    }))
                } else {
                    let code = result.get("error").and_then(Value::as_str).unwrap_or("SMTP_SEND_FAILED");
                    ApiResponse::err_payload(
                        502,
                        json!({
                            "error": format!("测试邮件发送失败（{code}）"),
                            "result": result,
                            "email_summary": summary,
                        }),
                    )
                }
            }
            Err(msg) => ApiResponse::err(400, msg),
        };
    }

    // POST /api/settings
    if m == "POST" && pathname == "/api/settings" {
        if let Some(obj) = body.as_object() {
            let mut patch = obj.clone();
            let _guard = state.profile_lock.lock().unwrap();
            if patch.contains_key("primary_profile_id")
                || patch.get("active_profile_id").is_some_and(|v| !v.as_str().is_some_and(crate::db::valid_profile_id)) {
                return ApiResponse::err(400,"账号绑定格式无效");
            }
            let email_patch_present = patch.keys().any(|k| k.starts_with("email_"));
            if email_patch_present && !state.is_desktop_mode() {
                return ApiResponse::err(403, "邮件通知设置仅允许桌面端本机调用");
            }
            if let Err(msg)=crate::email_summary::mail_config::normalize_settings_patch(&mut patch) {
                return ApiResponse::err(400,msg);
            }
            if email_patch_present {
                let target = patch.get("active_profile_id").and_then(Value::as_str).map(str::to_owned)
                    .unwrap_or_else(|| state.db.active_profile_id());
                let Ok(db) = state.db.for_profile(&target) else { return ApiResponse::err(400, "账号绑定格式无效") };
                if let Err(msg) = crate::email_summary::mail_config::validate_endpoint_patch(&db,&mut patch) {
                    return ApiResponse::err(400, msg);
                }
            }
            if let Some(Value::String(k)) = patch.get("llm_api_key") {
                if k == "******" {
                    patch.remove("llm_api_key");
                }
            }
            if let Some(Value::String(k)) = patch.get("amap_api_key") {
                if k == "******" {
                    patch.remove("amap_api_key");
                }
            }
            if let Some(quick) = patch.get("user_quick_greetings").cloned() {
                patch.insert(
                    "user_quick_greetings".into(),
                    json!(normalize_quick_greetings(&quick)),
                );
            }
            if let Some(risk) = patch.get("company_risk_mode").and_then(|v| v.as_str()) {
                patch.insert(
                    "company_risk_mode".into(),
                    json!(normalize_company_risk_mode(risk)),
                );
            }
            if let Some(mode) = patch.get("commute_mode").and_then(|v| v.as_str()) {
                let mode = match mode {
                    "bike" => "bike",
                    "drive" => "drive",
                    _ => "transit",
                };
                patch.insert("commute_mode".into(), json!(mode));
            }
            if let Some(mode) = patch.get("reply_sync_mode").and_then(|v| v.as_str()) {
                patch.insert(
                    "reply_sync_mode".into(),
                    json!(if mode == "full" { "full" } else { "incremental" }),
                );
            }
            if let Some(loc) = patch.get("ui_locale").and_then(|v| v.as_str()) {
                patch.insert(
                    "ui_locale".into(),
                    json!(crate::locale::normalize_ui_locale_pref(loc)
                        .map(str::to_string)
                        .unwrap_or_else(|| "auto".to_string())),
                );
            }
            if let Some(show_qs) = patch.get("show_quickstart_rail").cloned() {
                let enabled = match show_qs {
                    Value::Bool(b) => b,
                    Value::String(ref s) => !matches!(s.trim().to_ascii_lowercase().as_str(), "false" | "0" | "off" | "no"),
                    _ => true,
                };
                patch.insert(
                    "show_quickstart_rail".into(),
                    json!(if enabled { "true" } else { "false" }),
                );
            }
            if let Some(auto_ai) = patch.get("auto_ai_enrich_on_scrape").and_then(|v| v.as_str()) {
                patch.insert(
                    "auto_ai_enrich_on_scrape".into(),
                    json!(normalize_auto_ai_mode(auto_ai)),
                );
            }
            if let Some(hours)=patch.get("reply_sync_active_hours") {
                if !hours.as_str().and_then(|s|s.split_once('-')).is_some_and(|(a,b)|crate::parse_hhmm(a).is_some() && crate::parse_hhmm(b).is_some()){
                    return ApiResponse::err(400,"监控时段应为 HH:MM-HH:MM");
                }
            }
            for key in ["reply_sync_platforms","auto_greet_platforms"] {
                if let Some(v)=patch.get(key) {
                    let Ok(mut platforms)=serde_json::from_str::<Vec<String>>(&v.as_str().map(str::to_string).unwrap_or_else(||v.to_string())) else {
                        return ApiResponse::err(400,"平台配置应为数组");
                    };
                    if platforms.iter().any(|p|!PLATFORM_DEFS.iter().any(|d|d.platform==p) || (key=="auto_greet_platforms" && p=="email163")) {
                        return ApiResponse::err(400,"平台不受支持");
                    }
                    let mut seen=HashSet::new();
                    platforms.retain(|s|seen.insert(s.clone()));
                    patch.insert(key.into(),json!(platforms));
                }
            }
            if let Some(interval) = patch.get("reply_sync_interval_min") {
                let minutes = interval
                    .as_i64()
                    .or_else(|| interval.as_str().and_then(|s| s.parse::<i64>().ok()))
                    .unwrap_or(5)
                    .clamp(2,60);
                patch.insert("reply_sync_interval_min".into(), json!(minutes.to_string()));
            }
            let requested_profile = patch
                .get("active_profile_id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let current_profile = get_active_profile_id(&state.db);
            let profile_changed = requested_profile
                .as_deref()
                .is_some_and(|p| p != current_profile.as_str());
            if profile_changed
                && (state.patrol_running.load(Ordering::SeqCst)
                    || crate::auto_greet::status()["running"] == true)
            {
                return ApiResponse::err(409, "巡检或自动首招呼运行中，禁止切换账号");
            }
            if state.db.set_settings_map(&patch).is_err() { return ApiResponse::err(500, "设置保存失败，请检查本机密钥保护和数据库权限"); }
            if profile_changed {
                let next_profile = get_active_profile_id(&state.db);
                state.log_event(&format!("已切换当前账号为 {next_profile}"), "info");
                state.emit_event("state-updated", json!({"reason":"profile-switch","active_profile_id":next_profile}));
            }
            if email_patch_present || profile_changed {
                crate::email_summary::on_settings_changed(&state.db);
            }
        }
        state.log_event("已保存设置", "info");
        return ApiResponse::ok(json!({ "ok": true, "state": build_state_payload(&state) }));
    }

    // POST /api/settings/fetch-models
    if m == "POST" && pathname == "/api/settings/fetch-models" {
        let settings = state.db.get_settings();
        let base_url = body
            .get("llm_base_url")
            .or_else(|| body.get("base_url"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| settings.get("llm_base_url").cloned())
            .unwrap_or_default();
        if base_url.trim().is_empty() {
            return ApiResponse::err(400, "请先填写 Base URL");
        }
        let api_key = body
            .get("llm_api_key")
            .or_else(|| body.get("api_key"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "******")
            .map(String::from)
            .or_else(|| settings.get("llm_api_key").cloned())
            .unwrap_or_default();
        if api_key.trim().is_empty() {
            return ApiResponse::err(400, "请先填写 API Key");
        }
        return match fetch_models(&base_url, &api_key).await {
            Ok(models) => ApiResponse::ok(json!({ "ok": true, "models": models })),
            Err(e) => ApiResponse::err(502, format!("拉取模型列表失败：{e}")),
        };
    }

    // POST /api/settings/test-llm
    if m == "POST" && pathname == "/api/settings/test-llm" {
        let mut settings = state.db.get_settings();
        if let Some(u) = body.get("llm_base_url").and_then(|v| v.as_str()) {
            if !u.trim().is_empty() { settings.insert("llm_base_url".into(), u.trim().into()); }
        }
        if let Some(md) = body.get("llm_model").and_then(|v| v.as_str()) {
            if !md.trim().is_empty() { settings.insert("llm_model".into(), md.trim().into()); }
        }
        if let Some(k) = body.get("llm_api_key").and_then(|v| v.as_str()) {
            if !k.trim().is_empty() && k.trim() != "******" {
                settings.insert("llm_api_key".into(), k.trim().into());
            }
        }
        match test_llm_connection(&settings).await {
            Ok(r) => return ApiResponse::ok(r),
            Err(e) => return ApiResponse::err(400, e),
        }
    }

    // Blacklist routes
    if m == "GET" && pathname == "/api/blacklist" {
        return ApiResponse::ok(json!({ "blacklist": state.db.list_blacklist() }));
    }
    if m == "POST" && pathname == "/api/blacklist" {
        let text = body
            .get("company_name")
            .or_else(|| body.get("text"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let reason = body.get("reason").and_then(|v| v.as_str()).unwrap_or("手动拉黑");
        let names = parse_keyword_list(text);
        if names.is_empty() {
            return ApiResponse::err(400, "请输入要拉黑的公司名称");
        }
        for name in &names {
            let _ = state.db.add_blacklist(name, reason);
        }
        state.log_event(&format!("🚫 已拉黑企业：{}", names.join("、")), "info");
        return ApiResponse::ok(json!({ "ok": true, "added": names.len(), "state": build_state_payload(&state) }));
    }
    if m == "DELETE" {
        if let Some(caps) = Regex::new(r"^/api/blacklist/(\d+)$").unwrap().captures(&pathname) {
            let id: i64 = caps[1].parse().unwrap_or(0);
            let _ = state.db.remove_blacklist(id);
            return ApiResponse::ok(json!({ "ok": true, "state": build_state_payload(&state) }));
        }
    }

    // Track routes
    if m == "POST" && pathname == "/api/tracks/swap" {
        return ApiResponse::ok(json!({ "ok": true, "state": build_state_payload(&state) }));
    }
    if m == "POST" {
        if let Some(caps) = Regex::new(r"^/api/tracks/([^/]+)/clear-breaker$").unwrap().captures(&pathname) {
            let tkey = &caps[1];
            let pid = state.db.active_profile_id();
            if !state.db.get_tracks().iter().any(|t| t["track_key"] == tkey && t["profile_id"] == pid) {
                return ApiResponse::err(404, "账号轨道不存在");
            }
            state.db.clear_track_breaker(Some(&pid));
            state.log_event("已手动解除主力账号今日防封熔断", "info");
            return ApiResponse::ok(json!({ "ok": true, "state": build_state_payload(&state) }));
        }
        if let Some(caps) = Regex::new(r"^/api/tracks/([^/]+)$").unwrap().captures(&pathname) {
            let tkey = &caps[1];
            if tkey == "sync-phones" {
                let tracks = state.db.get_tracks();
                let settings = state.db.get_settings();
                let custom_bin = settings.get("ego_browser_path").map(|s| s.as_str()).unwrap_or("");
                let mut updated = Vec::new();
                for mut tr in tracks {
                    let pid = tr.get("profile_id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                    if pid.is_empty() { continue; }
                    if let Ok((combined, _, _)) = run_ego_script_in_slot(
                        &state.slots,
                        &pid,
                        &format!("识别 Boss 绑定手机号 ({pid})"),
                        "INTERACTIVE",
                        custom_bin,
                        FETCH_PHONE_JS,
                        json!({ "profileId": pid }),
                        45,
                        |l| state.log_event(l, "info"),
                    ).await {
                        if let Ok(p) = parse_marked_json(&combined) {
                            if let Some(phone) = p.get("phone").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                                tr["profile_name"] = json!(phone);
                                if let Err(e) = state.db.save_track(&tr, false) { return ApiResponse::err(400, e); }
                                updated.push(json!({ "track_key": tr["track_key"], "phone": phone }));
                            }
                        }
                    }
                }
                return ApiResponse::ok(json!({ "ok": true, "updated": updated, "state": build_state_payload(&state) }));
            }

            let _guard = state.profile_lock.lock().unwrap();
            let target = body.get("profile_id").or_else(|| body.get("profileId")).cloned().unwrap_or_else(|| json!(state.db.active_profile_id()));
            if let Err(e) = state.check_binding(&target) { return e; }
            let mut existing = state
                .db
                .get_tracks()
                .into_iter()
                .find(|t| t["track_key"] == tkey && t["profile_id"] == target)
                .unwrap_or_else(|| json!({ "track_key": tkey, "profile_id": target }));
            if let Some(obj) = body.as_object() {
                for (k, v) in obj {
                    existing[k] = v.clone();
                }
            }
            if let Some(dl) = existing.get("daily_limit").and_then(|v| v.as_i64()) {
                existing["daily_limit"] = json!(dl.clamp(1, DEFAULT_DAILY_LIMIT));
            }
            existing["track_key"] = json!(tkey);
            if let Err(e) = state.db.upsert_track(&existing) { return ApiResponse::err(400, e); }
            return ApiResponse::ok(json!({ "ok": true, "state": build_state_payload(&state) }));
        }
    }

    // Resume routes
    if m == "POST" {
        if let Some(caps) = Regex::new(r"^/api/resumes/([^/]+)/sync$").unwrap().captures(&pathname) {
            let tkey = &caps[1];
            let settings = state.db.get_settings();
            let custom_bin = settings.get("ego_browser_path").map(|s| s.as_str()).unwrap_or("");
            let pid = body
                .get("profileId")
                .and_then(|v| v.as_str())
                .map(String::from)
                .unwrap_or_else(|| get_active_profile_id(&state.db));

            match run_ego_script_in_slot(
                &state.slots,
                &pid,
                &format!("同步 Boss 在线简历 ({pid})"),
                "INTERACTIVE",
                custom_bin,
                SYNC_RESUME_JS,
                json!({ "profileId": pid, "trackKey": tkey }),
                60,
                |l| state.log_event(l, "info"),
            )
            .await
            {
                Ok((combined, _, _)) => {
                    let parsed = match parse_marked_json(&combined) {
                        Ok(v) => v,
                        Err(e) => return ApiResponse::err(500, e),
                    };
                    if parsed.get("status").and_then(|v| v.as_str()) == Some("VERIFICATION_REQUIRED") {
                        state.db.set_track_breaker(&pid, "同步简历时触发安全验证");
                        state.emit_event("verification", parsed.clone());
                        return ApiResponse::accepted(json!({
                            "status": "VERIFICATION_REQUIRED",
                            "taskSpaceId": parsed.get("taskSpaceId").cloned().unwrap_or(Value::Null),
                            "url": parsed.get("url").cloned().unwrap_or(json!("")),
                            "message": parsed.get("message").cloned().unwrap_or(json!("需要登录验证")),
                            "state": build_state_payload(&state),
                        }));
                    }
                    let preset = settings.get("job_profile_preset").map(|s| s.as_str()).unwrap_or("general");
                    let cand_years = settings.get("candidate_years").map(|s| s.as_str()).unwrap_or("");
                    let norm_resume = normalize_parsed_resume(
                        parsed.get("parsed").unwrap_or(&json!({})),
                        tkey,
                        preset,
                        cand_years,
                    );
                    if let Err(e) = state.db.upsert_resume(tkey, &norm_resume) { return ApiResponse::err(500, e); }
                    state.log_event("✅ 已从 Boss 在线简历同步并结构化入库", "info");
                    return ApiResponse::ok(json!({
                        "ok": true,
                        "resume": state.db.get_resume(tkey).unwrap_or(norm_resume),
                        "state": build_state_payload(&state),
                    }));
                }
                Err(e) => return ApiResponse::err(500, e),
            }
        }

        if let Some(caps) = Regex::new(r"^/api/resumes/([^/]+)$").unwrap().captures(&pathname) {
            let tkey = &caps[1];
            let mut merged = state.db.get_resume(tkey).unwrap_or_else(|| json!({ "track_key": tkey }));
            if let Some(obj) = body.as_object() {
                for (k, v) in obj {
                    merged[k] = v.clone();
                }
            }
            merged["source"] = json!("manual_edit");
            let _ = state.db.upsert_resume(tkey, &merged);
            state.log_event("已更新简历内容", "info");
            return ApiResponse::ok(json!({
                "ok": true,
                "resume": state.db.get_resume(tkey).unwrap_or(merged),
                "state": build_state_payload(&state),
            }));
        }
    }

    // Resume image base64 data (pure IPC replacement for /api/resume-image)
    if m == "GET" && (pathname == "/api/resume-image-data" || pathname == "/api/resume-image") {
        let meta = state.db.get_resume_image_meta();
        if !meta.get("exists").and_then(|v| v.as_bool()).unwrap_or(false) {
            return ApiResponse::err(404, "尚未配置图片简历");
        }
        let fp = meta.get("filePath").and_then(|v| v.as_str()).unwrap_or("");
        match fs::read(fp) {
            Ok(bytes) => {
                let lower = fp.to_lowercase();
                let mime = if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
                    "image/jpeg"
                } else if lower.ends_with(".webp") {
                    "image/webp"
                } else {
                    "image/png"
                };
                let b64 = BASE64.encode(&bytes);
                return ApiResponse::ok(json!({
                    "ok": true,
                    "mime": mime,
                    "dataUrl": format!("data:{mime};base64,{b64}"),
                    "bytes": bytes.len(),
                }));
            }
            Err(e) => return ApiResponse::err(404, format!("读取图片简历失败: {e}")),
        }
    }

    // POST /api/resume-assets/upload
    if m == "POST" && pathname == "/api/resume-assets/upload" {
        let assets = match state.db.resume_dir(true) {
            Ok(dir) => dir,
            Err(e) => return ApiResponse::err(500, e),
        };
        let raw_name = body.get("filename").and_then(|v| v.as_str()).unwrap_or("resume.pdf").trim();
        let raw_b64 = body.get("dataBase64").and_then(|v| v.as_str()).unwrap_or("");
        let clean_b64 = if let Some((_, rest)) = raw_b64.split_once("base64,") { rest } else { raw_b64 };
        if clean_b64.trim().is_empty() {
            return ApiResponse::err(400, "未收到文件内容");
        }
        let Ok(bytes) = BASE64.decode(clean_b64.trim()) else {
            return ApiResponse::err(400, "Base64 内容解码失败");
        };
        let lower = raw_name.to_lowercase();
        if lower.ends_with(".png") || lower.ends_with(".jpg") || lower.ends_with(".jpeg") || lower.ends_with(".webp") {
            let target_name = if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
                "resume-image.jpg"
            } else {
                "resume-image.png"
            };
            let out_img = assets.join(target_name);
            if let Err(e) = fs::write(&out_img, &bytes) {
                return ApiResponse::err(500, format!("保存图片失败: {e}"));
            }
            let meta = match state.db.save_resume_image_meta(raw_name, target_name, bytes.len() as u64, 0, 0) { Ok(v) => v, Err(e) => return ApiResponse::err(500, e) };
            state.log_event(&format!("已上传图片简历：{raw_name}"), "info");
            return ApiResponse::ok(json!({ "ok": true, "resume_image": meta, "state": build_state_payload(&state) }));
        }
        if lower.ends_with(".pdf") {
            let src_pdf = assets.join("resume-source.pdf");
            let out_png = assets.join("resume-image.png");
            if let Err(e) = fs::write(&src_pdf, &bytes) {
                return ApiResponse::err(500, format!("保存 PDF 失败: {e}"));
            }
            let settings = state.db.get_settings();
            let custom_bin = settings.get("ego_browser_path").map(|s| s.as_str()).unwrap_or("");
            let pid = get_active_profile_id(&state.db);
            let resume = state.db.get_primary_resume();
            match run_ego_script_in_slot(
                &state.slots,
                "RENDER",
                "生成高清图片简历",
                "INTERACTIVE",
                custom_bin,
                RENDER_RESUME_IMAGE_JS,
                json!({
                    "profileId": pid,
                    "outputPath": out_png.to_string_lossy().to_string(),
                    "sourcePdfPath": src_pdf.to_string_lossy().to_string(),
                    "resumePrintHtml": RESUME_PRINT_HTML,
                    "printData": { "job": Value::Null, "resume": resume },
                }),
                60,
                |l| state.log_event(l, "info"),
            ).await {
                Ok((combined, _, _)) => {
                    let parsed = parse_marked_json(&combined).unwrap_or_else(|_| json!({}));
                    let b = parsed.get("bytes").and_then(|v| v.as_u64()).unwrap_or(0);
                    let w = parsed.get("width").and_then(|v| v.as_u64()).unwrap_or(0);
                    let h = parsed.get("height").and_then(|v| v.as_u64()).unwrap_or(0);
                    let meta = match state.db.save_resume_image_meta(raw_name, "resume-image.png", b, w, h) { Ok(v) => v, Err(e) => return ApiResponse::err(500, e) };
                    return ApiResponse::ok(json!({ "ok": true, "resume_image": meta, "state": build_state_payload(&state) }));
                }
                Err(e) => return ApiResponse::err(500, e),
            }
        }
        return ApiResponse::err(400, "仅支持 PDF、PNG、JPG 格式文件");
    }

    // POST /api/resume-assets/generate-from-online
    if m == "POST" && pathname == "/api/resume-assets/generate-from-online" {
        let assets = match state.db.resume_dir(true) {
            Ok(dir) => dir,
            Err(e) => return ApiResponse::err(500, e),
        };
        let out_png = assets.join("resume-image.png");
        let src_pdf = assets.join("resume-source.pdf");
        let settings = state.db.get_settings();
        let custom_bin = settings.get("ego_browser_path").map(|s| s.as_str()).unwrap_or("");
        let pid = get_active_profile_id(&state.db);
        let resume = state.db.get_primary_resume();
        let has_pdf = src_pdf.exists();
        match run_ego_script_in_slot(
            &state.slots,
            "RENDER",
            "生成高清图片简历",
            "INTERACTIVE",
            custom_bin,
            RENDER_RESUME_IMAGE_JS,
            json!({
                "profileId": pid,
                "outputPath": out_png.to_string_lossy().to_string(),
                "sourcePdfPath": if has_pdf { src_pdf.to_string_lossy().to_string() } else { String::new() },
                "resumePrintHtml": RESUME_PRINT_HTML,
                "printData": { "job": Value::Null, "resume": resume },
            }),
            60,
            |l| state.log_event(l, "info"),
        ).await {
            Ok((combined, _, _)) => {
                let parsed = parse_marked_json(&combined).unwrap_or_else(|_| json!({}));
                let b = parsed.get("bytes").and_then(|v| v.as_u64()).unwrap_or(0);
                let w = parsed.get("width").and_then(|v| v.as_u64()).unwrap_or(0);
                let h = parsed.get("height").and_then(|v| v.as_u64()).unwrap_or(0);
                let src_label = if has_pdf { "简历附件转高清长图.png" } else { "在线简历生成长图.png" };
                let meta = match state.db.save_resume_image_meta(src_label, "resume-image.png", b, w, h) { Ok(v) => v, Err(e) => return ApiResponse::err(500, e) };
                return ApiResponse::ok(json!({ "ok": true, "resume_image": meta, "state": build_state_payload(&state) }));
            }
            Err(e) => return ApiResponse::err(500, e),
        }
    }

    // POST /api/jobs/import
    if m == "POST" && pathname == "/api/jobs/import" {
        let list: Vec<Value> = if let Some(arr) = body.as_array() {
            arr.clone()
        } else if let Some(arr) = body.get("jobs").and_then(|v| v.as_array()) {
            arr.clone()
        } else {
            vec![body.clone()]
        };
        let run_ws = body.get("runWebSearch").and_then(|v| v.as_bool()).unwrap_or(true);
        let use_llm = body.get("useLlm").and_then(|v| v.as_bool()).unwrap_or(false);
        let mut stored = Vec::new();
        for item in &list {
            if item.get("company_name").and_then(|v| v.as_str()).unwrap_or("").trim().is_empty() {
                continue;
            }
            if let Ok(saved) = score_and_store_job(&state, item, run_ws, use_llm).await {
                stored.push(saved);
            }
        }
        state.log_event(&format!("已评估并入库 {} 条岗位", stored.len()), "info");
        return ApiResponse::ok(json!({ "ok": true, "jobs": stored, "state": build_state_payload(&state) }));
    }

    // POST /api/jobs/scrape
    if m == "POST" && pathname == "/api/jobs/scrape" {
        let settings = state.db.get_settings();
        let tracks = state.db.get_tracks();
        let pid = body
            .get("profileId")
            .and_then(|v| v.as_str())
            .map(String::from)
            .unwrap_or_else(|| get_active_profile_id(&state.db));

        let breaker_active = state.db.get_platform_sync_states().iter().any(|s|s["platform"]=="boss" && s["breaker_active"]==true) || tracks
            .iter()
            .find(|t| t.get("profile_id").and_then(|v| v.as_str()) == Some(&pid))
            .and_then(|t| t.get("breaker_active"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        if breaker_active && !body.get("overrideBreaker").and_then(|v| v.as_bool()).unwrap_or(false) {
            return ApiResponse::err(429, format!("🛡️ 当日防封熔断生效中：账号 {pid} 今日曾触发验证，请先手动解除熔断。"));
        }

        let single_kw = body
            .get("query")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .or_else(|| parse_watchlist_keywords(&settings).into_iter().next())
            .unwrap_or_default();
        if single_kw.is_empty() {
            return ApiResponse::err(400, "请输入要采集的岗位关键词");
        }

        let single_max = body
            .get("maxJobs")
            .and_then(|v| v.as_i64())
            .unwrap_or(10)
            .clamp(1, 50);
        let city = body
            .get("city")
            .and_then(|v| v.as_str())
            .map(String::from)
            .or_else(|| settings.get("search_city").cloned())
            .unwrap_or_else(|| "100010000".to_string());
        let target_city_name = find_boss_city_by_code(&city)
            .map(|c| c.name.to_string())
            .or_else(|| settings.get("search_city_name").cloned())
            .unwrap_or_default();
        let (job_type, experience, salary) = resolve_boss_filter_params(&settings);
        let search_url = build_boss_search_url(&single_kw, &city, &job_type, &experience, &salary);
        let preset = settings.get("job_profile_preset").map(|s| s.as_str()).unwrap_or("general");
        let exclude_non_qa = preset == "qa_ai" && settings.get("filter_exclude_non_qa").map(|s| s.as_str()) != Some("false");
        let custom_exclude = parse_keyword_list(settings.get("custom_exclude_keywords").map(|s| s.as_str()).unwrap_or(""));
        let known_ids = if body.get("skipExisting").and_then(|v| v.as_bool()) == Some(false) {
            Vec::new()
        } else {
            state.db.list_known_external_ids()
        };
        let custom_bin = settings.get("ego_browser_path").map(|s| s.as_str()).unwrap_or("");
        let filter_min_k = settings.get("filter_min_salary_k").and_then(|s| s.parse::<f64>().ok()).unwrap_or(0.0);

        let args = json!({
            "profileId": pid,
            "searchUrl": search_url,
            "existingIds": known_ids,
            "skipExisting": body.get("skipExisting").and_then(|v| v.as_bool()).unwrap_or(true),
            "filterMinSalaryK": filter_min_k,
            "excludeIntern": settings.get("filter_exclude_intern").map(|s| s.as_str()) != Some("false"),
            "excludeNonQa": exclude_non_qa,
            "jobProfilePreset": preset,
            "customExcludeKeywords": custom_exclude,
            "targetCityName": target_city_name.trim_end_matches('市'),
            "safeMax": single_max,
            "earlyStopKnownStreak": if body.get("autoGreet") == Some(&Value::Bool(true)) { 60 } else { 15 },
            "safeMinDelay": body.get("minDelayMs").and_then(|v| v.as_i64()).unwrap_or(4500),
            "safeMaxDelay": body.get("maxDelayMs").and_then(|v| v.as_i64()).unwrap_or(8500),
            "maxClickBudget": (single_max + 5).min(55),
            "minHrActive": body.get("minHrActive").and_then(|v| v.as_str()).unwrap_or("week"),
        });

        let auto_greet = body.get("autoGreet").and_then(Value::as_bool) == Some(true);
        let auto_greet_image_first =
            body.get("autoGreetImageFirst").and_then(Value::as_bool) == Some(true);
        if auto_greet_image_first && !auto_greet {
            return ApiResponse::err(409, "先图片再文字仅依赖本轮明确手动首招呼授权");
        }
        let auto_greet_max = parse_auto_greet_max(body.get("autoGreetMax"));
        let mut greeting = if auto_greet {
            if breaker_active || pid != get_active_profile_id(&state.db) || state.patrol_running.load(Ordering::SeqCst) {
                return ApiResponse::err(409, "本轮首招呼要求当前绑定账号、无熔断且无并行巡检");
            }
            let begun = crate::auto_greet::begin_with_options(
                state.as_ref(),
                auto_greet_image_first,
                auto_greet_max,
            );
            match begun {
                Ok(run) => {
                    if auto_greet_image_first {
                        run.log("本轮已授权先图片再文字（使用当前上传图片简历）");
                    }
                    Some(run)
                }
                Err(e) => return ApiResponse::err(409, e),
            }
        } else { None };
        let started_single = now_iso();
        let click_budget = (single_max + 5).min(55) as u64;
        let run_res = run_ego_script_in_slot(
            &state.slots,
            &pid,
            &format!("抓取 Boss 岗位「{single_kw}」({pid})"),
            "PATROL",
            custom_bin,
            SCRAPE_BOSS_JS,
            args,
            (480u64).max(click_budget * 28),
            |l| state.log_event(l, "info"),
        ).await;

        let Ok((combined, timed_out, aborted)) = run_res else {
            if let Some(run) = &mut greeting { run.log("搜索失败，未发送"); }
            return ApiResponse::err(500, run_res.unwrap_err());
        };
        let result = parse_marked_json(&combined);
        let mut complete = !timed_out && !aborted && result.as_ref().is_ok_and(|r| r["status"] == "OK" && r["jobs"].is_array());
        let parsed = result.unwrap_or_else(|_| json!({ "status": "OK", "jobs": [] }));
        let scrape_status = parsed.get("status").and_then(|v| v.as_str()).unwrap_or("OK");
        let jobs = parsed.get("jobs").and_then(|v| v.as_array()).cloned().unwrap_or_default();

        let mut tally = SingleRunTally::default();
        let mut new_jobs = Vec::new();
        for item in &jobs {
            let mut item_mut = item.clone();
            item_mut["matched_query"] = json!(single_kw);
            item_mut["source_profile_id"] = json!(pid);
            if let Ok((saved, inserted)) = score_and_store_job_ex(&state, &item_mut, false, false).await {
                // Count actual DB inserts/updates regardless of auto-greet switch.
                let kept = saved.get("filter_status").and_then(|v| v.as_str()) == Some("PASS");
                tally.record(inserted, kept);
                if greeting.is_some() && inserted {
                    match saved["id"].as_i64().and_then(|id| state.db.get_job_by_id(id)) {
                        Some(j) if j["platform"] == "boss" => new_jobs.push(j),
                        _ => complete = false,
                    }
                }
            } else { complete = false; }
        }

        let kw_stat = parsed
            .get("keywordStats")
            .and_then(Value::as_array)
            .and_then(|rows| rows.first())
            .cloned()
            .unwrap_or(Value::Null);
        let mut single_detail = json!({
            "keyword": single_kw,
            "scanned": jobs.len(),
            "filtered": tally.filtered,
            "new_count": tally.inserted,
            "updated_count": tally.updated,
            "kept": tally.kept,
        });
        if let Some(obj) = single_detail.as_object_mut() {
            if let Some(reason) = kw_stat.get("stopReason").and_then(Value::as_str) {
                obj.insert("stop_reason".to_string(), json!(reason));
            }
            if let Some(v) = kw_stat.get("skippedExisting") {
                obj.insert("skipped_existing".to_string(), v.clone());
            }
            if let Some(v) = kw_stat.get("skippedPreFilter") {
                obj.insert("skipped_pre_filter".to_string(), v.clone());
            }
        }
        if kw_stat.get("earlyStopped").and_then(Value::as_bool) == Some(true) {
            if let Some(obj) = single_detail.as_object_mut() {
                obj.insert("early_stopped".to_string(), json!(true));
                obj.insert("early_stop_scanned".to_string(), kw_stat.get("scanned").cloned().unwrap_or(Value::Null));
                obj.insert("early_stop_known_streak".to_string(), kw_stat.get("earlyStopKnownStreak").cloned().unwrap_or(Value::Null));
                obj.insert("early_stop_threshold".to_string(), kw_stat.get("earlyStopThreshold").cloned().unwrap_or(json!(15)));
            }
        }
        let single_kw_stats = parsed
            .get("keywordStats")
            .and_then(Value::as_array)
            .map(|rows| {
                Value::Array(
                    rows.iter()
                        .filter(|row| row.get("earlyStopped").and_then(Value::as_bool) == Some(true))
                        .map(|row| {
                            json!({
                                "keyword": row.get("keyword").cloned().unwrap_or(Value::Null),
                                "scanned": row.get("scanned").cloned().unwrap_or(Value::Null),
                                "knownStreak": row.get("earlyStopKnownStreak").cloned().unwrap_or(Value::Null),
                                "threshold": row.get("earlyStopThreshold").cloned().unwrap_or(json!(15)),
                                "stopReason": row.get("stopReason").cloned().unwrap_or(Value::Null),
                                "skippedExisting": row.get("skippedExisting").cloned().unwrap_or(Value::Null),
                                "skippedPreFilter": row.get("skippedPreFilter").cloned().unwrap_or(Value::Null),
                            })
                        })
                        .collect(),
                )
            });
        let single_early_known = single_kw_stats.is_some();
        let single_run_summary = json!({
            "mode": "SINGLE",
            "keyword": single_kw,
            "limit": single_max,
            "returned": jobs.len(),
            "filtered": tally.filtered,
            "kept": tally.kept,
            "inserted": tally.inserted,
            "updated": tally.updated,
            "scrape": parsed.get("stats").cloned().filter(|v| v.is_object()),
            "earlyStops": single_kw_stats.unwrap_or(Value::Null),
            "earlyStopKnown": single_early_known,
            "status": scrape_status,
            "complete": complete,
        });
        let patrol_run_id = state
            .db
            .insert_patrol_run(&json!({
                "run_date": today_date_str(),
                "mode": "SINGLE",
                "profiles": [pid],
                "keywords": [single_kw],
                "planned_quota": single_max,
                "scanned_count": jobs.len(),
                "new_count": tally.inserted,
                "kept_count": tally.kept,
                "filtered_count": tally.filtered,
                "status": scrape_status,
                "summary": tally.summary(&single_kw, &pid, jobs.len()),
                "details": [single_detail],
                "started_at": started_single,
                "finished_at": now_iso(),
            }))
            .ok();

        let auto_greet_enabled = greeting.is_some();
        if let Some(run) = &mut greeting {
            if matches!(scrape_status, "VERIFICATION_REQUIRED" | "AUTH_EXPIRED" | "RATE_LIMITED" | "RISK") {
                run.risk();
            } else if complete {
                crate::auto_greet::finish(run, state.as_ref(), new_jobs).await;
            } else {
                run.log("搜索中断或入库结果不完整，已停发");
            }
        }
        let auto_status = if auto_greet_enabled {
            Some(crate::auto_greet::status())
        } else {
            None
        };
        let final_summary = format_result_summary(&single_run_summary, auto_status.as_ref());
        if let Some(id) = patrol_run_id {
            let _ = state.db.update_patrol_run_summary(id, &final_summary);
        }
        if scrape_status == "VERIFICATION_REQUIRED" {
            state.db.set_track_breaker(&pid, "采集岗位过程中触发安全验证");
            state.emit_event("verification", parsed.clone());
            return ApiResponse::accepted(json!({
                "status": "VERIFICATION_REQUIRED",
                "taskSpaceId": parsed.get("taskSpaceId").cloned().unwrap_or(Value::Null),
                "url": parsed.get("url").cloned().unwrap_or(json!("")),
                "savedCount": jobs.len(),
                "summary": final_summary,
                "runSummary": single_run_summary,
                "state": build_state_payload(&state),
            }));
        }

        return ApiResponse::ok(json!({
            "ok": true,
            "savedCount": jobs.len(),
            "summary": final_summary,
            "runSummary": single_run_summary,
            "state": build_state_payload(&state),
        }));
    }

    // POST /api/jobs/patrol
    if m == "POST" && pathname == "/api/jobs/patrol" {
        match run_daily_patrol(&state, &body).await {
            Ok(res_patrol) => {
                let st = res_patrol.get("status").and_then(|v| v.as_str()).unwrap_or("OK");
                if st == "VERIFICATION_REQUIRED" {
                    let mut out = res_patrol;
                    out["state"] = build_state_payload(&state);
                    return ApiResponse::accepted(out);
                }
                let mut out = res_patrol;
                out["ok"] = json!(true);
                out["state"] = build_state_payload(&state);
                return ApiResponse::ok(out);
            }
            Err(e) => return ApiResponse::err(400, e),
        }
    }

    // POST /api/jobs/re-evaluate-all
    if m == "POST" && pathname == "/api/jobs/re-evaluate-all" {
        let jobs = state.db.get_jobs(&JobFilter::default());
        let total = jobs.len();
        let mut pass_count = 0usize;
        for j in jobs {
            if let Ok(updated) = score_and_store_job(&state, &j, false, false).await {
                if updated.get("filter_status").and_then(|v| v.as_str()).unwrap_or("PASS") == "PASS" {
                    pass_count += 1;
                }
            }
        }
        state.log_event(
            &format!("已按精筛规则与当前主简历重算全部 {} 条岗位（保留精选 {} 条，过滤杂岗 {} 条）", total, pass_count, total.saturating_sub(pass_count)),
            "info",
        );
        return ApiResponse::ok(json!({ "ok": true, "count": total, "passCount": pass_count, "state": build_state_payload(&state) }));
    }

    // POST /api/jobs/purge-filtered
    if m == "POST" && pathname == "/api/jobs/purge-filtered" {
        let removed = state.db.purge_filtered_jobs();
        state.log_event(&format!("已从本地库清理 {removed} 条已过滤杂岗"), "info");
        return ApiResponse::ok(json!({ "ok": true, "removed": removed, "state": build_state_payload(&state) }));
    }

    // POST /api/jobs/batch-favorite
    if m == "POST" && pathname == "/api/jobs/batch-favorite" {
        let ids: Vec<i64> = body
            .get("jobIds")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_i64()).collect())
            .unwrap_or_default();
        let is_fav = body.get("is_favorite").and_then(|v| v.as_bool()).unwrap_or(true);
        let Ok(updated) = state.db.batch_set_favorite(&ids, is_fav) else {
            return ApiResponse::err(404, "岗位不存在");
        };
        let fav_msg = if is_fav {
            format!("⭐ 已批量收藏 {updated} 个岗位")
        } else {
            format!("已取消收藏 {updated} 个岗位")
        };
        state.log_event(&fav_msg, "info");
        return ApiResponse::ok(json!({ "ok": true, "updated": updated, "state": build_state_payload(&state) }));
    }

    // POST /api/jobs/enrich-commute
    if m == "POST" && pathname == "/api/jobs/enrich-commute" {
        let settings = state.db.get_settings();
        let home_address = body
            .get("home_address")
            .and_then(|v| v.as_str())
            .or_else(|| settings.get("home_address").map(|s| s.as_str()))
            .unwrap_or("")
            .trim();
        let eff_home_city = body["home_city"].as_str()
                .or_else(|| settings.get("home_city").map(String::as_str)).unwrap_or("").trim();
        let force = body.get("force").and_then(|v| v.as_bool()).unwrap_or(false);
        let all = state.db.get_jobs(&JobFilter::default());
        let candidates: Vec<Value> = if let Some(arr) = body.get("jobIds").and_then(|v| v.as_array()) {
            let id_set: HashSet<i64> = arr.iter().filter_map(|x| x.as_i64()).collect();
            all.into_iter().filter(|j| id_set.contains(&j["id"].as_i64().unwrap_or(0))).collect()
        } else {
            all.into_iter()
                .filter(|j| {
                    j.get("filter_status").and_then(|v| v.as_str()).unwrap_or("PASS") == "PASS"
                        && (force
                            || j.pointer("/commute/status").and_then(|v| v.as_str()) != Some("DONE")
                            || j.pointer("/commute/home_city").and_then(Value::as_str) != Some(commute_city(eff_home_city).as_str())
                            || j.pointer("/commute/home_address").and_then(|v| v.as_str()) != Some(home_address))
                })
                .collect()
        };
        let mut skipped = 0;
        let mut local = Vec::new();
        for job in candidates {
            if let Some(reason) = commute_skip(eff_home_city, &job) {
                let mut patch = Map::new();
                patch.insert("commute".into(), reason);
                if let Err(e) = state.db.update_job_fields(job["id"].as_i64().unwrap_or(0), &patch) {
                    return ApiResponse::err(500, e);
                }
                skipped += 1;
            } else {
                local.push(job);
            }
        }
        let candidates = local;
        if candidates.is_empty() {
            return ApiResponse::ok(json!({ "ok": true, "updated": 0, "skipped":skipped, "state": build_state_payload(&state) }));
        }
        let commute_mode = body
            .get("commuteMode")
            .and_then(|v| v.as_str())
            .or_else(|| settings.get("commute_mode").map(|s| s.as_str()))
            .unwrap_or("transit");
        let commute_mode = match commute_mode {
            "bike" => "bike",
            "drive" => "drive",
            _ => "transit",
        };
        let mode_label = match commute_mode {
            "bike" => "骑行",
            "drive" => "驾车",
            _ => "地铁/公交",
        };
        let amap_key = body
            .get("amap_api_key")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty() && s.trim() != "******")
            .or_else(|| settings.get("amap_api_key").map(|s| s.as_str()))
            .unwrap_or("")
            .trim();
        if home_address.is_empty() {
                return ApiResponse::err(400, "请先填写居住地址");
            }
        if amap_key.is_empty() {
            return ApiResponse::err_payload(
                400,
                json!({
                    "ok": false,
                    "requires_amap_key": true,
                    "error": "请在偏好设置填写高德 Web 服务 Key、居住城市和通勤起点。"
                }),
            );
        }
        let batch_slice: Vec<Value> = candidates.into_iter().take(40).collect();
        state.log_event(
            &format!("正在使用高德官方 API 批量测算{mode_label}通勤（{} 个岗位）...", batch_slice.len()),
            "info",
        );
        let enriched = match calc_amap_commute_for_jobs(amap_key, home_address, eff_home_city, commute_mode, &batch_slice).await {
            Ok((_home_resolved, list)) => list,
            Err(e) => return ApiResponse::err(502, e),
        };
        for item in &enriched {
            let jid = item.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
            let mut patch = Map::new();
            if let Some(wa) = item.get("work_address").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                patch.insert("work_address".into(), json!(wa));
            }
            if let Some(lng) = item.get("longitude").and_then(|v| v.as_f64()) {
                patch.insert("longitude".into(), json!(lng));
            }
            if let Some(lat) = item.get("latitude").and_then(|v| v.as_f64()) {
                patch.insert("latitude".into(), json!(lat));
            }
            patch.insert("commute".into(), item.get("commute").cloned().unwrap_or(json!({})));
            let _ = state.db.update_job_fields(jid, &patch);
        }
        return ApiResponse::ok(json!({ "ok": true, "updated": enriched.len(), "skipped":skipped, "provider": "amap", "state": build_state_payload(&state) }));
    }

    // Platform & Sync Event routes
    if m == "GET" && pathname == "/api/platforms/status" {
        return ApiResponse::ok(json!({
            "ok": true,
            "platform_defs": PLATFORM_DEFS.iter().map(|d| json!({ "platform": d.platform, "label": d.label, "short_label": d.short_label })).collect::<Vec<_>>(),
            "platforms": state.db.get_platform_sync_states(),
            "unnotified_events": state.db.list_sync_events_filtered(true, None, 50),
        }));
    }

    if m == "POST" {
        if let Some(caps) = Regex::new(r"^/api/platforms/([a-z0-9_-]+)/clear-breaker$").unwrap().captures(&pathname.to_lowercase()) {
            let plat = &caps[1];
            state.db.clear_platform_breaker(plat);
            state.log_event(&format!("已手动解除【{}】今日熔断", platform_label(plat)), "info");
            return ApiResponse::ok(json!({
                "ok": true,
                "platform": plat,
                "platforms_status": state.db.get_platform_sync_states(),
                "state": build_state_payload(&state),
            }));
        }
    }

    if m == "GET" && matches!(pathname.as_str(),"/api/email-summary/status"|"/api/email-notify/status") {
        return ApiResponse::ok(crate::email_summary::status_payload(&state.db));
    }

    if m == "GET" && pathname == "/api/sync-events" {
        let unnotified_only = query_params.get("unnotified").map(|s| s == "1" || s == "true").unwrap_or(false);
        let plat = query_params.get("platform").map(|s| s.as_str());
        let limit = query_params.get("limit").and_then(|s| s.parse::<usize>().ok()).unwrap_or(100);
        return ApiResponse::ok(json!({
            "ok": true,
            "events": state.db.list_sync_events_filtered(unnotified_only, plat, limit),
        }));
    }

    if m == "POST" && pathname == "/api/sync-events/ack" {
        let ids: Vec<i64> = if body.get("all").and_then(|v| v.as_bool()).unwrap_or(false) {
            state.db.list_sync_events_filtered(true, None, 200)
                .into_iter()
                .filter_map(|e| e.get("id").and_then(|v| v.as_i64()))
                .collect()
        } else {
            body.get("eventIds")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().filter_map(|x| x.as_i64()).collect())
                .unwrap_or_default()
        };
        let acked = state.db.ack_sync_events(&ids);
        return ApiResponse::ok(json!({
            "ok": true,
            "acked": acked,
            "unnotified_events": state.db.list_sync_events_filtered(true, None, 50),
        }));
    }

    if m == "POST" && pathname == "/api/deliveries/sync-platforms" {
        let raw_mode = body.get("mode").and_then(|v| v.as_str()).unwrap_or("interactive");
        let (mode, sync_mode) = match raw_mode {
            "scheduled" => ("scheduled", "incremental"),
            "full_history" => ("interactive", "full_history"),
            "incremental" => ("interactive", "incremental"),
            _ => ("interactive", "incremental"),
        };
        let sync_mode = body
            .get("syncMode")
            .and_then(|v| v.as_str())
            .filter(|m| matches!(*m, "incremental" | "full_history"))
            .unwrap_or(sync_mode);
        let platforms: Vec<String> = body
            .get("platforms")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
            .unwrap_or_default();
        let target_profile_id = state.db.active_profile_id();
        let skip_broken = body.get("skipBroken").and_then(|v| v.as_bool()).unwrap_or(true);
        let mut res = crate::platform_sync::sync_platforms_for_request(
            &state.db,
            &state.slots,
            &platforms,
            mode,
            sync_mode,
            Some(&target_profile_id),
            skip_broken,
            &body,
            |l| state.log_event(l, "info"),
        )
        .await;
        res["sync_mode"] = json!(sync_mode);
        if state.is_desktop_mode() && sync_mode != "full_history" {
            let new_events = res
                .get("new_events")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            crate::email_summary::trigger_after_sync(state.db.clone(), &new_events);
        }
        if !body.get("lightweight").and_then(|v| v.as_bool()).unwrap_or(false) {
            res["state"] = build_state_payload(&state);
        }
        return ApiResponse::ok(res);
    }

    if m == "POST" && pathname == "/api/deliveries/sync-boss" {
        let pid = body
            .get("profileId")
            .and_then(|v| v.as_str())
            .map(String::from)
            .unwrap_or_else(|| get_active_profile_id(&state.db));
        let settings = state.db.get_settings();
        let mode = body
            .get("mode")
            .and_then(|v| v.as_str())
            .or_else(|| settings.get("reply_sync_mode").map(|s| s.as_str()))
            .unwrap_or("incremental");
        let mode = if mode == "full" { "full" } else { "incremental" };
        return match sync_boss_chats_once(&state, &pid, mode).await {
            Ok(mut result) => {
                let now = now_iso();
                if matches!(result["status"].as_str(),Some("VERIFICATION_REQUIRED"|"AUTH_EXPIRED")) {
                    let summary = "同步触发 Boss 安全验证，已暂停等待人工处理";
                    if let Err(e) = state.db.save_reply_summary(&now, summary) { return ApiResponse::err(500, e); }
                    state.emit_event("verify-required", result.clone());
                    result["state"] = build_state_payload(&state);
                    return ApiResponse::accepted(result);
                }
                let summary = format!(
                    "{}：抓取 {} 个会话，新增匹配 {}，更新 {}，新回复事件 {}",
                    if mode == "full" { "全量同步" } else { "增量同步" },
                    result.get("fetchedCount").and_then(|v| v.as_u64()).unwrap_or(0),
                    result.get("syncedCount").and_then(|v| v.as_u64()).unwrap_or(0),
                    result.get("updatedCount").and_then(|v| v.as_u64()).unwrap_or(0),
                    result.get("newEventsCount").and_then(|v| v.as_u64()).unwrap_or(0),
                );
                if let Err(e) = state.db.save_reply_summary(&now, &summary) { return ApiResponse::err(500, e); }
                result["state"] = build_state_payload(&state);
                state.emit_event("state-updated", json!({ "reason": "reply-sync", "summary": summary }));
                ApiResponse::ok(result)
            }
            Err(e) => {
                let now_err = now_iso();
                let summary = format!("同步失败：{e}");
                if let Err(err) = state.db.save_reply_summary(&now_err, &summary) { return ApiResponse::err(500, err); }
                ApiResponse::err(500, e)
            }
        };
    }

    if pathname == "/api/deliveries/repair-chat-times" && m == "POST" {
        let dry_run = body.get("dryRun").and_then(Value::as_bool).unwrap_or(true);
        return match state.db.repair_chat_message_times_with_options(dry_run) {
            Ok(mut res) => {
                if !dry_run {
                    state.emit_event("state-updated", json!({ "reason": "repair-chat-times" }));
                    res["state"] = build_state_payload(&state);
                }
                ApiResponse::ok(res)
            }
            Err(e) => ApiResponse::err(500, e),
        };
    }

    // Single Job Routes: /api/jobs/:id/...
    if let Some(caps) = Regex::new(r"^/api/jobs/(\d+)$").unwrap().captures(&pathname) {
        let id: i64 = caps[1].parse().unwrap_or(0);
        if m == "GET" {
            let Some(job) = state.db.get_job_by_id(id) else {
                return ApiResponse::err(404, "岗位不存在");
            };
            return ApiResponse::ok(hydrate_job_detail(&state, job));
        }
        if m == "PATCH" {
            let Some(job) = state.db.get_job_by_id(id) else {
                return ApiResponse::err(404, "岗位不存在");
            };
            let mut patch = body.as_object().cloned().unwrap_or_default();
            if patch.get("status").is_none() {
                if let Some(bs) = patch.get("boss_stage").and_then(|v| v.as_str()) {
                    if bs == "INTERVIEW" {
                        patch.insert("status".into(), json!("INTERVIEW"));
                    } else if bs == "NOT_INTERESTED" {
                        patch.insert("status".into(), json!("REJECTED"));
                    }
                }
            }
            let updated = state.db.update_job_fields(id, &patch).ok().flatten().unwrap_or(job.clone());
            if let Some(new_st) = body.get("status").and_then(|v| v.as_str()) {
                if matches!(new_st, "DELIVERED" | "REPLIED" | "INTERVIEW") {
                    let has_log = state
                        .db
                        .list_delivery_logs(300)
                        .iter()
                        .any(|l| l.get("job_id").and_then(|v| v.as_i64()) == Some(id) && matches!(l.get("status").and_then(|v| v.as_str()), Some("DELIVERED" | "SENT")));
                    if !has_log {
                        let pid = get_active_profile_id(&state.db);
                        let img_st = updated.pointer("/tailored_resume/image_delivery").and_then(|v| v.as_str()).unwrap_or("NONE");
                        let _ = state.db.insert_delivery_log(&json!({
                            "job_id": id,
                            "company_name": updated["company_name"],
                            "job_title": updated["job_title"],
                            "track_key": "A",
                            "profile_id": pid,
                            "action": "MANUAL_SYNC",
                            "greeting_text": updated.get("custom_greeting").and_then(|v| v.as_str()).unwrap_or(""),
                            "text_sent": true,
                            "image_sent": img_st == "SENT",
                            "image_status": img_st,
                            "status": "DELIVERED",
                            "detail": format!("手动确认已沟通（状态：{new_st}）"),
                        }));
                    }
                }
            }
            if body.get("lightweight").and_then(|v| v.as_bool()).unwrap_or(false) {
                return ApiResponse::ok(json!({ "ok": true, "job": updated }));
            }
            return ApiResponse::ok(json!({ "ok": true, "job": updated, "state": build_state_payload(&state) }));
        }
        if m == "DELETE" {
            if state.db.delete_job(id) {
                return ApiResponse::ok(json!({ "ok": true, "state": build_state_payload(&state) }));
            }
            return ApiResponse::err(404, "岗位不存在");
        }
    }

    if m == "POST" {
        if let Some(caps) = Regex::new(r"^/api/jobs/(\d+)/commute$").unwrap().captures(&pathname) {
            let id: i64 = caps[1].parse().unwrap_or(0);
            let Some(job) = state.db.get_job_by_id(id) else {
                return ApiResponse::err(404, "岗位不存在");
            };
            let settings = state.db.get_settings();
            let home_address = body.get("home_address").and_then(|v| v.as_str())
                .or_else(|| settings.get("home_address").map(|s| s.as_str()))
                .unwrap_or("").trim();
            let eff_city = body["home_city"].as_str()
                .or_else(|| settings.get("home_city").map(String::as_str)).unwrap_or("").trim();
            let commute_mode = body
                .get("commuteMode")
                .and_then(|v| v.as_str())
                .or_else(|| settings.get("commute_mode").map(|s| s.as_str()))
                .unwrap_or("transit");
            let commute_mode = match commute_mode {
                "bike" => "bike",
                "drive" => "drive",
                _ => "transit",
            };
            let amap_key = body
                .get("amap_api_key")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty() && s.trim() != "******")
                .or_else(|| settings.get("amap_api_key").map(|s| s.as_str()))
                .unwrap_or("")
                .trim();
            let needs_route = commute_skip(eff_city, &job).is_none();
            if needs_route && home_address.is_empty() {
                return ApiResponse::err(400, "请先填写居住地址");
            }
            if needs_route && amap_key.is_empty() {
                return ApiResponse::err_payload(
                    400,
                    json!({
                        "ok": false,
                        "requires_amap_key": true,
                        "error": "请在偏好设置填写高德 Web 服务 Key、居住城市和通勤起点。"
                    }),
                );
            }
            let enriched = match calc_amap_commute_for_jobs(amap_key, home_address, eff_city, commute_mode, std::slice::from_ref(&job)).await {
                Ok((_home_resolved, list)) => list,
                Err(e) => return ApiResponse::err(502, e),
            };
            if let Some(item) = enriched.first() {
                let mut patch = Map::new();
                if let Some(wa) = item.get("work_address").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    patch.insert("work_address".into(), json!(wa));
                }
                if let Some(lng) = item.get("longitude").and_then(|v| v.as_f64()) {
                    patch.insert("longitude".into(), json!(lng));
                }
                if let Some(lat) = item.get("latitude").and_then(|v| v.as_f64()) {
                    patch.insert("latitude".into(), json!(lat));
                }
                patch.insert("commute".into(), item.get("commute").cloned().unwrap_or(json!({})));
                let _ = state.db.update_job_fields(id, &patch);
            }
            let hydrated = state.db.get_job_by_id(id).map(|j| hydrate_job_detail(&state, j));
            return ApiResponse::ok(json!({ "ok": true, "provider": if needs_route { "amap" } else { "none" }, "job": hydrated, "state": build_state_payload(&state) }));
        }

        if let Some(caps) = Regex::new(r"^/api/jobs/(\d+)/override-filter$").unwrap().captures(&pathname) {
            let id: i64 = caps[1].parse().unwrap_or(0);
            let Some(job) = state.db.get_job_by_id(id) else {
                return ApiResponse::err(404, "岗位不存在");
            };
            let next_st = if body.get("filter_status").and_then(|v| v.as_str()) == Some("FILTERED") {
                "FILTERED"
            } else {
                "PASS"
            };
            let next_reason = if next_st == "PASS" {
                "人工放行"
            } else {
                body.get("filter_reason").and_then(|v| v.as_str()).unwrap_or("手动标记为杂岗过滤")
            };
            let mut patch = Map::new();
            patch.insert("filter_status".into(), json!(next_st));
            patch.insert("filter_reason".into(), json!(next_reason));
            let updated = state.db.update_job_fields(id, &patch).ok().flatten().unwrap_or(job.clone());
            if next_st == "PASS" {
                let _ = score_and_store_job(&state, &updated, false, false).await;
            }
            return ApiResponse::ok(json!({ "ok": true, "job": state.db.get_job_by_id(id), "state": build_state_payload(&state) }));
        }

        if let Some(caps) = Regex::new(r"^/api/jobs/(\d+)/intel$").unwrap().captures(&pathname) {
            let id: i64 = caps[1].parse().unwrap_or(0);
            let Some(job) = state.db.get_job_by_id(id) else {
                return ApiResponse::err(404, "岗位不存在");
            };
            let cname = job.get("company_name").and_then(|v| v.as_str()).unwrap_or("");
            let settings = state.db.get_settings();
            let custom_bin = settings.get("ego_browser_path").map(|s| s.as_str()).unwrap_or("");
            let pid = get_active_profile_id(&state.db);
            let prev_report = job
                .pointer("/intel_json/company_report")
                .filter(|r| r.get("generated_by").and_then(|v| v.as_str()) == Some("llm"))
                .cloned();
            let intel_map = search_companies_intel_via_ego(&state.slots, custom_bin, &[cname.to_string()], &pid, |l| state.log_event(l, "info")).await;
            let mut next_intel = intel_map
                .get(cname)
                .cloned()
                .unwrap_or_else(|| make_search_intel_placeholder(cname));
            if let Some(rep) = prev_report {
                next_intel["company_report"] = rep;
            }
            let _ = state.db.upsert_company_intel(&next_intel);
            let mut patch = Map::new();
            patch.insert("intel_json".into(), next_intel.clone());
            if let Some(sum) = next_intel.get("summary").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                patch.insert("intel_summary".into(), json!(sum));
            }
            let updated = state.db.update_job_fields(id, &patch).ok().flatten().unwrap_or(job);
            return ApiResponse::ok(json!({ "ok": true, "job": hydrate_job_detail(&state, updated), "state": build_state_payload(&state) }));
        }

        if let Some(caps) = Regex::new(r"^/api/jobs/(\d+)/ai-enrich$").unwrap().captures(&pathname) {
            let id: i64 = caps[1].parse().unwrap_or(0);
            let Some(job) = state.db.get_job_by_id(id) else {
                return ApiResponse::err(404, "岗位不存在");
            };
            let settings = state.db.get_settings();
            if !is_llm_configured(&settings) {
                return ApiResponse::err_payload(
                    400,
                    json!({
                        "ok": false,
                        "requires_llm": true,
                        "error": "请先在设置中配置 AI 模型"
                    }),
                );
            }
            let run_web_search = body
                .get("runWebSearch")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let force_intel_refresh = body
                .get("forceIntelRefresh")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let scope = normalize_ai_scope(body.get("scope").and_then(|v| v.as_str()));
            return match enrich_stored_job(&state, &job, run_web_search, force_intel_refresh, scope, body.get("stylePrompt").and_then(Value::as_str)).await {
                Ok(updated) => ApiResponse::ok(json!({
                    "ok": true,
                    "scope": scope,
                    "job": updated,
                    "state": build_state_payload(&state)
                })),
                Err(e) => ApiResponse::err(502, e),
            };
        }

        if let Some(caps) = Regex::new(r"^/api/jobs/(\d+)/evaluate$").unwrap().captures(&pathname) {
            let id: i64 = caps[1].parse().unwrap_or(0);
            let Some(job) = state.db.get_job_by_id(id) else {
                return ApiResponse::err(404, "岗位不存在");
            };
            let use_llm = body.get("useLlm").and_then(|v| v.as_bool()).unwrap_or(true);
            let updated = score_and_store_job(&state, &job, false, use_llm).await.unwrap_or(job);
            return ApiResponse::ok(json!({ "ok": true, "job": hydrate_job_detail(&state, updated), "state": build_state_payload(&state) }));
        }

        if let Some(caps) = Regex::new(r"^/api/jobs/(\d+)/open-chrome$").unwrap().captures(&pathname) {
            let id: i64 = caps[1].parse().unwrap_or(0);
            let Some(job) = state.db.get_job_by_id(id) else {
                return ApiResponse::err(404, "岗位不存在");
            };
            let jurl = job.get("job_url").and_then(|v| v.as_str()).unwrap_or("");
            let target_url = if jurl.starts_with("http://") || jurl.starts_with("https://") {
                jurl.to_string()
            } else {
                let q = format!(
                    "{} {}",
                    job.get("company_name").and_then(|v| v.as_str()).unwrap_or(""),
                    job.get("job_title").and_then(|v| v.as_str()).unwrap_or("")
                );
                format!("https://www.zhipin.com/web/geek/jobs?query={}", url::form_urlencoded::byte_serialize(q.trim().as_bytes()).collect::<String>())
            };
            match open_url_in_google_chrome(&target_url) {
                Ok(mut res) => {
                    res["ok"] = json!(true);
                    return ApiResponse::ok(res);
                }
                Err(e) => return ApiResponse::err(500, e),
            }
        }

        if let Some(caps) = Regex::new(r"^/api/jobs/(\d+)/open$").unwrap().captures(&pathname) {
            let id: i64 = caps[1].parse().unwrap_or(0);
            let Some(job) = state.db.get_job_by_id(id) else {
                return ApiResponse::err(404, "岗位不存在");
            };
            let pid = body.get("profileId").and_then(|v| v.as_str()).map(String::from).unwrap_or_else(|| get_active_profile_id(&state.db));
            let settings = state.db.get_settings();
            let custom_bin = settings.get("ego_browser_path").map(|s| s.as_str()).unwrap_or("");
            let open_mode = body.get("mode").and_then(Value::as_str).unwrap_or("job");
            if open_mode == "chat" && job.get("platform").and_then(Value::as_str).unwrap_or("boss") == "boss" {
                let jurl_tmp = job.get("job_url").and_then(Value::as_str).unwrap_or("").to_string();
                let target_ext = if !jurl_tmp.is_empty() { extract_boss_encrypt_job_id(&jurl_tmp) } else { job.get("external_id").and_then(Value::as_str).unwrap_or("").to_string() };
                let run_res = run_ego_script_in_slot(
                    &state.slots,
                    &pid,
                    &format!("在 Ego 打开 Boss 会话 ({})", job["company_name"].as_str().unwrap_or("")),
                    "INTERACTIVE",
                    custom_bin,
                    OPEN_BOSS_CHAT_JS,
                    json!({
                        "profileId": pid,
                        "externalId": target_ext,
                        "companyName": job["company_name"],
                        "jobTitle": job["job_title"],
                        "recruiterName": job["recruiter_name"],
                    }),
                    50,
                    |l| state.log_event(l, "info"),
                ).await;
                let Ok((combined, _, _)) = run_res else {
                    return ApiResponse::err(500, run_res.unwrap_err());
                };
                let parsed = parse_marked_json(&combined).unwrap_or_else(|_| json!({"status":"UNKNOWN"}));
                if parsed["status"] == "VERIFICATION_REQUIRED" {
                    focus_ego_main_window();
                    return ApiResponse::ok(json!({"ok": false, "status": "VERIFICATION_REQUIRED", "open": parsed, "state": build_state_payload(&state)}));
                }
                let fetched: Vec<Value> = parsed.get("messages").and_then(Value::as_array).cloned().unwrap_or_default();
                let mut saved_job = job.clone();
                let prev: Vec<Value> = job.get("chat_messages").and_then(Value::as_array).cloned().unwrap_or_default();
                let merged = crate::platform_sync::merge_chat_messages(&prev, &fetched);
                if !fetched.is_empty() || merged != prev {
                    let has_hr = merged.iter().any(|m| m.get("sender").and_then(Value::as_str) == Some("HR"));
                    let cur_st = job.get("status").and_then(Value::as_str).unwrap_or("NEW");
                    let next_st = if has_hr && matches!(cur_st, "NEW" | "PREPARED" | "DELIVERED") { Some("REPLIED") } else { None };
                    saved_job = state.db.update_job_chat_snapshot(id, &json!(merged), job["boss_unread_count"].as_i64().unwrap_or(0), "", next_st).ok().flatten().unwrap_or(job);
                }
                focus_ego_main_window();
                state.emit_event("state-updated", json!({"reason":"open-boss-chat","job_id":id}));
                return ApiResponse::ok(json!({
                    "ok": true, "open": parsed, "job": saved_job, "messages": saved_job.get("chat_messages").cloned().unwrap_or(json!([])),
                    "state": build_state_payload(&state)
                }));
            }
            let jurl = job.get("job_url").and_then(|v| v.as_str()).unwrap_or("");
            let target_url = if jurl.starts_with("http://") || jurl.starts_with("https://") {
                jurl.to_string()
            } else {
                let q = format!("{} {}", job.get("company_name").and_then(|v| v.as_str()).unwrap_or(""), job.get("job_title").and_then(|v| v.as_str()).unwrap_or(""));
                format!("https://www.zhipin.com/web/geek/jobs?query={}", url::form_urlencoded::byte_serialize(q.trim().as_bytes()).collect::<String>())
            };
            match run_ego_script_in_slot(
                &state.slots,
                &pid,
                &format!("打开岗位页 ({pid})"),
                "INTERACTIVE",
                custom_bin,
                OPEN_BOSS_JOB_JS,
                json!({ "profileId": pid, "targetUrl": target_url }),
                45,
                |l| state.log_event(l, "info"),
            ).await {
                Ok((combined, _, _)) => {
                    let parsed = parse_marked_json(&combined).unwrap_or_else(|_| json!({ "status": "HANDOFF" }));
                    return ApiResponse::ok(json!({ "ok": true, "open": parsed, "state": build_state_payload(&state) }));
                }
                Err(e) => return ApiResponse::err(500, e),
            }
        }

        if m == "POST" && pathname == "/api/ego/focus-active" {
            focus_ego_main_window();
            return ApiResponse::ok(json!({ "ok": true }));
        }

        if let Some(caps) = Regex::new(r"^/api/jobs/(\d+)/pdf$").unwrap().captures(&pathname) {
            let id: i64 = caps[1].parse().unwrap_or(0);
            let Some(job) = state.db.get_job_by_id(id) else {
                return ApiResponse::err(404, "岗位不存在");
            };
            let resume = state.db.get_primary_resume();
            let settings = state.db.get_settings();
            let custom_bin = settings.get("ego_browser_path").map(|s| s.as_str()).unwrap_or("");
            let pid = get_active_profile_id(&state.db);
            let cname = job.get("company_name").and_then(|v| v.as_str()).unwrap_or("company");
            let safe_cname: String = cname.chars().map(|c| if "\\/:*?\"<>| ".contains(c) { '_' } else { c }).take(32).collect();
            let filename = format!("resume-{id}-{safe_cname}.pdf");
            let out_pdf = state.db.pdf_dir.join(&filename);
            match run_ego_script_in_slot(
                &state.slots,
                "RENDER",
                "导出定制简历 PDF",
                "INTERACTIVE",
                custom_bin,
                RENDER_RESUME_PDF_JS,
                json!({
                    "profileId": pid,
                    "outputPath": out_pdf.to_string_lossy().to_string(),
                    "resumePrintHtml": RESUME_PRINT_HTML,
                    "printData": { "job": job, "resume": resume },
                }),
                45,
                |l| state.log_event(l, "info"),
            ).await {
                Ok((combined, _, _)) => {
                    let parsed = parse_marked_json(&combined).unwrap_or_else(|_| json!({}));
                    let pdf_b64 = fs::read(&out_pdf).map(|b| BASE64.encode(&b)).unwrap_or_default();
                    return ApiResponse::ok(json!({
                        "ok": true,
                        "filename": filename,
                        "path": out_pdf.to_string_lossy().to_string(),
                        "bytes": parsed.get("bytes").and_then(|v| v.as_u64()).unwrap_or(0),
                        "pdfBase64": pdf_b64,
                    }));
                }
                Err(e) => return ApiResponse::err(500, e),
            }
        }

        if let Some(caps) = Regex::new(r"^/api/jobs/(\d+)/sync-chat$").unwrap().captures(&pathname) {
            let id: i64 = caps[1].parse().unwrap_or(0);
            let Some(job) = state.db.get_job_by_id(id) else {
                return ApiResponse::err(404, "岗位不存在");
            };
            if job.get("account_profile_id").and_then(Value::as_str)
                != Some(get_active_profile_id(&state.db).as_str())
            {
                return ApiResponse::err(404, "岗位不存在");
            }
            let platform = job.get("platform").and_then(Value::as_str).unwrap_or("boss").to_string();
            let Some(script) = crate::platform_sync::sync_script(&platform) else {
                return ApiResponse::err(400, "该平台不支持单会话深度同步");
            };
            let pid = job["account_profile_id"].as_str().unwrap().to_string();
            if body["profileId"].as_str().map(str::trim).is_some_and(|p| !p.is_empty() && p != pid) {
                return ApiResponse::err(403, "会话账号与岗位账号不一致");
            }
            let settings = state.db.get_settings();
            let custom_bin = settings.get("ego_browser_path").map(|s| s.as_str()).unwrap_or("");
            let last_cursor = state
                .db
                .get_platform_sync_states_for_profile(&pid)
                .into_iter()
                .find(|s| s.get("platform").and_then(Value::as_str) == Some(platform.as_str()))
                .and_then(|s| s.get("last_cursor").cloned())
                .unwrap_or_else(|| json!({}));
            let company = job.get("company_name").and_then(Value::as_str).unwrap_or("");
            let title = job.get("job_title").and_then(Value::as_str).unwrap_or("");
            let mut args = crate::platform_sync::single_chat_args(&job, &pid, &last_cursor, &body);
            if platform == "nowcoder" {
                if let Some(url) = settings.get("nowcoder_deliver_url") {
                    args["deliverUrl"] = json!(url);
                }
            }
            let scope = if platform == "boss" { pid.clone() } else { format!("{platform}:{pid}") };
            let run_res = run_ego_script_in_slot(
                &state.slots,
                &scope,
                &format!("单会话深度同步「{company} · {title}」"),
                "INTERACTIVE",
                custom_bin,
                script,
                args,
                120,
                |l| state.log_event(l, "info"),
            )
            .await;
            let Ok((combined, timed_out, aborted)) = run_res else {
                return ApiResponse::err(500, run_res.unwrap_err());
            };
            if timed_out || aborted {
                return ApiResponse::err(504, "单会话深度同步超时或已取消");
            }
            let Ok(parsed) = parse_marked_json(&combined) else {
                return ApiResponse::err(502, "单会话同步未返回有效结果");
            };
            let Some(parsed_status) = parsed["status"].as_str() else {
                return ApiResponse::err(502, "单会话同步缺少状态");
            };
            if pid != get_active_profile_id(&state.db) {
                return ApiResponse::err(409, "同步期间账号已切换");
            }
            let Some(job) = state.db.get_job_by_id(id).filter(|j| j["account_profile_id"] == pid) else {
                return ApiResponse::err(404, "岗位不存在");
            };
            if parsed_status != "OK" {
                if matches!(parsed_status, "VERIFICATION_REQUIRED" | "AUTH_EXPIRED") {
                    crate::auto_greet::trip_platform(&state, &platform, parsed_status);
                }
                let mut out = parsed;
                out["ok"] = json!(false);
                out["platform"] = json!(platform);
                out["job_id"] = json!(id);
                out["contextComplete"] = json!(false);
                out["chat_messages"] = job["chat_messages"].clone();
                out["messages"] = job["chat_messages"].clone();
                return ApiResponse::accepted(out);
            }
            let (incoming, complete) = crate::platform_sync::single_chat_messages(&job, &parsed);
            let prev_msgs = job
                .get("chat_messages")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let merged = crate::platform_sync::merge_chat_messages(&prev_msgs, &incoming);
            let has_hr = merged
                .iter()
                .any(|m| m.get("sender").and_then(Value::as_str) == Some("HR"));
            let cur_status = job.get("status").and_then(Value::as_str).unwrap_or("NEW");
            let next_status = if has_hr && !crate::platform_sync::is_message_center(&job)
                && matches!(cur_status, "NEW" | "PREPARED" | "DELIVERED") {
                Some("REPLIED")
            } else {
                None
            };
            let last_cursor_updated = crate::platform_sync::merge_cursor_state(&last_cursor, &parsed);
            let updated_job = if merged == prev_msgs {
                job
            } else {
                let unread = if complete { 0 } else { job["boss_unread_count"].as_i64().unwrap_or(0) };
                match state.db.update_job_chat_snapshot(id, &json!(merged), unread, "", next_status) {
                    Ok(Some(saved)) => saved,
                    Ok(None) => return ApiResponse::err(404, "岗位不存在"),
                    Err(e) => return ApiResponse::err(500, e),
                }
            };
            if let Err(e) = state.db.update_platform_sync_state_for(
                &pid, &platform, &json!({"last_sync_at":now_iso(), "last_cursor":last_cursor_updated}),
            ) {
                return ApiResponse::err(500, e);
            }
            state.emit_event(
                "state-updated",
                json!({"reason":"single-chat-sync","job_id":id,"platform":platform}),
            );
            return ApiResponse::ok(json!({
                "ok": true,
                "status": parsed_status,
                "platform": platform,
                "job_id": id,
                "profileId": pid,
                "fetched_count": incoming.len(),
                "merged_count": merged.len(),
                "contextComplete": complete,
                "historyComplete": last_cursor_updated["historyComplete"],
                "hasMore": last_cursor_updated["hasMore"],
                "warnings": parsed["warnings"],
                "chat_messages": merged,
                "messages": merged,
                "last_cursor": last_cursor_updated,
                "job": updated_job,
                "state": build_state_payload(&state),
            }));
        }

        if let Some(caps) = Regex::new(r"^/api/jobs/(\d+)/chat/sync$").unwrap().captures(&pathname) {
            let id: i64 = caps[1].parse().unwrap_or(0);
            let Some(job) = state.db.get_job_by_id(id) else {
                return ApiResponse::err(404, "岗位不存在");
            };
            let settings = state.db.get_settings();
            let skip_advice = body.get("skipAdvice").and_then(Value::as_bool).unwrap_or(false);
            let custom_bin = settings.get("ego_browser_path").map(|s| s.as_str()).unwrap_or("");
            let pid = body.get("profileId").and_then(|v| v.as_str()).map(String::from).unwrap_or_else(|| get_active_profile_id(&state.db));
            let resume = state.db.get_primary_resume();
            let run_res = run_ego_script_in_slot(
                &state.slots,
                &pid,
                &format!("拉取 Boss 对话内容 ({})", job["company_name"].as_str().unwrap_or("")),
                "INTERACTIVE",
                custom_bin,
                FETCH_CHAT_MSGS_JS,
                json!({
                    "profileId": pid,
                    "companyName": job["company_name"],
                    "jobTitle": job["job_title"],
                    "externalId": job["external_id"],
                    "recruiterName": job["recruiter_name"],
                    "fast": true,
                }),
                75,
                |l| state.log_event(l, "info"),
            ).await;
            let Ok((combined, _, _)) = run_res else {
                return ApiResponse::err(500, run_res.unwrap_err());
            };
            let chat_res = parse_marked_json(&combined).unwrap_or_else(|_| json!({ "status": "OK", "messages": [] }));
            if chat_res.get("status").and_then(|v| v.as_str()) == Some("VERIFICATION_REQUIRED") {
                let mut out = chat_res;
                out["state"] = build_state_payload(&state);
                return ApiResponse::accepted(out);
            }
            let prev_msgs: Vec<Value> = job.get("chat_messages").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            let fetched: Vec<Value> = chat_res.get("messages").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            if chat_res["contextComplete"] != true {
                // History completeness gates AI drafting, but visible fresh bubbles must still update the UI/DB.
                let merged = crate::platform_sync::merge_chat_messages(&prev_msgs, &fetched);
                let has_hr = merged.iter().any(|m| m.get("sender").and_then(Value::as_str) == Some("HR"));
                let cur_st = job.get("status").and_then(Value::as_str).unwrap_or("NEW");
                let next_st = if has_hr && matches!(cur_st, "NEW" | "PREPARED" | "DELIVERED") { Some("REPLIED") } else { None };
                let saved_job = if !fetched.is_empty() || merged != prev_msgs {
                    state.db.update_job_chat_snapshot(id, &json!(merged), job["boss_unread_count"].as_i64().unwrap_or(0), "", next_st)
                        .ok().flatten().unwrap_or_else(|| job.clone())
                } else { job.clone() };
                state.emit_event("state-updated", json!({"reason":"single-chat-sync","job_id":id,"platform":"boss"}));
                return ApiResponse::ok(json!({
                    "ok": false, "chatStatus":"CHECK_HISTORY", "contextComplete":false,
                    "visibleVerified": chat_res["visibleVerified"] == true,
                    "truncated":true, "autoReplyAllowed":false, "reason":chat_res["reason"],
                    "message":"已更新当前可见对话；完整历史未确认，暂不生成回复草稿。",
                    "messages":merged, "chat_messages":merged, "job":saved_job, "canSendImage": chat_res["canSendImage"],
                    "state":build_state_payload(&state)
                }));
            }
            let msgs: Vec<Value> = if fetched.is_empty() { prev_msgs.clone() } else { fetched };
            let has_hr = msgs.iter().any(|m| m.get("sender").and_then(|v| v.as_str()) == Some("HR"));
            let jstatus = job.get("status").and_then(|v| v.as_str()).unwrap_or("NEW");
            let next_st = if has_hr && matches!(jstatus, "NEW" | "PREPARED" | "DELIVERED") { Some("REPLIED") } else { None };
            let msgs = crate::platform_sync::merge_chat_messages(&prev_msgs, &msgs);
            let updated_job = state.db.update_job_chat_snapshot(id, &json!(msgs), 0, "", next_st).ok().flatten().unwrap_or(job);
            let advice_started = std::time::Instant::now();
            let mut settings = settings;
            if let Some(style) = body.get("stylePrompt").and_then(Value::as_str) {
                settings.insert("followup_reply_prompt".into(), style.into());
            }
            let mut advice = json!(null);
            if !skip_advice {
                advice = generate_contextual_replies(&updated_job, &resume, &msgs, &settings, body.get("customHint").and_then(|v| v.as_str()).unwrap_or("")).await;
                let last_hr_text = msgs
                    .iter()
                    .rev()
                    .find(|x| x.get("sender").and_then(|v| v.as_str()) == Some("HR"))
                    .and_then(|x| x.get("text").and_then(|v| v.as_str()))
                    .unwrap_or("")
                    .trim()
                    .chars()
                    .take(48)
                    .collect::<String>();
                if advice.get("used_llm").and_then(|v| v.as_bool()) == Some(true) {
                    if let Some(obj) = advice.as_object_mut() {
                        obj.insert("elapsed_ms".into(), json!(advice_started.elapsed().as_millis() as i64));
                        obj.insert("generated_at".into(), json!(now_iso()));
                        if !last_hr_text.is_empty() {
                            obj.insert("based_on_hr_msg".into(), json!(last_hr_text));
                        }
                    }
                }
            }
            return ApiResponse::ok(json!({
                "ok": true,
                "contextComplete": true, "truncated": false, "autoReplyAllowed": false,
                "chatStatus": chat_res.get("status").cloned().unwrap_or(json!("OK")),
                "message": chat_res.get("message").cloned().unwrap_or(json!("")),
                "messages": msgs,
                "chat_messages": msgs,
                "job": updated_job,
                "canSendImage": chat_res.get("canSendImage").and_then(|v| v.as_bool()).unwrap_or(false),
                "advice": advice,
                "state": build_state_payload(&state),
            }));
        }

        if let Some(caps) = Regex::new(r"^/api/jobs/(\d+)/chat/suggest$").unwrap().captures(&pathname) {
            let id: i64 = caps[1].parse().unwrap_or(0);
            let Some(job) = state.db.get_job_by_id(id) else {
                return ApiResponse::err(404, "岗位不存在");
            };
            let settings = state.db.get_settings();
            let resume = state.db.get_primary_resume();
            let msgs = body
                .get("messages")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_else(|| job.get("chat_messages").and_then(|v| v.as_array()).cloned().unwrap_or_default());
            let advice_started = std::time::Instant::now();
            let mut settings = settings;
            if let Some(style) = body.get("stylePrompt").and_then(Value::as_str) {
                settings.insert("followup_reply_prompt".into(), style.into());
            }
            let scenario = body.get("scenario").and_then(Value::as_str).unwrap_or("");
            let mut advice = if scenario == "yesterday_unread" {
                crate::unread_followup::generate_yesterday_unread_followup(&job, &resume, &msgs, &settings).await
            } else {
                generate_contextual_replies(&job, &resume, &msgs, &settings, body.get("customHint").and_then(|v| v.as_str()).unwrap_or("")).await
            };
            let last_hr_text = msgs
                .iter()
                .rev()
                .find(|x| x.get("sender").and_then(|v| v.as_str()) == Some("HR"))
                .and_then(|x| x.get("text").and_then(|v| v.as_str()))
                .unwrap_or("")
                .trim()
                .chars()
                .take(48)
                .collect::<String>();
            if advice.get("used_llm").and_then(|v| v.as_bool()) == Some(true) {
                if let Some(obj) = advice.as_object_mut() {
                    obj.insert("elapsed_ms".into(), json!(advice_started.elapsed().as_millis() as i64));
                    obj.insert("generated_at".into(), json!(now_iso()));
                    if !last_hr_text.is_empty() {
                        obj.insert("based_on_hr_msg".into(), json!(last_hr_text));
                    }
                }
            }
            return ApiResponse::ok(json!({ "ok": true, "advice": advice }));
        }

        if let Some(caps) = Regex::new(r"^/api/jobs/(\d+)/unread-followup/send$").unwrap().captures(&pathname) {
            let id: i64 = caps[1].parse().unwrap_or(0);
            let Some(job) = state.db.get_job_by_id(id) else {
                return ApiResponse::err(404, "岗位不存在");
            };
            if body.get("confirmed").and_then(Value::as_bool) != Some(true) {
                return ApiResponse::err_payload(
                    400,
                    json!({
                        "ok": false,
                        "code": "CONFIRMATION_REQUIRED",
                        "error": "发送昨日未读跟进前必须由本人明确确认",
                    }),
                );
            }
            let reply_text = body.get("replyText").and_then(Value::as_str).unwrap_or("").trim();
            if reply_text.is_empty() {
                return ApiResponse::err_payload(
                    400,
                    json!({
                        "ok": false,
                        "code": "EMPTY_REPLY_TEXT",
                        "error": "请先输入或生成跟进内容",
                    }),
                );
            }
            if reply_text.chars().count() > 300 {
                return ApiResponse::err_payload(
                    400,
                    json!({
                        "ok": false,
                        "code": "REPLY_TOO_LONG",
                        "error": "跟进内容过长，请控制在 300 字以内",
                    }),
                );
            }
            let pid = body
                .get("profileId")
                .and_then(Value::as_str)
                .map(String::from)
                .unwrap_or_else(|| get_active_profile_id(&state.db));
            if state.db.get_tracks().iter().any(|t| t["profile_id"] == pid && t["breaker_active"] == true) {
                return ApiResponse::err_payload(
                    429,
                    json!({
                        "ok": false,
                        "code": "BREAKER_ACTIVE",
                        "error": "当前账号处于风控熔断状态，已暂停跟进发送",
                    }),
                );
            }
            let now_utc_ms = body
                .get("nowUtcMs")
                .and_then(Value::as_i64)
                .unwrap_or_else(|| chrono::Utc::now().timestamp_millis());
            let platform = job.get("platform").and_then(Value::as_str).unwrap_or("boss");
            let locks = state.db.load_unread_followup_locks(&pid, platform);
            let pre_eval = crate::unread_followup::evaluate_yesterday_unread(&job, &locks, now_utc_ms);
            if pre_eval.get("eligible").and_then(Value::as_bool) != Some(true) {
                let code = if pre_eval.get("locked").and_then(Value::as_bool) == Some(true) {
                    "LOCKED_UNKNOWN"
                } else if pre_eval.get("followedUp").and_then(Value::as_bool) == Some(true) {
                    "ALREADY_FOLLOWED_UP"
                } else {
                    "FOLLOWUP_NO_LONGER_ELIGIBLE"
                };
                return ApiResponse::err_payload(
                    409,
                    json!({
                        "ok": false,
                        "code": code,
                        "reason": pre_eval["reason"],
                        "eval": pre_eval,
                        "error": "该会话当前不符合昨日未读跟进条件或已锁定",
                        "state": build_state_payload(&state),
                    }),
                );
            }

            let thread_key = pre_eval["threadKey"].as_str().unwrap_or("").to_string();
            let recruiter_key = pre_eval["recruiterKey"].as_str().unwrap_or("").to_string();
            let mut claim_req = crate::unread_followup::ClaimFollowupRequest::new(
                &pid,
                platform,
                &thread_key,
                &recruiter_key,
            );
            claim_req.job_id = Some(id);
            claim_req.receipt_before = pre_eval["receipt"].as_str().unwrap_or("未读").to_string();
            claim_req.draft_text = reply_text.to_string();

            let ledger_id = match state.db.claim_unread_followup(&claim_req) {
                Ok(lid) => lid,
                Err(conflict) => {
                    return ApiResponse::err_payload(
                        409,
                        json!({
                            "ok": false,
                            "code": conflict.code(),
                            "error": format!("防重拦截（{}）：该会话或招聘者已跟进或处于锁定状态", conflict.code()),
                            "state": build_state_payload(&state),
                        }),
                    );
                }
            };

            let settings = state.db.get_settings();
            let custom_bin = settings.get("ego_browser_path").map(|s| s.as_str()).unwrap_or("");
            let recheck_run = run_ego_script_in_slot(
                &state.slots,
                &pid,
                &format!("发送前复核昨日未读状态 ({})", job["company_name"].as_str().unwrap_or("")),
                "INTERACTIVE",
                custom_bin,
                FETCH_CHAT_MSGS_JS,
                json!({
                    "profileId": pid,
                    "companyName": job["company_name"],
                    "jobTitle": job["job_title"],
                    "externalId": job["external_id"],
                    "recruiterName": job["recruiter_name"],
                    "fast": true,
                }),
                75,
                |l| state.log_event(l, "info"),
            )
            .await;

            let Ok((recheck_out, _, _)) = recheck_run else {
                let err_msg = recheck_run.unwrap_err();
                let _ = state.db.mark_unread_followup_cancelled(ledger_id, &format!("recheck_error:{err_msg}"));
                return ApiResponse::err_payload(
                    500,
                    json!({
                        "ok": false,
                        "code": "RECHECK_FAILED",
                        "error": format!("发送前复核失败，未发送：{err_msg}"),
                        "state": build_state_payload(&state),
                    }),
                );
            };
            let chat_res = parse_marked_json(&recheck_out).unwrap_or_else(|_| json!({ "status": "FAILED", "messages": [] }));
            if chat_res.get("status").and_then(Value::as_str) == Some("VERIFICATION_REQUIRED") {
                let _ = state.db.mark_unread_followup_unknown(ledger_id, "recheck_verification_required");
                let mut out = chat_res;
                out["ok"] = json!(false);
                out["code"] = json!("FOLLOWUP_RISK_STOPPED");
                out["locked"] = json!(true);
                out["state"] = build_state_payload(&state);
                state.emit_event("verification", out.clone());
                return ApiResponse::accepted(out);
            }
            let prev_msgs = job.get("chat_messages").and_then(Value::as_array).cloned().unwrap_or_default();
            let fetched = chat_res.get("messages").and_then(Value::as_array).cloned().unwrap_or_default();
            let merged = crate::platform_sync::merge_chat_messages(&prev_msgs, &fetched);
            let has_hr = merged.iter().any(|m| m.get("sender").and_then(Value::as_str) == Some("HR"));
            let cur_st = job.get("status").and_then(Value::as_str).unwrap_or("NEW");
            let next_st = if has_hr && matches!(cur_st, "NEW" | "PREPARED" | "DELIVERED") { Some("REPLIED") } else { None };
            let refreshed_job = state
                .db
                .update_job_chat_snapshot(id, &json!(merged), job["boss_unread_count"].as_i64().unwrap_or(0), "", next_st)
                .ok()
                .flatten()
                .unwrap_or_else(|| {
                    let mut cloned = job.clone();
                    cloned["chat_messages"] = json!(merged);
                    cloned
                });

            let empty_locks = crate::unread_followup::UnreadFollowupLockView::default();
            let post_eval = crate::unread_followup::evaluate_yesterday_unread(&refreshed_job, &empty_locks, now_utc_ms);
            if chat_res["contextComplete"] != true || post_eval.get("eligible").and_then(Value::as_bool) != Some(true) {
                let reason = if chat_res["contextComplete"] != true {
                    "RECHECK_INCOMPLETE"
                } else {
                    post_eval["reason"].as_str().unwrap_or("NOT_ELIGIBLE")
                };
                let _ = state.db.mark_unread_followup_cancelled(ledger_id, reason);
                return ApiResponse::err_payload(
                    409,
                    json!({
                        "ok": false,
                        "code": "FOLLOWUP_NO_LONGER_ELIGIBLE",
                        "reason": reason,
                        "eval": post_eval,
                        "messages": merged,
                        "job": refreshed_job,
                        "error": "发送前复核发现对方已读、已回复或会话状态变化，已取消发送并移出昨日未读",
                        "state": build_state_payload(&state),
                    }),
                );
            }

            let expected_snapshot = canonical_boss_chat_snapshot(Some(&json!(merged))).unwrap_or_default();
            let send_run = run_ego_script_in_slot(
                &state.slots,
                &pid,
                &format!("发送昨日未读跟进 ({})", refreshed_job["company_name"].as_str().unwrap_or("")),
                "INTERACTIVE",
                custom_bin,
                SEND_BOSS_REPLY_JS,
                json!({
                    "profileId": pid,
                    "companyName": refreshed_job["company_name"],
                    "jobTitle": refreshed_job["job_title"],
                    "externalId": refreshed_job["external_id"],
                    "replyText": reply_text,
                    "hasImage": false,
                    "normalizedImagePath": "",
                    "expectedMessages": expected_snapshot,
                }),
                80,
                |l| state.log_event(l, "info"),
            )
            .await;

            let Ok((send_out, _, _)) = send_run else {
                let err_msg = send_run.unwrap_err();
                let _ = state.db.mark_unread_followup_unknown(ledger_id, &format!("send_error:{err_msg}"));
                return ApiResponse::err_payload(
                    409,
                    json!({
                        "ok": false,
                        "code": "FOLLOWUP_RESULT_UNKNOWN_LOCKED",
                        "locked": true,
                        "error": format!("发送结果未知，已锁定该会话防止重复发送：{err_msg}"),
                        "state": build_state_payload(&state),
                    }),
                );
            };
            let send_res = parse_marked_json(&send_out).unwrap_or_else(|_| json!({ "status": "UNKNOWN" }));
            let status_str = send_res.get("status").and_then(Value::as_str).unwrap_or("");
            if status_str == "CHECK_HISTORY" {
                let _ = state.db.mark_unread_followup_cancelled(ledger_id, "send_check_history");
                return ApiResponse::err_payload(
                    409,
                    json!({
                        "ok": false,
                        "code": "FOLLOWUP_NO_LONGER_ELIGIBLE",
                        "error": "发送时会话记录发生变化，已停止发送，请重新核对",
                        "delivery": send_res,
                        "state": build_state_payload(&state),
                    }),
                );
            }
            if status_str == "VERIFICATION_REQUIRED" {
                let _ = state.db.mark_unread_followup_unknown(ledger_id, "send_verification_required");
                let mut out = send_res;
                out["ok"] = json!(false);
                out["code"] = json!("FOLLOWUP_RESULT_UNKNOWN_LOCKED");
                out["locked"] = json!(true);
                out["state"] = build_state_payload(&state);
                state.emit_event("verification", out.clone());
                return ApiResponse::accepted(out);
            }
            let txt_sent = send_res.get("textSent").and_then(Value::as_bool).unwrap_or(false);
            if !txt_sent {
                let _ = state.db.mark_unread_followup_unknown(
                    ledger_id,
                    send_res.get("message").and_then(Value::as_str).unwrap_or("unknown_receipt"),
                );
                return ApiResponse::err_payload(
                    409,
                    json!({
                        "ok": false,
                        "code": "FOLLOWUP_RESULT_UNKNOWN_LOCKED",
                        "locked": true,
                        "delivery": send_res,
                        "error": "未获得明确发送回执，已锁定停发，请人工核实原会话，不会自动重试",
                        "state": build_state_payload(&state),
                    }),
                );
            }

            let receipt_after = send_res.get("receipt").and_then(Value::as_str).unwrap_or("送达");
            let _ = state.db.mark_unread_followup_sent(ledger_id, receipt_after, "sent_ok");
            let now_ms = chrono::Utc::now().timestamp_millis().max(0);
            let now_local = chrono::Local::now();
            let fetched_iso = now_iso();
            let mut new_msg = json!({
                "sender": "ME",
                "time": now_ms.to_string(),
                "text": reply_text,
                "kind": "text",
                "receipt": receipt_after,
                "is_unread_followup": true,
            });
            crate::chat_time::normalize_message_time(&mut new_msg, now_local, &fetched_iso);
            let final_msgs = crate::platform_sync::merge_chat_messages(&merged, &[new_msg]);
            let mut patch = Map::new();
            patch.insert("chat_messages".into(), json!(final_msgs));
            let updated_job = state.db.update_job_fields(id, &patch).ok().flatten().unwrap_or(refreshed_job);

            return ApiResponse::ok(json!({
                "ok": true,
                "ledgerId": ledger_id,
                "ledgerStatus": "SENT",
                "delivery": send_res,
                "messages": final_msgs,
                "job": updated_job,
                "state": build_state_payload(&state),
            }));
        }

        if let Some(caps) = Regex::new(r"^/api/jobs/(\d+)/chat/send$").unwrap().captures(&pathname) {
            let id: i64 = caps[1].parse().unwrap_or(0);
            let Some(job) = state.db.get_job_by_id(id) else {
                return ApiResponse::err(404, "岗位不存在");
            };
            if job["platform"]!="boss"{return ApiResponse::err(409,"请使用对应平台的已有会话入口")}
            let reply_text = body.get("replyText").and_then(|v| v.as_str()).unwrap_or("").trim();
            let send_img = body.get("sendImageResume").and_then(|v| v.as_bool()).unwrap_or(false);
            if reply_text.is_empty() && !send_img {
                return ApiResponse::err(400, "请先输入回复内容或勾选发送图片简历");
            }
            let expected_snapshot = match canonical_boss_chat_snapshot(body.get("expectedMessages")) {
                Ok(v) => v,
                Err(_) => {
                    return ApiResponse::err_payload(
                        409,
                        json!({
                            "error": "聊天记录不完整或缺少发送前快照，请重新同步会话后再发送",
                            "code": "CHAT_HISTORY_INCOMPLETE",
                            "status": "CHECK_HISTORY",
                            "needResync": true,
                        }),
                    )
                }
            };
            let job_snapshot = match canonical_boss_chat_snapshot(job.get("chat_messages")) {
                Ok(v) => v,
                Err(_) => {
                    return ApiResponse::err_payload(
                        409,
                        json!({
                            "error": "本地聊天记录不完整，请重新同步会话后再发送",
                            "code": "CHAT_HISTORY_INCOMPLETE",
                            "status": "CHECK_HISTORY",
                            "needResync": true,
                        }),
                    )
                }
            };
            if expected_snapshot != job_snapshot {
                return ApiResponse::err_payload(
                    409,
                    json!({
                        "error": "聊天记录已变化，请重新同步会话后再发送",
                        "code": "CHAT_HISTORY_CHANGED",
                        "status": "CHECK_HISTORY",
                        "needResync": true,
                    }),
                );
            }
            let settings = state.db.get_settings();
            let custom_bin = settings.get("ego_browser_path").map(|s| s.as_str()).unwrap_or("");
            let pid = body.get("profileId").and_then(|v| v.as_str()).map(String::from).unwrap_or_else(|| get_active_profile_id(&state.db));
            if state.db.get_tracks().iter().any(|t|t["profile_id"]==pid && t["breaker_active"]==true){
                return ApiResponse::err(429,"账号熔断中");
            }
            if !reply_text.is_empty() && job["chat_messages"].as_array().is_some_and(|items|items.iter().any(|m|m["sender"]=="ME" && m["text"]==reply_text)){
                return ApiResponse::err(409,"已有同文回复，请核对历史");
            }
            let img_meta = state.db.get_resume_image_meta();
            let img_exists = img_meta.get("exists").and_then(|v| v.as_bool()).unwrap_or(false);
            let img_path = img_meta.get("filePath").and_then(|v| v.as_str()).unwrap_or("").replace('\\', "/");

            let run_res = run_ego_script_in_slot(
                &state.slots,
                &pid,
                &format!("发送连续回复 ({})", job["company_name"].as_str().unwrap_or("")),
                "INTERACTIVE",
                custom_bin,
                SEND_BOSS_REPLY_JS,
                json!({
                    "profileId": pid,
                    "companyName": job["company_name"],
                    "jobTitle": job["job_title"],
                    "externalId": job["external_id"],
                    "replyText": reply_text,
                    "hasImage": send_img && img_exists,
                    "normalizedImagePath": img_path,
                    "expectedMessages": expected_snapshot,
                }),
                80,
                |l| state.log_event(l, "info"),
            ).await;
            let Ok((combined, _, _)) = run_res else {
                return ApiResponse::err(500, run_res.unwrap_err());
            };
            let send_res = parse_marked_json(&combined).unwrap_or_else(|_| json!({ "status": "FAILED" }));
            if send_res.get("status").and_then(|v| v.as_str()) == Some("CHECK_HISTORY") {
                let msg = send_res
                    .get("message")
                    .and_then(|v| v.as_str())
                    .unwrap_or("聊天记录已变化或不完整，请重新同步会话后再发送");
                let reason = send_res.get("reason").and_then(|v| v.as_str()).unwrap_or("");
                let code = if reason.contains("INCOMPLETE") {
                    "CHAT_HISTORY_INCOMPLETE"
                } else {
                    "CHAT_HISTORY_CHANGED"
                };
                return ApiResponse::err_payload(
                    409,
                    json!({
                        "error": msg,
                        "code": code,
                        "status": "CHECK_HISTORY",
                        "needResync": true,
                        "delivery": send_res,
                    }),
                );
            }
            if send_res.get("status").and_then(|v| v.as_str()) == Some("VERIFICATION_REQUIRED") {
                let mut out = send_res;
                out["state"] = build_state_payload(&state);
                state.emit_event("verification", out.clone());
                return ApiResponse::accepted(out);
            }

            let mut prev_msgs = job.get("chat_messages").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            let base_ms = chrono::Utc::now().timestamp_millis().max(0);
            let now_local = chrono::Local::now();
            let fetched_iso = now_iso();
            let img_sent = send_res.get("imageSent").and_then(|v| v.as_bool()).unwrap_or(false);
            let txt_sent = send_res.get("textSent").and_then(|v| v.as_bool()).unwrap_or(false);
            if !img_sent && !txt_sent {
                return ApiResponse::accepted(json!({"ok":false,"delivery":send_res,"status":"STOPPED"}));
            }
            let mut out_rows: Vec<Value> = Vec::new();
            if img_sent {
                let mut m = json!({ "sender": "ME", "time": base_ms.to_string(), "kind": "image", "text": "[图片简历]", "imageUrl": "/api/resume-image" });
                crate::chat_time::normalize_message_time(&mut m, now_local, &fetched_iso);
                out_rows.push(m);
            }
            if txt_sent && !reply_text.is_empty() {
                let mut m = json!({ "sender": "ME", "time": (base_ms + 1).to_string(), "text": reply_text });
                crate::chat_time::normalize_message_time(&mut m, now_local, &fetched_iso);
                out_rows.push(m);
            }
            if !out_rows.is_empty() {
                prev_msgs = crate::platform_sync::merge_chat_messages(&prev_msgs, &out_rows);
            }
            let mut tr = job.get("tailored_resume").cloned().unwrap_or(json!({}));
            let next_img_state = if img_sent {
                "SENT".to_string()
            } else {
                tr.get("image_delivery").and_then(|v| v.as_str()).unwrap_or("NONE").to_string()
            };
            tr["image_delivery"] = json!(next_img_state);

            let mut patch = Map::new();
            patch.insert("assigned_profile_id".into(), json!(pid));
            patch.insert("chat_messages".into(), json!(prev_msgs));
            if matches!(job.get("status").and_then(|v| v.as_str()), Some("NEW" | "PREPARED")) {
                patch.insert("status".into(), json!("DELIVERED"));
            }
            patch.insert("tailored_resume".into(), tr);
            let updated_job = state.db.update_job_fields(id, &patch).ok().flatten().unwrap_or(job.clone());
            let _ = state.db.insert_delivery_log(&json!({
                "job_id": id,
                "company_name": updated_job["company_name"],
                "job_title": updated_job["job_title"],
                "track_key": "A",
                "profile_id": pid,
                "action": "FOLLOWUP_REPLY",
                "greeting_text": reply_text,
                "text_sent": txt_sent,
                "image_sent": img_sent,
                "image_status": next_img_state,
                "status": if txt_sent || img_sent { "DELIVERED" } else { "PREPARED" },
                "detail": send_res.get("message").and_then(|v| v.as_str()).unwrap_or("已发送连续跟进回复"),
            }));
            if (!reply_text.is_empty() && !txt_sent) || (send_img && !img_sent) {
                return ApiResponse::accepted(json!({"ok":false,"delivery":send_res,"status":"PARTIAL"}));
            }
            let resume = state.db.get_primary_resume();
            let advice = generate_contextual_replies(&updated_job, &resume, &prev_msgs, &settings, "").await;
            return ApiResponse::ok(json!({
                "ok": true,
                "delivery": send_res,
                "messages": prev_msgs,
                "advice": advice,
                "job": updated_job,
                "state": build_state_payload(&state),
            }));
        }

        if let Some(caps) = Regex::new(r"^/api/jobs/(\d+)/official-contact$").unwrap().captures(&pathname) {
            let id: i64 = caps[1].parse().unwrap_or(0);
            let Some(job) = state.db.get_job_by_id(id) else {
                return ApiResponse::err(404, "岗位不存在");
            };
            let cname = job.get("company_name").and_then(|v| v.as_str()).unwrap_or("").trim();
            let jtitle = job.get("job_title").and_then(|v| v.as_str()).unwrap_or("").trim();
            let settings = state.db.get_settings();
            let custom_bin = settings.get("ego_browser_path").map(|s| s.as_str()).unwrap_or("");
            let pid = get_active_profile_id(&state.db);
            let run_res = run_ego_script_in_slot(
                &state.slots,
                &format!("official-search:{id}"),
                &format!("检索「{cname}」官网招聘与邮箱"),
                "INTERACTIVE",
                custom_bin,
                SEARCH_OFFICIAL_CONTACT_JS,
                json!({
                    "profileId": pid,
                    "companyName": cname,
                    "jobTitle": jtitle,
                }),
                45,
                |l| state.log_event(l, "info"),
            ).await;
            let Ok((combined, _, _)) = run_res else {
                return ApiResponse::err(500, run_res.unwrap_err());
            };
            let res = parse_marked_json(&combined).unwrap_or_else(|_| json!({ "officialUrls": [], "emails": [] }));
            let emails = res.get("emails").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            let official_urls = res.get("officialUrls").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            let primary_email = emails.first().and_then(|v| v.as_str()).unwrap_or("");
            let resume = state.db.get_primary_resume();
            let cand_name = resume.get("candidate_name").and_then(|v| v.as_str()).unwrap_or("").trim();
            let greeting = job.get("custom_greeting").and_then(|v| v.as_str()).unwrap_or("").trim();
            let subject = if cand_name.is_empty() {
                format!("应聘【{jtitle}】")
            } else {
                format!("应聘【{jtitle}】-{cand_name}")
            };
            let mail_body = if greeting.is_empty() {
                format!("您好，我在招聘渠道看到贵司「{jtitle}」岗位非常匹配，随信附上简历，期待沟通。")
            } else {
                greeting.to_string()
            };
            let mailto_url = if primary_email.is_empty() {
                String::new()
            } else {
                format!(
                    "mailto:{}?subject={}&body={}",
                    primary_email,
                    url::form_urlencoded::byte_serialize(subject.as_bytes()).collect::<String>(),
                    url::form_urlencoded::byte_serialize(mail_body.as_bytes()).collect::<String>()
                )
            };
            return ApiResponse::ok(json!({
                "ok": true,
                "companyName": cname,
                "jobTitle": jtitle,
                "officialUrls": official_urls,
                "emails": emails,
                "primaryEmail": primary_email,
                "searchUrl": res.get("searchUrl").and_then(|v| v.as_str()).unwrap_or(""),
                "subject": subject,
                "mailBody": mail_body,
                "mailtoUrl": mailto_url,
                "blocked": res.get("blocked").and_then(|v| v.as_bool()).unwrap_or(false),
            }));
        }

        if let Some(caps) = Regex::new(r"^/api/jobs/(\d+)/deliver$").unwrap().captures(&pathname) {
            let id: i64 = caps[1].parse().unwrap_or(0);
            let Some(initial_job) = state.db.get_job_by_id(id) else {
                return ApiResponse::err(404, "岗位不存在");
            };
            let initial_cname = initial_job
                .get("company_name")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let body_hr_key = body
                .get("hrId")
                .or_else(|| body.get("hr_id"))
                .and_then(|v| v.as_str())
                .map(crate::auto_greet::hr_key_hash)
                .unwrap_or_default();
            let _delivery_claim = match crate::auto_greet::try_claim_delivery(
                id,
                initial_cname,
                &body_hr_key,
                "manual",
            ) {
                Ok(claim) => claim,
                Err(msg) => {
                    return ApiResponse::err_payload(
                        409,
                        json!({ "code": "GREETING_IN_PROGRESS", "error": msg }),
                    );
                }
            };
            let _delivery_guard = crate::auto_greet::acquire_delivery_lock().await;
            let Some(job) = state.db.get_job_by_id(id) else {
                return ApiResponse::err(404, "岗位不存在");
            };
            let cname = job.get("company_name").and_then(|v| v.as_str()).unwrap_or("");
            let jtitle = job.get("job_title").and_then(|v| v.as_str()).unwrap_or("");
            if let Some(bl) = state.db.check_blacklisted(cname) {
                if !body.get("ignoreBlacklist").and_then(|v| v.as_bool()).unwrap_or(false) {
                    let reason = bl.get("reason").and_then(|v| v.as_str()).unwrap_or("黑名单企业");
                    return ApiResponse::err(403, format!("黑名单拦截：公司「{cname}」在避坑黑名单中（{reason}）。"));
                }
            }
            let strict_batch = body.get("batchTarget").is_some();
            let continuation=&body["batchTarget"]["continuation"];
            let continuing=strict_batch && continuation.is_object() && body["chatGuard"].is_object() && job["platform"]=="boss";
            if strict_batch {
                let target = &body["batchTarget"];
                if ["company_name","job_title","job_url","platform"].iter().any(|k| target[*k]!=job[*k])
                    || job["status"]!=(if continuing {"PREPARED"}else{"NEW"}) || !body["profileId"].as_str().is_some_and(|v|!v.trim().is_empty()) {
                    return ApiResponse::err(409,"批次目标发生变化");
                }
            }
            let manual_mark = body.get("manualMark").and_then(|v| v.as_bool()).unwrap_or(false);
            let cur_plat = job.get("platform").and_then(|v| v.as_str()).unwrap_or("boss");
            let jstatus = job.get("status").and_then(|v| v.as_str()).unwrap_or("NEW");
            let tracks = state.db.get_tracks();
            let active_tr = tracks.first().cloned().unwrap_or_else(|| json!({ "track_key": "A", "profile_id": DEFAULT_PROFILE_ID, "daily_limit": DEFAULT_DAILY_LIMIT }));
            let pid = state.db.active_profile_id();
            let daily_limit = active_tr.get("daily_limit").and_then(|v| v.as_i64()).unwrap_or(DEFAULT_DAILY_LIMIT);

            if manual_mark {
                let mut patch = Map::new();
                patch.insert("assigned_profile_id".into(), json!(pid));
                if !matches!(jstatus, "REPLIED" | "INTERVIEW") {
                    patch.insert("status".into(), json!("DELIVERED"));
                }
                let stage_label = body.get("platformStage").and_then(|v| v.as_str()).unwrap_or(if cur_plat == "official" { "已网申" } else { "已投递" });
                patch.insert("platform_stage".into(), json!(stage_label));
                let _ = state.db.update_job_fields(id, &patch);
                let _ = state.db.insert_delivery_log(&json!({
                    "job_id": id,
                    "company_name": cname,
                    "job_title": jtitle,
                    "track_key": "A",
                    "profile_id": pid,
                    "platform": cur_plat,
                    "action": "MANUAL_DELIVER",
                    "greeting_text": body.get("greetingText").and_then(|v| v.as_str()).unwrap_or(""),
                    "hr_key": body_hr_key.as_str(),
                    "text_sent": true,
                    "image_sent": false,
                    "image_status": "NONE",
                    "status": "DELIVERED",
                    "detail": format!("已在【{}】手动标记为{}", platform_label(cur_plat), stage_label),
                }));
                state.log_event(&format!("✅ 已标记「{cname} · {jtitle}」为{stage_label}"), "info");
                return ApiResponse::ok(json!({
                    "ok": true,
                    "delivery": { "status": "SENT", "manualMark": true },
                    "job": state.db.get_job_by_id(id),
                    "state": build_state_payload(&state),
                }));
            }

            if strict_batch && cur_plat!="boss" && !state.db.get_platform_sync_states().iter().any(|s|s["platform"]==cur_plat && s["profile_id"]==pid) && pid!=DEFAULT_PROFILE_ID {
                return ApiResponse::err(409,"平台账号配置未核实");
            }
            if strict_batch && cur_plat=="boss" && active_tr["profile_id"]!=pid {
                return ApiResponse::err(409,"当前投递账号不匹配");
            }
            let breaker_active = if cur_plat == "boss" {
                state.db.get_platform_sync_states().iter().any(|s|s["platform"]=="boss" && s["breaker_active"]==true) ||
                active_tr.get("breaker_active").and_then(|v| v.as_bool()).unwrap_or(false)
            } else {
                state.db.get_platform_sync_states()
                    .iter()
                    .find(|s| s.get("platform").and_then(|v| v.as_str()) == Some(cur_plat))
                    .and_then(|s| s.get("breaker_active"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false)
            };
            if breaker_active && !body.get("overrideBreaker").and_then(|v| v.as_bool()).unwrap_or(false) {
                return ApiResponse::err(429, format!("🛡️ 当日防封熔断生效中：{} 今日曾触发验证，今日暂停发送！", platform_label(cur_plat)));
            }

            let only_send_image = body.get("onlySendImage").and_then(|v| v.as_bool()).unwrap_or(false);
            let force_repeat = body.get("forceRepeat").and_then(|v| v.as_bool()).unwrap_or(false);
            let history = state.db.get_company_delivery_history(cname);
            let history_class = |h: &Value| crate::history_guard::classify_log_value(h);
            let active_history: Vec<&Value> = history
                .iter()
                .filter(|h| history_class(h) == crate::history_guard::HistoryLogClass::RealAppliedOrContacted)
                .collect();
            let same_account_hit = active_history
                .iter()
                .find(|h| {
                    h.get("platform").and_then(|v| v.as_str()).unwrap_or("boss") == cur_plat
                        && h.get("profile_id").and_then(|v| v.as_str()).map(|s| s.is_empty() || s == pid).unwrap_or(true)
                });
            let cross_platform_hits: Vec<&&Value> = active_history
                .iter()
                .filter(|h| h.get("platform").and_then(|v| v.as_str()).unwrap_or("boss") != cur_plat)
                .collect();
            let already_this = matches!(jstatus, "DELIVERED" | "REPLIED" | "INTERVIEW")
                || same_account_hit.is_some();
            let continuation_log_id = continuation.get("logId").and_then(|v| v.as_i64());
            let pending_only = continuing && continuation_log_id.is_some_and(|log_id| {
                let matches_cont = history.iter().any(|l| {
                    l.get("id").and_then(|v| v.as_i64()) == Some(log_id)
                        && l.get("job_id").and_then(|v| v.as_i64()) == Some(id)
                        && l.get("profile_id").and_then(|v| v.as_str()) == Some(pid.as_str())
                        && l.get("status").and_then(|v| v.as_str()) == Some("PREPARED")
                        && l.get("action").and_then(|v| v.as_str()) == Some("AUTO_SEND")
                        && l.get("greeting_text") == body.get("greetingText")
                        && l.get("text_sent") == Some(&json!(false))
                        && l.get("image_sent") == Some(&json!(false))
                });
                let has_other_blocking = history.iter().any(|l| {
                    l.get("id").and_then(|v| v.as_i64()) != Some(log_id)
                        && matches!(
                            history_class(l),
                            crate::history_guard::HistoryLogClass::RealAppliedOrContacted
                                | crate::history_guard::HistoryLogClass::UnknownNeedsVerify
                        )
                });
                matches_cont && !has_other_blocking
            });
            let history_conflict = state.db.check_history_conflict(id, cname, &body_hr_key);
            if !only_send_image && !force_repeat && !pending_only {
                if let Some(conflict) = history_conflict.as_ref() {
                    if conflict.kind == crate::history_guard::HistoryConflictKind::UnknownNeedsVerify {
                        return ApiResponse::err_payload(409, json!({
                            "code": "UNKNOWN_RECEIPT_PENDING",
                            "error": format!("防重复拦截：上次发送结果未知，须核实，禁止直接重发；{}", conflict.message)
                        }));
                    }
                }
            }
            if (continuing && !pending_only) || (!only_send_image && !force_repeat && already_this && !pending_only) {
                return ApiResponse::err_payload(409, json!({
                    "code": "DUPLICATE_GREETING",
                    "error": format!("防重复拦截：该岗位/公司「{cname}」此前已由 {pid} 沟通过，已阻止重复发送！如需补发图片请点「补发图片简历」。")
                }));
            }
            if !only_send_image && !force_repeat && !cross_platform_hits.is_empty() {
                let plats: Vec<String> = cross_platform_hits
                    .iter()
                    .map(|h| platform_label(h.get("platform").and_then(|v| v.as_str()).unwrap_or("boss")).to_string())
                    .collect::<HashSet<_>>()
                    .into_iter()
                    .collect();
                return ApiResponse::err_payload(409, json!({
                    "code": "CROSS_PLATFORM_DUPLICATE",
                    "error": format!("跨平台防重复拦截：公司「{cname}」此前已在【{}】投递过，已阻止重复投递！", plats.join("、"))
                }));
            }
            if !only_send_image && !force_repeat && !pending_only {
                if let Some(conflict) = history_conflict.as_ref() {
                    if conflict.kind == crate::history_guard::HistoryConflictKind::RealAppliedOrContacted {
                        let error = if conflict.scope == "hr" {
                            "防重复拦截：同一 HR 已有历史沟通记录，已阻止重复发送！如需人工确认重复请显式确认。".to_string()
                        } else {
                            format!("防重复拦截：{}，已阻止重复发送！如需人工确认重复请显式确认。", conflict.message)
                        };
                        return ApiResponse::err_payload(409, json!({
                            "code": "DUPLICATE_GREETING",
                            "error": error
                        }));
                    }
                }
            }

            let today_by_plat = state.db.count_today_deliveries_by_platform(&pid);
            let plat_limits = state.db.get_platform_daily_limits();
            let plat_used = today_by_plat.get(cur_plat).copied().unwrap_or(0);
            let plat_limit = if cur_plat == "boss" {
                daily_limit
            } else {
                plat_limits.get(cur_plat).copied().unwrap_or_else(|| Database::default_platform_daily_limit(cur_plat))
            };
            if !only_send_image && plat_limit > 0 && plat_used >= plat_limit && !body.get("ignoreLimit").and_then(|v| v.as_bool()).unwrap_or(false) {
                return ApiResponse::err(429, format!("防封号保护：【{}】今日已投递 {plat_used}/{plat_limit} 次，已达安全上限。", platform_label(cur_plat)));
            }

            if matches!(cur_plat, "zhaopin" | "job51" | "nowcoder" | "liepin") {
                let (deliver_script, action_code, plat_cn) = match cur_plat {
                    "job51" => (DELIVER_JOB51_JS, "JOB51_APPLY", "51job"),
                    "nowcoder" => (DELIVER_NOWCODER_JS, "NOWCODER_APPLY", "牛客"),
                    "liepin" => (DELIVER_LIEPIN_JS, "LIEPIN_APPLY", "猎聘"),
                    _ => (DELIVER_ZHAOPIN_JS, "ZHAOPIN_APPLY", "智联"),
                };
                let settings = state.db.get_settings();
                let auto_send = body.get("autoSend").and_then(|v| v.as_bool()).unwrap_or_else(|| settings.get("deliver_auto_send").map(|s| s.as_str()) != Some("false"));
                let mut args = native_delivery_args(&job, &body, &pid, auto_send, state.is_desktop_mode());
                if cur_plat == "zhaopin"
                    && body.get("sendImageResume").and_then(Value::as_bool).unwrap_or(false)
                {
                    let meta = state.db.get_resume_image_meta();
                    let p = meta.get("filePath").and_then(Value::as_str).unwrap_or("").to_string();
                    if meta.get("exists").and_then(Value::as_bool).unwrap_or(false) && !p.is_empty() {
                        // Zhaopin image moderation rejects URLs/phone/email in image; use clean variant if generated.
                        let clean_variant = state.db.resume_dir(false).ok().map(|d| d.join("resume-image-zhaopin.png"));
                        if let Some(cv) = clean_variant.filter(|p| p.is_file()) {
                            args["sendImagePath"] = json!(cv.to_string_lossy());
                        } else {
                            args["sendImagePath"] = json!(p);
                        }
                    }
                }
                if auto_send && args["greetingText"] == ""
                    && body["templateStyle"].as_str().is_some_and(|s| !s.trim().is_empty())
                {
                    return ApiResponse::err(400, "该岗位没有可用的首招呼文案，未投递。请先生成或填写文案。");
                }
                let custom_bin = settings.get("ego_browser_path").map(|s| s.as_str()).unwrap_or("");
                let run_res = run_ego_script_in_slot(
                    &state.slots,
                    &format!("{cur_plat}:{pid}"),
                    &format!("{plat_cn}投递「{cname} · {jtitle}」"),
                    "INTERACTIVE",
                    custom_bin,
                    deliver_script,
                    args.clone(),
                    80,
                    |l| state.log_event(l, "info"),
                ).await;

                let Ok((combined, _, _)) = run_res else {
                    let err_msg = run_res.unwrap_err();
                    let _ = state.db.insert_delivery_log(&json!({
                        "job_id": id, "company_name": cname, "job_title": jtitle, "profile_id": pid,
                        "platform": cur_plat, "action": action_code, "status": "FAILED", "detail": err_msg.clone(),
                    }));
                    return ApiResponse::err(500, err_msg);
                };
                let d_res = parse_marked_json(&combined).unwrap_or_else(|_| json!({ "status": "PREPARED_HANDOFF" }));
                let d_status = d_res.get("status").and_then(|v| v.as_str()).unwrap_or("PREPARED_HANDOFF");
                let verified_apply = d_res["applied"]==true;
                if matches!(d_status,"VERIFICATION_REQUIRED"|"AUTH_EXPIRED") {
                    crate::auto_greet::trip_platform(&state,cur_plat,d_status);
                    state.emit_event("verification", d_res.clone());
                    if !verified_apply {
                        let mut out = d_res;
                        out["state"] = build_state_payload(&state);
                        return ApiResponse::accepted(out);
                    }
                }
                if let Err(e) = record_native_delivery(&state.db, &job, &args, action_code, &d_res) {
                    return ApiResponse::err(500, format!("投递记录保存失败，请人工核实，禁止重复投递。{e}"));
                }
                return ApiResponse::ok(json!({
                    "ok": true, "delivery": d_res, "job": state.db.get_job_by_id(id), "state": build_state_payload(&state),
                }));
            }

            let settings = state.db.get_settings();
            let greeting = body.get("greetingText").and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .or_else(|| body.get("templateStyle").and_then(|v| v.as_str()).map(|st| pick_greeting_by_template_style(&job, st)))
                .or_else(|| job.get("custom_greeting").and_then(|v| v.as_str()).map(String::from))
                .unwrap_or_default();
            let auto_send = body.get("autoSend").and_then(|v| v.as_bool()).unwrap_or_else(|| settings.get("deliver_auto_send").map(|s| s.as_str()) != Some("false"));
            let send_img = if only_send_image { true } else { body.get("sendImageResume").and_then(|v| v.as_bool()).unwrap_or_else(|| settings.get("deliver_send_image").map(|s| s.as_str()) != Some("false")) };
            let img_meta = state.db.get_resume_image_meta();
            let has_img = send_img && img_meta.get("exists").and_then(|v| v.as_bool()).unwrap_or(false);
            let img_path = img_meta.get("filePath").and_then(|v| v.as_str()).unwrap_or("").replace('\\', "/");
            if strict_batch && (!has_img || img_meta["image_file"] != "resume-image.png") {
                return ApiResponse::err(409, "批次图片不匹配");
            }

            let jurl = job.get("job_url").and_then(|v| v.as_str()).unwrap_or("");
            let target_url = if jurl.starts_with("http://") || jurl.starts_with("https://") {
                jurl.to_string()
            } else {
                format!("https://www.zhipin.com/web/geek/jobs?query={}", url::form_urlencoded::byte_serialize(format!("{cname} {jtitle}").trim().as_bytes()).collect::<String>())
            };
            let target_ext = extract_boss_encrypt_job_id(&target_url);
            let custom_bin = settings.get("ego_browser_path").map(|s| s.as_str()).unwrap_or("");

            let run_res = run_ego_script_in_slot(
                &state.slots,
                &pid,
                &format!("打招呼「{cname} · {jtitle}」({pid})"),
                "INTERACTIVE",
                custom_bin,
                DELIVER_BOSS_JS,
                json!({
                    "profileId": pid,
                    "targetUrl": target_url,
                    "greetingText": greeting,
                    "autoSend": auto_send,
                    "onlySendImage": only_send_image,
                    "strictBatch": strict_batch,
                    "chatGuard": body["chatGuard"],
                    "continuation": if continuing {continuation.clone()}else{Value::Null},
                    "allowAlreadyContacted": force_repeat,
                    "hasImage": has_img,
                    "normalizedImagePath": img_path,
                    "targetChatMeta": { "externalId": target_ext, "companyName": cname, "jobTitle": jtitle },
                }),
                125,
                |l| state.log_event(l, "info"),
            ).await;

            let Ok((combined, _, _)) = run_res else {
                let err_msg = run_res.unwrap_err();
                let _ = state.db.insert_delivery_log(&json!({
                    "job_id": id,
                    "company_name": cname,
                    "job_title": jtitle,
                    "profile_id": pid,
                    "action": "GREET",
                    "greeting_text": greeting,
                    "status": "FAILED",
                    "detail": err_msg.clone(),
                }));
                return ApiResponse::err(500, err_msg);
            };

            let d_res = parse_marked_json(&combined).unwrap_or_else(|_| json!({ "status": "PREPARED_HANDOFF" }));
            let d_status = d_res.get("status").and_then(|v| v.as_str()).unwrap_or("PREPARED_HANDOFF");
            if d_status == "VERIFICATION_REQUIRED" {
                state.db.set_track_breaker(&pid, "打招呼/发送简历时触发安全验证");
                state.emit_event("verification", d_res.clone());
                let mut out = d_res;
                out["state"] = build_state_payload(&state);
                return ApiResponse::accepted(out);
            }

            let text_sent = d_res.get("textSent").and_then(|v| v.as_bool()).unwrap_or(false);
            let image_sent = d_res.get("imageSent").and_then(|v| v.as_bool()).unwrap_or(false);
            let text_only_fallback = d_status == "SENT_TEXT_IMAGE_FAILED"
                && !image_sent
                && text_sent
                && d_res["imageDegraded"] == true
                && matches!(
                    d_res["imageFailureReason"].as_str(),
                    Some("IMAGE_SEND_FAILED" | "IMAGE_RECEIPT_TIMEOUT")
                );
            let is_sent = matches!(d_status, "SENT" | "SENT_WITH_IMAGE" | "SENT_TEXT_PENDING_IMAGE" | "ALREADY_CONTACTED_ON_BOSS")
                || text_only_fallback;
            let next_img_delivery = if image_sent {
                "SENT"
            } else if text_only_fallback {
                "FAILED"
            } else if d_status == "SENT_TEXT_PENDING_IMAGE" || (d_status == "ALREADY_CONTACTED_ON_BOSS" && send_img) {
                "PENDING_REPLY"
            } else {
                job.pointer("/tailored_resume/image_delivery").and_then(|v| v.as_str()).unwrap_or("NONE")
            };

            let mut patch = Map::new();
            patch.insert("assigned_profile_id".into(), json!(pid));
            if !only_send_image && !greeting.is_empty() {
                patch.insert("custom_greeting".into(), json!(greeting));
            }
            if is_sent {
                if !matches!(jstatus, "REPLIED" | "INTERVIEW") {
                    patch.insert("status".into(), json!("DELIVERED"));
                }
                // Persist verified outgoing image + text bubbles immediately so 沟通跟进 shows real conversation before HR reply.
                let prev_msgs: Vec<Value> = job.get("chat_messages").and_then(Value::as_array).cloned().unwrap_or_default();
                let base_ms = chrono::Utc::now().timestamp_millis().max(0);
                let mut out_rows: Vec<Value> = Vec::new();
                if image_sent {
                    out_rows.push(json!({"sender":"ME","kind":"image","text":"[图片]","time":base_ms.to_string()}));
                }
                if text_sent && !greeting.is_empty() {
                    out_rows.push(json!({"sender":"ME","kind":"text","text":greeting,"time":(base_ms + 1).to_string()}));
                }
                if !out_rows.is_empty() {
                    patch.insert("chat_messages".into(), json!(crate::platform_sync::merge_chat_messages(&prev_msgs, &out_rows)));
                }
            } else if !matches!(jstatus, "DELIVERED" | "REPLIED" | "INTERVIEW") {
                patch.insert("status".into(), json!("PREPARED"));
            }
            let mut tr = job.get("tailored_resume").cloned().unwrap_or(json!({}));
            tr["image_delivery"] = json!(next_img_delivery);
            tr["image_blocked_reason"] = d_res.get("imageBlockedReason").cloned().unwrap_or(json!(""));
            patch.insert("tailored_resume".into(), tr);
            let _ = state.db.update_job_fields(id, &patch);

            let _ = state.db.insert_delivery_log(&json!({
                "job_id": id,
                "company_name": cname,
                "job_title": jtitle,
                "track_key": active_tr.get("track_key").and_then(|v| v.as_str()).unwrap_or("A"),
                "profile_id": pid,
                "action": if only_send_image { "SEND_IMAGE_ONLY" } else if d_status == "ALREADY_CONTACTED_ON_BOSS" { "BOSS_ALREADY_CONTACTED" } else if auto_send { "AUTO_SEND" } else { "PREFILL_HANDOFF" },
                "greeting_text": if only_send_image { "" } else { &greeting },
                "hr_key": body_hr_key.as_str(),
                "text_sent": text_sent,
                "image_sent": image_sent,
                "image_status": next_img_delivery,
                "status": if is_sent { "DELIVERED" } else { "PREPARED" },
                "detail": d_res.get("message").and_then(|v| v.as_str()).unwrap_or(if is_sent { "已发出" } else { "未确认发送，请核对会话" }),
                "proof": {
                    "timings": d_res.get("timings").cloned().unwrap_or(json!({})),
                    "imageDegraded": d_res.get("imageDegraded").cloned().unwrap_or(json!(false)),
                    "imageFailureReason": d_res.get("imageFailureReason").cloned().unwrap_or(json!("")),
                    "quotaRemaining": d_res.get("quotaRemaining").cloned().unwrap_or(Value::Null),
                    "quotaReminderHandled": d_res.get("quotaReminderHandled").cloned().unwrap_or(json!(false)),
                    "uploadAttempted": d_res.get("uploadAttempted").cloned().unwrap_or(json!(false)),
                    "failureReason": d_res.get("failureReason").cloned().unwrap_or(json!("")),
                    "diagnostics": d_res.get("diagnostics").cloned().unwrap_or(json!({})),
                },
            }));

            return ApiResponse::ok(json!({
                "ok": true,
                "delivery": d_res,
                "job": state.db.get_job_by_id(id),
                "state": build_state_payload(&state),
            }));
        }
    }

    // POST /api/tasks/cancel
    if m == "POST" && pathname == "/api/tasks/cancel" {
        let (count, aborted_label) = state.slots.abort_all();
        state.patrol_running.store(false, Ordering::SeqCst);
        state.emit_event("patrol-progress", json!({ "done": true }));
        let msg = match &aborted_label {
            Some(lbl) => format!("⏹️ 已手动停止「{lbl}」并释放浏览器锁"),
            None => "⏹️ 已重置任务锁".to_string(),
        };
        state.log_event(&msg, "warn");
        return ApiResponse::ok(json!({
            "ok": true,
            "aborted": {
                "aborted": count > 0,
                "abortedLabel": aborted_label.unwrap_or_default(),
                "count": count,
            },
            "state": build_state_payload(&state),
        }));
    }

    // POST /api/ego/spaces/reclaim
    if m == "POST" && pathname == "/api/ego/spaces/reclaim" {
        let include_delegated = body["includeDelegated"].as_bool().unwrap_or(false);
        let dry_run = body["dryRun"].as_bool().unwrap_or(false);
        let settings = state.db.get_settings();
        let custom_bin = settings.get("ego_browser_path").map(|s| s.as_str()).unwrap_or("");
        let res = crate::ego::reap_idle_offerrouter_spaces(
            &state.slots,
            custom_bin,
            include_delegated,
            dry_run,
        )
        .await;
        return ApiResponse::ok(res);
    }

    // POST /api/ego/spaces/:id/finish
    if m == "POST" {
        if let Some(caps) = Regex::new(r"^/api/ego/spaces/(\d+)/finish$").unwrap().captures(&pathname) {
            let sid: u64 = caps[1].parse().unwrap_or(0);
            let settings = state.db.get_settings();
            let custom_bin = settings.get("ego_browser_path").map(|s| s.as_str()).unwrap_or("");
            let requested_name = body["taskSpaceName"].as_str().unwrap_or("").trim().to_string();
            let res = run_ego_script_in_slot(
                &state.slots,
                "SPACE_FINISH",
                "关闭验证空间",
                "INTERACTIVE",
                custom_bin,
                FINISH_SPACE_JS,
                json!({ "__orInternalReaper": true, "taskSpaceId": sid, "taskSpaceName": requested_name }),
                15,
                |_| {},
            ).await;
            if let Ok((combined, false, false)) = res {
                if let Ok(parsed) = parse_marked_json(&combined) {
                    return ApiResponse::ok(parsed);
                }
            }
            return ApiResponse::ok(json!({ "ok": false, "closed": false, "taskSpaceId": sid, "reason": "FINISH_SCRIPT_ERROR" }));
        }
    }

    ApiResponse::err(404, format!("未找到接口路由: {m} {pathname}"))
}
