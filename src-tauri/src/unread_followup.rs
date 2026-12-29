//! R-004 「昨日未读 + AI 跟进」核心纯逻辑与持久化防重（Phase 1 独立模块）。
//!
//! 本模块不修改任何既有文件、不触发任何外发或联网动作（仅在被调用方显式请求 AI
//! 草稿时由调用方提供已配置的 settings 发起一次模型请求）。

use chrono::{FixedOffset, TimeZone, Utc};
use regex::Regex;
use rusqlite::{params, Connection, ErrorCode};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

const BEIJING_OFFSET_SECONDS: i32 = 8 * 3600;
const FIRST_ROUND_WINDOW_MS: i64 = 10 * 60 * 1000;

fn beijing_offset() -> FixedOffset {
    FixedOffset::east_opt(BEIJING_OFFSET_SECONDS).expect("UTC+8 offset is valid")
}

// ---------------------------------------------------------------------------
// 1. 北京时间（UTC+8）自然日辅助（AC-01 / AC-09）
// ---------------------------------------------------------------------------

/// 将 UTC 毫秒时间戳换算为北京时间自然日 `YYYY-MM-DD`。
/// 显式使用 FixedOffset(+08:00)，不依赖 `chrono::Local`。
pub fn beijing_date_from_ms(ts_ms: i64) -> String {
    let offset = beijing_offset();
    match Utc.timestamp_millis_opt(ts_ms).single() {
        Some(dt) => dt.with_timezone(&offset).format("%Y-%m-%d").to_string(),
        None => String::new(),
    }
}

/// 返回 `now_utc_ms` 对应北京时间的前一个自然日 `YYYY-MM-DD`。
pub fn beijing_yesterday_date(now_utc_ms: i64) -> String {
    let offset = beijing_offset();
    match Utc.timestamp_millis_opt(now_utc_ms).single() {
        Some(dt) => {
            let bj_date = dt.with_timezone(&offset).date_naive();
            let yesterday = bj_date - chrono::Duration::days(1);
            yesterday.format("%Y-%m-%d").to_string()
        }
        None => String::new(),
    }
}

fn value_i64(v: Option<&Value>) -> Option<i64> {
    v.and_then(|v| {
        v.as_i64()
            .or_else(|| v.as_f64().map(|f| f.round() as i64))
            .or_else(|| v.as_str().and_then(|s| s.trim().parse::<i64>().ok()))
    })
}

fn value_string(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.trim().to_string(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

fn epoch_value_to_bj_date(raw: i64) -> Option<String> {
    if raw <= 0 {
        return None;
    }
    let ms = if raw < 10_000_000_000 {
        raw.checked_mul(1000)?
    } else {
        raw
    };
    let date = beijing_date_from_ms(ms);
    if date.is_empty() {
        None
    } else {
        Some(date)
    }
}

fn parse_explicit_date_str(raw: &str) -> Option<String> {
    let text = raw.trim();
    if text.is_empty() {
        return None;
    }
    if text.chars().all(|c| c.is_ascii_digit()) {
        if text.len() == 13 || text.len() == 10 {
            if let Ok(n) = text.parse::<i64>() {
                return epoch_value_to_bj_date(n);
            }
        }
        return None;
    }
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(text) {
        let offset = beijing_offset();
        return Some(dt.with_timezone(&offset).format("%Y-%m-%d").to_string());
    }
    static DATE_RE: OnceLock<Regex> = OnceLock::new();
    let re = DATE_RE.get_or_init(|| {
        Regex::new(r"^(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?(?:[ T].*)?$").unwrap()
    });
    if let Some(caps) = re.captures(text) {
        let year: i32 = caps[1].parse().ok()?;
        let month: u32 = caps[2].parse().ok()?;
        let day: u32 = caps[3].parse().ok()?;
        let date = chrono::NaiveDate::from_ymd_opt(year, month, day)?;
        return Some(date.format("%Y-%m-%d").to_string());
    }
    None
}

fn parse_explicit_date_bj(v: &Value) -> Option<String> {
    match v {
        Value::Number(n) => n.as_i64().and_then(epoch_value_to_bj_date),
        Value::String(s) => parse_explicit_date_str(s),
        _ => None,
    }
}

fn normalize_date_string(raw: &str) -> Option<String> {
    let text = raw.trim();
    if text.is_empty() {
        return None;
    }
    if let Ok(date) = chrono::NaiveDate::parse_from_str(text, "%Y-%m-%d") {
        return Some(date.format("%Y-%m-%d").to_string());
    }
    parse_explicit_date_str(text)
}

/// 从单条消息提取北京时间自然日与真实毫秒时间戳。
/// 优先 `msg_ts_ms`（T-114 真实消息时间），其次 `time_precision == date_only`
/// 时的 `msg_date`，其次 `msg_date`，最后解析 `time` / `time_raw` 中的明确日期或 ISO。
/// 绝不读取 `updated_at` / `last_synced_at` / `fetched_at`。
fn message_bj_date(msg: &Value) -> (Option<String>, Option<i64>) {
    if let Some(ms) = value_i64(msg.get("msg_ts_ms")) {
        if ms > 0 {
            let date = beijing_date_from_ms(ms);
            if !date.is_empty() {
                return (Some(date), Some(ms));
            }
        }
    }
    let precision = msg
        .get("time_precision")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let msg_date = msg
        .get("msg_date")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if precision == "date_only" {
        if let Some(date) = msg_date.and_then(normalize_date_string) {
            return (Some(date), None);
        }
    }
    if let Some(date) = msg_date.and_then(normalize_date_string) {
        return (Some(date), None);
    }
    for key in ["time", "time_raw"] {
        if let Some(v) = msg.get(key) {
            if let Some(date) = parse_explicit_date_bj(v) {
                return (Some(date), None);
            }
        }
    }
    (None, None)
}

fn is_sender(msg: &Value, expected: &str) -> bool {
    msg.get("sender")
        .and_then(Value::as_str)
        .map(|s| s.trim().eq_ignore_ascii_case(expected))
        .unwrap_or(false)
}

fn is_pk_card(msg: &Value) -> bool {
    let kind = msg.get("kind").and_then(Value::as_str).unwrap_or("");
    let text = msg.get("text").and_then(Value::as_str).unwrap_or("");
    let compact: String = text.chars().filter(|c| !c.is_whitespace()).collect();
    let lower = compact.to_ascii_lowercase();
    kind == "pk_card"
        || lower.contains("竞争者pk")
        || lower.contains("pk情况")
        || lower.contains("pk卡")
        || (kind == "card" && (lower.contains("pk") || compact.contains("竞争者")))
}

fn first_me_message(msgs: &[Value]) -> Option<&Value> {
    msgs.iter()
        .find(|m| {
            is_sender(m, "ME")
                && m.get("preview").and_then(Value::as_bool) != Some(true)
                && !is_pk_card(m)
        })
        .or_else(|| {
            msgs.iter()
                .find(|m| is_sender(m, "ME") && !is_pk_card(m))
        })
}

/// 定位首轮我方首招呼消息（跳过系统提示卡，首条 `sender == "ME"` 消息），
/// 返回 `(北京时间日期 YYYY-MM-DD, 首招呼文本, 真实时间戳毫秒 Option)`。
/// 严禁使用 `jobs.updated_at`、`last_synced_at`、`fetched_at` 代替真实首招呼时间。
pub fn extract_first_greeting_date_bj(
    _job: &Value,
    msgs: &[Value],
) -> Option<(String, String, Option<i64>)> {
    let msg = first_me_message(msgs)?;
    let (date, ts) = message_bj_date(msg);
    let text = msg
        .get("text")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    Some((date.unwrap_or_default(), text, ts))
}

// ---------------------------------------------------------------------------
// 2. 明确未读资格判定（AC-01 / AC-02 / AC-09）
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default)]
pub struct UnreadFollowupLockView {
    pub active_thread_keys: HashSet<String>,
    pub active_recruiter_keys: HashSet<String>,
    pub unknown_thread_keys: HashSet<String>,
    pub unknown_recruiter_keys: HashSet<String>,
    pub sent_thread_keys: HashSet<String>,
    pub sent_recruiter_keys: HashSet<String>,
}

fn parse_message_array(v: &Value) -> Option<Vec<Value>> {
    match v {
        Value::Array(arr) => Some(arr.clone()),
        Value::String(raw) => serde_json::from_str::<Value>(raw)
            .ok()
            .and_then(|parsed| parsed.as_array().cloned()),
        _ => None,
    }
}

fn extract_messages(job: &Value) -> Vec<Value> {
    for key in [
        "messages",
        "chat_messages",
        "chatMessages",
        "chat_messages_json",
        "chatMessagesJson",
    ] {
        if let Some(v) = job.get(key) {
            if let Some(arr) = parse_message_array(v) {
                return arr;
            }
        }
    }
    Vec::new()
}

fn external_meta_object(job: &Value) -> Option<Value> {
    match job.get("external_meta") {
        Some(Value::Object(_)) => job.get("external_meta").cloned(),
        Some(Value::String(raw)) => serde_json::from_str::<Value>(raw)
            .ok()
            .filter(|v| v.is_object()),
        _ => None,
    }
}

fn first_message_peer(messages: &[Value]) -> Option<String> {
    messages.iter().find_map(|m| {
        m.get("peer")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    })
}

/// 会话防重 key：优先消息 `peer`，其次 `external_id`，最后 `job:{id}`。
pub fn resolve_thread_key(job: &Value) -> String {
    let messages = extract_messages(job);
    if let Some(peer) = first_message_peer(&messages) {
        return peer;
    }
    let external_id = value_string(job.get("external_id"));
    if !external_id.is_empty() {
        return external_id;
    }
    let id = value_string(job.get("id"));
    if id.is_empty() {
        "job:".to_string()
    } else {
        format!("job:{id}")
    }
}

fn normalize_key_part(raw: &str) -> String {
    raw.trim()
        .to_lowercase()
        .chars()
        .filter(|c| {
            !c.is_whitespace()
                && !matches!(
                    c,
                    '(' | ')' | '（' | '）' | '·' | '.' | '-' | '_' | ',' | '，' | '。' | '/'
                        | '\\' | ':' | '：'
                )
        })
        .collect()
}

/// 招聘者防重 key：优先消息 `peer`，其次 `external_meta.hr_key`，
/// 其次稳定归一化 `platform|normalized_company|recruiter_name`（仅当 recruiter_name 非空），否则空串。
pub fn resolve_recruiter_key(job: &Value) -> String {
    let messages = extract_messages(job);
    if let Some(peer) = first_message_peer(&messages) {
        return peer;
    }
    if let Some(meta) = external_meta_object(job) {
        let hr_key = meta
            .get("hr_key")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        if let Some(key) = hr_key {
            return key;
        }
    }
    let recruiter_name = job
        .get("recruiter_name")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if recruiter_name.is_empty() {
        return String::new();
    }
    let platform = job
        .get("platform")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let company = job
        .get("company_name")
        .and_then(Value::as_str)
        .unwrap_or("");
    format!(
        "{}|{}|{}",
        platform,
        normalize_key_part(company),
        normalize_key_part(recruiter_name)
    )
}

fn message_receipt_text(msg: &Value) -> String {
    let receipt = msg
        .get("receipt")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if !receipt.is_empty() {
        return receipt.to_string();
    }
    msg.get("read_status")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string()
}

fn first_greeting_time_display(msg: Option<&Value>) -> String {
    let Some(msg) = msg else {
        return String::new();
    };
    for key in ["time", "time_raw"] {
        match msg.get(key) {
            Some(Value::String(s)) if !s.trim().is_empty() => return s.trim().to_string(),
            Some(Value::Number(n)) => return n.to_string(),
            _ => {}
        }
    }
    if let Some(ms) = value_i64(msg.get("msg_ts_ms")) {
        if ms > 0 {
            return ms.to_string();
        }
    }
    msg.get("msg_date")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string()
}

fn job_field_str<'a>(job: &'a Value, key: &str) -> &'a str {
    job.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
}

fn contains_inactive_keyword(raw: &str) -> bool {
    let lower = raw.trim().to_lowercase();
    ["不合适", "已关闭", "停止招聘", "已下架", "已结束", "失效", "offline", "job_unavailable"]
        .iter()
        .any(|kw| lower.contains(kw))
}

fn is_me_text_message(msg: &Value) -> bool {
    let kind = msg
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if !kind.is_empty() && kind != "text" {
        return false;
    }
    let has_image = msg
        .get("imageUrl")
        .and_then(Value::as_str)
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    if has_image {
        return false;
    }
    let has_file = msg
        .get("file")
        .and_then(Value::as_str)
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    if has_file {
        return false;
    }
    let text = msg.get("text").and_then(Value::as_str).unwrap_or("").trim();
    !text.is_empty() && text != "[图片]" && text != "[未解析消息]"
}

#[allow(clippy::too_many_arguments)]
fn build_eval(
    eligible: bool,
    status: &str,
    reason: &str,
    platform_supported: bool,
    first_date: &str,
    first_time: &str,
    first_text: &str,
    receipt: &str,
    thread_key: &str,
    recruiter_key: &str,
    locked: bool,
    followed_up: bool,
) -> Value {
    json!({
        "eligible": eligible,
        "status": status,
        "reason": reason,
        "platformSupported": platform_supported,
        "firstGreetingDate": first_date,
        "firstGreetingTime": first_time,
        "firstGreetingText": first_text,
        "receipt": receipt,
        "threadKey": thread_key,
        "recruiterKey": recruiter_key,
        "locked": locked,
        "followedUp": followed_up,
    })
}

/// 判定单个岗位是否属于「昨日未读」可跟进记录。
/// 仅 BOSS 平台、首轮我方消息全部明确 `未读`、岗位有效、无 HR 来信/回复、
/// 未追加过跟进消息、且首招呼北京时间日期为昨日时才 `eligible = true`。
pub fn evaluate_yesterday_unread(
    job: &Value,
    locks: &UnreadFollowupLockView,
    now_utc_ms: i64,
) -> Value {
    let messages = extract_messages(job);
    let platform = job_field_str(job, "platform").to_ascii_lowercase();
    let platform_supported = platform == "boss";
    let thread_key = resolve_thread_key(job);
    let recruiter_key = resolve_recruiter_key(job);

    let first_me = first_me_message(&messages);
    let (first_date_opt, _) = first_me.map(message_bj_date).unwrap_or((None, None));
    let first_date = first_date_opt.unwrap_or_default();
    let first_text = first_me
        .and_then(|m| m.get("text"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let first_time = first_greeting_time_display(first_me);
    let receipt = first_me.map(message_receipt_text).unwrap_or_default();

    let excluded = |reason: &str| {
        build_eval(
            false,
            "EXCLUDED",
            reason,
            platform_supported,
            &first_date,
            &first_time,
            &first_text,
            &receipt,
            &thread_key,
            &recruiter_key,
            false,
            false,
        )
    };

    // 1) 平台非 BOSS
    if !platform_supported {
        return excluded("UNSUPPORTED_PLATFORM");
    }

    // 2) 账本防重/未知锁
    let recruiter_locked_sent = !recruiter_key.is_empty()
        && locks.sent_recruiter_keys.contains(&recruiter_key);
    if locks.sent_thread_keys.contains(&thread_key) || recruiter_locked_sent {
        return build_eval(
            false,
            "FOLLOWED_UP",
            "ALREADY_FOLLOWED_UP",
            platform_supported,
            &first_date,
            &first_time,
            &first_text,
            &receipt,
            &thread_key,
            &recruiter_key,
            false,
            true,
        );
    }
    let recruiter_locked_unknown = !recruiter_key.is_empty()
        && (locks.unknown_recruiter_keys.contains(&recruiter_key)
            || locks.active_recruiter_keys.contains(&recruiter_key));
    if locks.unknown_thread_keys.contains(&thread_key)
        || locks.active_thread_keys.contains(&thread_key)
        || recruiter_locked_unknown
    {
        return build_eval(
            false,
            "LOCKED_UNKNOWN",
            "LOCKED_UNKNOWN",
            platform_supported,
            &first_date,
            &first_time,
            &first_text,
            &receipt,
            &thread_key,
            &recruiter_key,
            true,
            false,
        );
    }

    // 3) 岗位失效/拒绝/关闭
    let status = job_field_str(job, "status");
    let job_status = job_field_str(job, "job_status");
    let boss_stage = job_field_str(job, "boss_stage");
    let platform_stage = job_field_str(job, "platform_stage");
    let recruiter_active = job_field_str(job, "recruiter_active");
    if status.eq_ignore_ascii_case("REJECTED")
        || job_status.eq_ignore_ascii_case("REJECTED")
        || boss_stage.eq_ignore_ascii_case("NOT_INTERESTED")
        || contains_inactive_keyword(platform_stage)
        || contains_inactive_keyword(recruiter_active)
        || contains_inactive_keyword(job_status)
    {
        return excluded("JOB_INACTIVE_OR_REJECTED");
    }

    // 4) 存在 HR 来信/未读来信/沟通阶段
    let boss_unread_count = value_i64(job.get("boss_unread_count")).unwrap_or(0);
    let has_hr_message = messages.iter().any(|m| {
        is_sender(m, "HR")
            || m.get("kind").and_then(Value::as_str).map(str::trim) == Some("resume_request")
    });
    let boss_stage_upper = boss_stage.to_ascii_uppercase();
    let hr_stage = matches!(
        boss_stage_upper.as_str(),
        "CHATTING" | "INTERVIEW" | "EXCHANGED"
    );
    if boss_unread_count > 0 || has_hr_message || hr_stage {
        return excluded("HR_REPLIED");
    }

    // 5) 拒绝/关闭系统消息
    let has_system_reject = messages.iter().any(|m| {
        if !is_sender(m, "SYSTEM") {
            return false;
        }
        let text = m.get("text").and_then(Value::as_str).unwrap_or("");
        ["已关闭", "停止招聘", "不合适", "下架", "已结束"]
            .iter()
            .any(|kw| text.contains(kw))
    });
    if has_system_reject {
        return excluded("JOB_INACTIVE_OR_REJECTED");
    }

    // 6) 空消息或全是列表预览
    if messages.is_empty()
        || messages
            .iter()
            .all(|m| m.get("preview").and_then(Value::as_bool) == Some(true))
    {
        return excluded("PREVIEW_ONLY_UNKNOWN");
    }

    // 7) 我方有效消息（ME 且非 preview）
    let me_msgs: Vec<&Value> = messages
        .iter()
        .filter(|m| {
            is_sender(m, "ME") && m.get("preview").and_then(Value::as_bool) != Some(true)
        })
        .collect();
    if me_msgs.is_empty() {
        return excluded("NO_FIRST_GREETING");
    }

    // 7.1 已追加后续跟进消息：≥2 条非图片文字消息，或晚于首条超过 10 分钟 / 跨自然日
    let first_msg = me_msgs[0];
    let (first_msg_date, first_msg_ts) = message_bj_date(first_msg);
    let text_count = me_msgs
        .iter()
        .filter(|m| is_me_text_message(m))
        .count();
    if text_count >= 2 {
        return excluded("ALREADY_FOLLOWED_UP");
    }
    for msg in me_msgs.iter().skip(1) {
        let (msg_date, msg_ts) = message_bj_date(msg);
        if let (Some(d0), Some(d1)) = (&first_msg_date, &msg_date) {
            if d0 != d1 {
                return excluded("ALREADY_FOLLOWED_UP");
            }
        }
        if let (Some(t0), Some(t1)) = (first_msg_ts, msg_ts) {
            if t1 - t0 > FIRST_ROUND_WINDOW_MS {
                return excluded("ALREADY_FOLLOWED_UP");
            }
        }
    }

    // 7.2 首轮我方消息回执必须全部明确为「未读」
    let mut any_read = false;
    let mut any_delivered = false;
    let mut any_unknown = false;
    for msg in &me_msgs {
        let receipt_raw = msg
            .get("receipt")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let read_status = msg
            .get("read_status")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_ascii_uppercase();
        let is_read = receipt_raw == "已读" || read_status == "READ";
        let is_delivered = !is_read
            && (receipt_raw == "送达"
                || receipt_raw == "已送达"
                || read_status == "DELIVERED");
        let is_unread = !is_read
            && !is_delivered
            && (receipt_raw == "未读" || read_status == "UNREAD");
        if is_unread {
            continue;
        }
        if is_read {
            any_read = true;
        } else if is_delivered {
            any_delivered = true;
        } else {
            any_unknown = true;
        }
    }
    if any_read {
        return excluded("ALREADY_READ");
    }
    if any_delivered {
        return excluded("DELIVERED_ONLY");
    }
    if any_unknown {
        return excluded("RECEIPT_UNKNOWN");
    }

    // 8) 自然日校验：首招呼北京时间日期必须等于昨日
    let yesterday = beijing_yesterday_date(now_utc_ms);
    if first_date.is_empty() || first_date != yesterday {
        return excluded("NOT_YESTERDAY");
    }

    build_eval(
        true,
        "ELIGIBLE",
        "ELIGIBLE",
        platform_supported,
        &first_date,
        &first_time,
        &first_text,
        &receipt,
        &thread_key,
        &recruiter_key,
        false,
        false,
    )
}

// ---------------------------------------------------------------------------
// 3. 昨日未读 AI 话术生成与内容护栏（AC-04 / AC-05）
// ---------------------------------------------------------------------------

fn clean_for_dup(raw: &str) -> String {
    raw.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

fn bigram_dice(a: &str, b: &str) -> f64 {
    let ca: Vec<char> = a.chars().collect();
    let cb: Vec<char> = b.chars().collect();
    if ca.len() < 2 || cb.len() < 2 {
        return if a == b && !a.is_empty() { 1.0 } else { 0.0 };
    }
    let mut counts: HashMap<(char, char), i32> = HashMap::new();
    for w in ca.windows(2) {
        *counts.entry((w[0], w[1])).or_insert(0) += 1;
    }
    let mut intersection = 0i32;
    for w in cb.windows(2) {
        if let Some(c) = counts.get_mut(&(w[0], w[1])) {
            if *c > 0 {
                *c -= 1;
                intersection += 1;
            }
        }
    }
    (2.0 * intersection as f64) / ((ca.len() - 1 + cb.len() - 1) as f64)
}

fn greeting_too_similar(greeting: &str, draft: &str) -> bool {
    if greeting.is_empty() || draft.is_empty() {
        return false;
    }
    if greeting == draft {
        return true;
    }
    let gl = greeting.chars().count();
    let dl = draft.chars().count();
    let (short, long, ls, ll) = if gl <= dl {
        (greeting, draft, gl, dl)
    } else {
        (draft, greeting, dl, gl)
    };
    if long.contains(short) && (ls as f64 / ll as f64) >= 0.6 {
        return true;
    }
    bigram_dice(greeting, draft) >= 0.72
}

fn claims_reply_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"感谢(您|你)?的?回复|收到(您|你)的?回复|看到(您|你)(刚才|之前)?(说|提|回)|您刚才提到|谢谢(您|你)回复",
        )
        .unwrap()
    })
}

fn monitoring_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"未读|没读|还没看|尚未查看|怎么没看|怎么不回|一直没回|已读|已送达|漏看|没收到我|看到您还没")
            .unwrap()
    })
}

fn resume_attach_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"附(上|带)?简历|简历已发|发(您|你)?一份简历|请查收|附件|发份简历|重新发.*简历")
            .unwrap()
    })
}

fn placeholder_contact_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)\{\{|\}\}|\[岗位\]|\[公司\]|微信|vx|电话|手机号|1[3-9]\d{9}")
            .unwrap()
    })
}

fn check_employer_facts(job: &Value, resume: &Value, draft: &str) -> Result<(), String> {
    let corpus = serde_json::to_string(resume)
        .unwrap_or_default()
        .to_lowercase();
    let job_company = job
        .get("company_name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_lowercase();
    let generic = [
        "我们", "贵", "我司", "该", "这家", "本", "咱们", "团队", "项目", "岗位", "所在", "相关",
        "过往", "实际", "一线", "贵司", "公司", "了解", "应聘", "希望", "加入", "想", "你", "您",
    ];
    let check_stem = |stem: &str| -> Result<(), String> {
        let s = stem.trim();
        if s.chars().count() < 2 {
            return Ok(());
        }
        if generic.iter().any(|w| s.contains(*w)) {
            return Ok(());
        }
        let lower = s.to_lowercase();
        if corpus.contains(&lower) {
            return Ok(());
        }
        if !job_company.is_empty()
            && (job_company.contains(&lower) || lower.contains(&job_company))
        {
            return Ok(());
        }
        Err(format!("草稿包含简历未证实的雇主/公司经历：{s}"))
    };

    static COMPANY_RE: OnceLock<Regex> = OnceLock::new();
    let company_re = COMPANY_RE.get_or_init(|| {
        Regex::new(
            r"([\p{Han}A-Za-z0-9（）()·]{2,24})(?:股份有限公司|有限责任公司|有限公司|集团|公司|科技|银行|学院|大学|医院)",
        )
        .unwrap()
    });
    for cap in company_re.captures_iter(draft) {
        let mut stem = cap[1].trim();
        for prefix in [
            "我之前在",
            "我以前在",
            "我曾在",
            "我在",
            "我于",
            "本人",
            "我",
            "之前",
            "以前",
            "曾",
            "任职于",
            "就职于",
            "工作于",
            "加入",
            "来自",
            "在",
            "于",
        ] {
            if let Some(rest) = stem.strip_prefix(prefix) {
                stem = rest;
                break;
            }
        }
        check_stem(stem)?;
    }

    static EXPLICIT_RE: OnceLock<Regex> = OnceLock::new();
    let explicit_re = EXPLICIT_RE.get_or_init(|| {
        Regex::new(
            r"(?:之前|以前|先前|曾|曾经)在([\p{Han}A-Za-z0-9（）()·]{2,24}?)(?:公司|集团|科技|银行|学院|大学|医院)?(?:工作|任职|就职|实习|做过|负责过|参与过|主导过|开发过|测试过|担任)",
        )
        .unwrap()
    });
    for cap in explicit_re.captures_iter(draft) {
        check_stem(cap[1].trim())?;
    }

    static ZENG_RE: OnceLock<Regex> = OnceLock::new();
    let zeng_re = ZENG_RE.get_or_init(|| {
        Regex::new(r"曾在([\p{Han}A-Za-z0-9（）()·]{2,16}?)(?:任职|就职|工作|担任)").unwrap()
    });
    for cap in zeng_re.captures_iter(draft) {
        check_stem(cap[1].trim())?;
    }

    static BIG_FACTORY_RE: OnceLock<Regex> = OnceLock::new();
    let big_re = BIG_FACTORY_RE.get_or_init(|| {
        Regex::new(r"某(?:知名)?(?:大厂|名企|公司|企业|集团)|(?:一线|头部|知名)大厂").unwrap()
    });
    if big_re.is_match(draft) && !corpus.contains("大厂") {
        return Err("草稿包含简历未证实的知名大厂/名企经历".to_string());
    }

    Ok(())
}

/// 校验「昨日未读」AI/手写跟进草稿的内容护栏。
pub fn validate_yesterday_unread_draft(
    job: &Value,
    resume: &Value,
    first_greeting: &str,
    draft: &str,
) -> Result<(), String> {
    let trimmed = draft.trim();
    if trimmed.is_empty() {
        return Err("跟进草稿不能为空".to_string());
    }
    let len = trimmed.chars().count();
    if len < 6 {
        return Err("跟进草稿过短（少于6字）".to_string());
    }
    if len > 160 {
        return Err("跟进草稿过长（超过160字）".to_string());
    }
    let clean_greeting = clean_for_dup(first_greeting);
    let clean_draft = clean_for_dup(trimmed);
    if greeting_too_similar(&clean_greeting, &clean_draft) {
        return Err("跟进草稿重复首招呼".to_string());
    }
    if claims_reply_re().is_match(trimmed) {
        return Err("跟进草稿不得声称对方已回复".to_string());
    }
    if monitoring_re().is_match(trimmed) {
        return Err("跟进草稿不得提及阅读监测、回执状态或催读".to_string());
    }
    if resume_attach_re().is_match(trimmed) {
        return Err("跟进草稿不得附简历或声称已发简历/附件".to_string());
    }
    if placeholder_contact_re().is_match(trimmed) {
        return Err("跟进草稿不得包含模板占位符或联系方式".to_string());
    }
    let lower = trimmed.to_lowercase();
    if lower.contains("http://")
        || lower.contains("https://")
        || lower.contains("www.")
        || lower.contains(".com/")
        || lower.contains(".cn/")
    {
        return Err("跟进草稿不得包含外部链接".to_string());
    }
    check_employer_facts(job, resume, trimmed)?;
    Ok(())
}

fn clip_chars(text: &str, max_chars: usize) -> String {
    text.trim().chars().take(max_chars).collect()
}

fn render_resume_facts(resume: &Value) -> String {
    let mut parts = Vec::new();
    for (key, label) in [("experiences", "经历"), ("projects", "项目")] {
        let Some(items) = resume.get(key).and_then(Value::as_array) else {
            continue;
        };
        for item in items.iter().take(5) {
            let text = if let Some(s) = item.as_str() {
                s.to_string()
            } else {
                ["company", "role", "period", "name", "summary", "description", "content"]
                    .iter()
                    .filter_map(|k| item.get(*k).and_then(Value::as_str).map(str::trim))
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
                    .join(" | ")
            };
            if !text.trim().is_empty() {
                parts.push(format!(
                    "{label}: {}",
                    text.chars().take(200).collect::<String>()
                ));
            }
        }
    }
    parts.join("\n")
}

fn render_thread(messages: &[Value]) -> String {
    messages
        .iter()
        .filter(|m| !is_pk_card(m))
        .map(|m| {
            let field = |key: &str| m.get(key).and_then(Value::as_str).unwrap_or("");
            let role = match field("sender") {
                "HR" => "HR",
                "ME" => "我(候选人)",
                "SYSTEM" => "平台",
                _ => "未知",
            };
            let receipt = message_receipt_text(m);
            format!(
                "[{} {} {} {} {}] {}",
                role,
                field("time"),
                field("kind"),
                field("file"),
                receipt,
                field("text")
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn unconfigured_llm_response() -> Value {
    json!({
        "scenario": "yesterday_unread",
        "used_llm": false,
        "requires_llm": true,
        "intent_label": "未配置 AI 模型",
        "strategy_tip": "未配置 AI 模型，可直接手写跟进内容。",
        "llm_model": "",
        "llm_error": "未配置 AI 模型",
        "templates": [],
        "autoReplyAllowed": false,
    })
}

fn generation_failure(reason: impl Into<String>) -> Value {
    json!({
        "scenario": "yesterday_unread",
        "used_llm": false,
        "requires_llm": false,
        "intent_label": "AI 生成失败",
        "strategy_tip": "可直接手写跟进内容，或稍后重试。",
        "llm_model": "",
        "response_model": Value::Null,
        "llm_error": reason.into(),
        "templates": [],
        "text": "",
        "autoReplyAllowed": false,
    })
}

/// 为「昨日未读」会话生成 1 条可编辑 AI 跟进草稿。
/// 严格只调用已配置 AI 1 次（不重试）；任何失败/校验不通过均返回
/// `used_llm: false, templates: [], llm_error: ...`，绝不使用本地模板冒充 AI 输出。
pub async fn generate_yesterday_unread_followup(
    job: &Value,
    resume: &Value,
    messages: &[Value],
    settings: &HashMap<String, String>,
) -> Value {
    if !crate::llm::is_llm_configured(settings) {
        return unconfigured_llm_response();
    }

    let endpoint = crate::llm::build_chat_completions_url(
        settings
            .get("llm_base_url")
            .map(String::as_str)
            .unwrap_or(""),
    );
    let api_key = settings
        .get("llm_api_key")
        .map(|s| s.trim())
        .unwrap_or("");
    let model = settings
        .get("llm_model")
        .map(|s| s.trim())
        .unwrap_or("");

    let first_greeting = extract_first_greeting_date_bj(job, messages)
        .map(|(_, text, _)| text)
        .unwrap_or_default();
    let thread_text = render_thread(messages);
    let job_title = job.get("job_title").and_then(Value::as_str).unwrap_or("");
    let company_name = job
        .get("company_name")
        .and_then(Value::as_str)
        .unwrap_or("");
    let jd_short = clip_chars(
        job.get("jd_text").and_then(Value::as_str).unwrap_or(""),
        1200,
    );
    let years = resume
        .get("years_label")
        .and_then(Value::as_str)
        .unwrap_or("未填写");
    let summary_short = clip_chars(
        resume.get("summary").and_then(Value::as_str).unwrap_or(""),
        500,
    );
    let skills_str = resume
        .get("skills")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join("、")
        })
        .unwrap_or_default();
    let raw_excerpt = clip_chars(
        resume.get("raw_text").and_then(Value::as_str).unwrap_or(""),
        800,
    );
    let resume_facts = render_resume_facts(resume);

    let prompt = format!(
        "请为“昨日发出、对方尚未查看”的首招呼会话，起草 1 条轻量二次跟进话术。\n\
         场景说明：对话最后一条可能是候选人的首招呼，这是正常场景，无需等待 HR 先回复。\n\
         【硬约束】\n\
         1. 只输出 1 条自然、礼貌、克制的中文短句，长度 6~160 字，只用陈述句，不要使用问号、吗、呢、能否、可否、请问等疑问表达。\n\
         2. 优先从简历中选 1 个已核实且与当前岗位高度相关的亮点作补充；若简历中没有可用经历匹配，则围绕该岗位职责提出 1 个具体想了解的点，用陈述句表达且不用问号。\n\
         3. 严禁重复首招呼，不要照抄或改写首招呼。\n\
         4. 严禁声称对方已回复，不得出现“感谢回复/收到回复/看到您说/您刚才提到”等表述。\n\
         5. 严禁提及阅读监测、催读或回执状态，不得出现“未读/没读/还没看/已读/已送达/怎么没回”等字眼。\n\
         6. 严禁编造简历和岗位中不存在的公司、雇主、任职经历、年限、学历、项目、业绩或技能，只能使用本次输入明确给出的事实。\n\
         7. 严禁附简历或声称已发简历、附件，不得出现“附简历/简历已发/请查收/附件”等字眼。\n\
         8. 严禁出现联系方式、链接、模板占位符（如 [岗位]、{{{{...}}}}）。\n\n\
         【岗位】{} · {}\n【JD】{}\n\n\
         【本次输入简历】经验: {} | 技能: {} | 简介: {}\n{}\n原文节选：{}\n\n\
         【昨日首招呼】{}\n\n\
         【对话记录】\n{}\n\n\
         只输出纯 JSON 对象（二选一，不要 markdown 代码块）：\n\
         {{\"intent_label\":\"昨日未读跟进\",\"strategy_tip\":\"1句建议(<=60字)\",\"text\":\"...\"}}\n\
         或 {{\"templates\":[{{\"label\":\"昨日未读跟进\",\"tag\":\"AI草稿\",\"text\":\"...\"}}]}}",
        job_title,
        company_name,
        jd_short,
        years,
        skills_str,
        summary_short,
        if resume_facts.is_empty() {
            "（无结构化经历/项目）".to_string()
        } else {
            resume_facts
        },
        if raw_excerpt.is_empty() {
            "（无）"
        } else {
            raw_excerpt.as_str()
        },
        if first_greeting.is_empty() {
            "（未识别到首招呼文本）"
        } else {
            first_greeting.as_str()
        },
        if thread_text.is_empty() {
            "暂无"
        } else {
            thread_text.as_str()
        }
    );

    let client = match crate::llm::draft_client(settings) {
        Ok(c) => c,
        Err(e) => return generation_failure(format!("初始化 AI 客户端失败: {e}")),
    };

    let mut request_body = json!({
        "model": model,
        "temperature": 0.45,
        "max_tokens": crate::llm::draft_max_tokens(settings, &endpoint),
        "messages": [
            {
                "role": "system",
                "content": "你是求职者的跟进消息助手。只输出一个紧凑合法 JSON 对象，不要思考过程，不要 ```json 代码块。"
            },
            { "role": "user", "content": prompt }
        ]
    });
    if crate::llm::should_use_low_reasoning(settings, &endpoint) {
        request_body["reasoning_effort"] = json!("low");
    }

    // 严格只调用一次，不重试。
    let send_result = client
        .post(&endpoint)
        .header("Authorization", format!("Bearer {api_key}"))
        .json(&request_body)
        .send()
        .await;

    let resp = match send_result {
        Ok(resp) => resp,
        Err(e) => {
            let reason = if e.is_timeout() {
                format!(
                    "AI 请求超时，请稍后重试或直接手写（{}）",
                    crate::llm::format_reqwest_error("AI 请求失败", &e)
                )
            } else {
                crate::llm::format_reqwest_error("AI 请求失败", &e)
            };
            return generation_failure(reason);
        }
    };

    if !resp.status().is_success() {
        let code = resp.status().as_u16();
        let reason = if settings.contains_key("_preview_free") {
            crate::llm::preview_http_error(resp).await
        } else {
            format!("HTTP {code}")
        };
        return generation_failure(reason);
    }

    let data: Value = match resp.json().await {
        Ok(v) => v,
        Err(e) => return generation_failure(format!("解析 AI 响应失败: {e}")),
    };

    let response_model = data
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let raw = data
        .pointer("/choices/0/message/content")
        .and_then(Value::as_str)
        .unwrap_or("");
    if raw.trim().is_empty() {
        return generation_failure("AI 返回内容为空");
    }

    let parsed = match crate::llm::extract_json_object(raw) {
        Ok(v) => v,
        Err(e) => return generation_failure(format!("AI 返回格式无效: {e}")),
    };

    let mut text: Option<String> = parsed
        .get("text")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if text.is_none() {
        if let Some(templates) = parsed.get("templates").and_then(Value::as_array) {
            for item in templates {
                if let Some(candidate) = item
                    .get("text")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    text = Some(candidate.to_string());
                    break;
                }
            }
        }
    }
    let Some(text) = text else {
        return generation_failure("AI 返回缺少有效跟进话术");
    };

    if let Err(err) = validate_yesterday_unread_draft(job, resume, &first_greeting, &text) {
        return generation_failure(format!("AI 草稿未通过内容校验：{err}"));
    }

    let intent_label = parsed
        .get("intent_label")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("昨日未读跟进");
    let strategy_tip = parsed
        .get("strategy_tip")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("补充与岗位相关的真实亮点，轻量跟进一次即可。");

    json!({
        "scenario": "yesterday_unread",
        "used_llm": true,
        "requires_llm": false,
        "intent_label": intent_label,
        "strategy_tip": strategy_tip,
        "llm_model": response_model.clone().unwrap_or_default(),
        "response_model": response_model,
        "llm_error": "",
        "templates": [
            {
                "label": "昨日未读跟进",
                "tag": "AI草稿",
                "text": text.clone()
            }
        ],
        "text": text,
        "autoReplyAllowed": false,
    })
}

// ---------------------------------------------------------------------------
// 4. 持久化防重与未知锁 SQLite 操作（AC-08）
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct ClaimFollowupRequest {
    pub profile_id: String,
    pub platform: String,
    pub thread_key: String,
    pub recruiter_key: String,
    pub job_id: Option<i64>,
    pub receipt_before: String,
    pub draft_text: String,
}

impl ClaimFollowupRequest {
    pub fn new(
        profile_id: impl Into<String>,
        platform: impl Into<String>,
        thread_key: impl Into<String>,
        recruiter_key: impl Into<String>,
    ) -> Self {
        Self {
            profile_id: profile_id.into(),
            platform: platform.into(),
            thread_key: thread_key.into(),
            recruiter_key: recruiter_key.into(),
            job_id: None,
            receipt_before: String::new(),
            draft_text: String::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FollowupConflict {
    AlreadySent,
    LockedUnknown,
    InFlightPending,
    DbError(String),
}

impl FollowupConflict {
    /// 稳定错误码：`ALREADY_SENT` / `LOCKED_UNKNOWN` / `IN_FLIGHT_PENDING` / `DB_ERROR`。
    pub fn code(&self) -> &'static str {
        match self {
            FollowupConflict::AlreadySent => "ALREADY_SENT",
            FollowupConflict::LockedUnknown => "LOCKED_UNKNOWN",
            FollowupConflict::InFlightPending => "IN_FLIGHT_PENDING",
            FollowupConflict::DbError(_) => "DB_ERROR",
        }
    }
}

impl std::fmt::Display for FollowupConflict {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            FollowupConflict::AlreadySent => write!(f, "ALREADY_SENT"),
            FollowupConflict::LockedUnknown => write!(f, "LOCKED_UNKNOWN"),
            FollowupConflict::InFlightPending => write!(f, "IN_FLIGHT_PENDING"),
            FollowupConflict::DbError(msg) => write!(f, "DB_ERROR: {msg}"),
        }
    }
}

impl std::error::Error for FollowupConflict {}

/// 创建 `unread_followup_ledger` 表及两个 partial unique index。
pub fn init_schema(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS unread_followup_ledger (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            profile_id TEXT NOT NULL,
            platform TEXT NOT NULL,
            thread_key TEXT NOT NULL,
            recruiter_key TEXT NOT NULL DEFAULT '',
            job_id INTEGER,
            status TEXT NOT NULL CHECK (status IN ('PENDING','SENT','UNKNOWN','CANCELLED')),
            receipt_before TEXT NOT NULL DEFAULT '',
            receipt_after TEXT NOT NULL DEFAULT '',
            reason TEXT NOT NULL DEFAULT '',
            draft_text TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_unread_followup_active_thread
            ON unread_followup_ledger(profile_id, platform, thread_key)
            WHERE status IN ('PENDING','SENT','UNKNOWN');
        CREATE UNIQUE INDEX IF NOT EXISTS idx_unread_followup_active_recruiter
            ON unread_followup_ledger(profile_id, platform, recruiter_key)
            WHERE recruiter_key != '' AND status IN ('PENDING','SENT','UNKNOWN');
        CREATE INDEX IF NOT EXISTS idx_unread_followup_profile
            ON unread_followup_ledger(profile_id, platform);",
    )
}

/// 读取某个 profile + platform 的防重/未知锁视图。
pub fn load_lock_view(
    conn: &Connection,
    profile_id: &str,
    platform: &str,
) -> UnreadFollowupLockView {
    let mut view = UnreadFollowupLockView::default();
    let Ok(mut stmt) = conn.prepare(
        "SELECT thread_key, recruiter_key, status FROM unread_followup_ledger
         WHERE profile_id = ?1 AND platform = ?2
           AND status IN ('PENDING','SENT','UNKNOWN')",
    ) else {
        return view;
    };
    let Ok(rows) = stmt.query_map(params![profile_id.trim(), platform.trim()], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
        ))
    }) else {
        return view;
    };
    for (thread_key, recruiter_key, status) in rows.flatten() {
        let thread = thread_key.trim().to_string();
        let recruiter = recruiter_key.trim().to_string();
        match status.as_str() {
            "PENDING" => {
                view.active_thread_keys.insert(thread);
                if !recruiter.is_empty() {
                    view.active_recruiter_keys.insert(recruiter);
                }
            }
            "SENT" => {
                view.sent_thread_keys.insert(thread);
                if !recruiter.is_empty() {
                    view.sent_recruiter_keys.insert(recruiter);
                }
            }
            "UNKNOWN" => {
                view.unknown_thread_keys.insert(thread);
                if !recruiter.is_empty() {
                    view.unknown_recruiter_keys.insert(recruiter);
                }
            }
            _ => {}
        }
    }
    view
}

fn detect_active_conflict(
    conn: &Connection,
    req: &ClaimFollowupRequest,
) -> Option<FollowupConflict> {
    let profile_id = req.profile_id.trim();
    let platform = req.platform.trim();
    let thread_key = req.thread_key.trim();
    let recruiter_key = req.recruiter_key.trim();
    let mut stmt = conn
        .prepare(
            "SELECT status FROM unread_followup_ledger
             WHERE profile_id = ?1 AND platform = ?2
               AND status IN ('PENDING','SENT','UNKNOWN')
               AND (thread_key = ?3 OR (?4 != '' AND recruiter_key = ?4))",
        )
        .ok()?;
    let rows = stmt
        .query_map(
            params![profile_id, platform, thread_key, recruiter_key],
            |row| row.get::<_, String>(0),
        )
        .ok()?;
    let mut has_pending = false;
    let mut has_unknown = false;
    let mut has_sent = false;
    for status in rows.flatten() {
        match status.as_str() {
            "SENT" => has_sent = true,
            "UNKNOWN" => has_unknown = true,
            "PENDING" => has_pending = true,
            _ => {}
        }
    }
    if has_sent {
        Some(FollowupConflict::AlreadySent)
    } else if has_unknown {
        Some(FollowupConflict::LockedUnknown)
    } else if has_pending {
        Some(FollowupConflict::InFlightPending)
    } else {
        None
    }
}

/// 事务内检查并插入 `PENDING` 占位；命中唯一约束时精准区分
/// `ALREADY_SENT` / `LOCKED_UNKNOWN` / `IN_FLIGHT_PENDING`。
pub fn claim_attempt(
    conn: &Connection,
    req: &ClaimFollowupRequest,
) -> Result<i64, FollowupConflict> {
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| FollowupConflict::DbError(e.to_string()))?;

    if let Some(conflict) = detect_active_conflict(&tx, req) {
        return Err(conflict);
    }

    let now = Utc::now().to_rfc3339();
    let insert_result = tx.execute(
        "INSERT INTO unread_followup_ledger
         (profile_id, platform, thread_key, recruiter_key, job_id, status,
          receipt_before, receipt_after, reason, draft_text, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 'PENDING', ?6, '', '', ?7, ?8, ?8)",
        params![
            req.profile_id.trim(),
            req.platform.trim(),
            req.thread_key.trim(),
            req.recruiter_key.trim(),
            req.job_id,
            req.receipt_before.trim(),
            req.draft_text.trim(),
            now,
        ],
    );

    match insert_result {
        Ok(_) => {
            let id = tx.last_insert_rowid();
            tx.commit()
                .map_err(|e| FollowupConflict::DbError(e.to_string()))?;
            Ok(id)
        }
        Err(err) => {
            if err.sqlite_error_code() == Some(ErrorCode::ConstraintViolation) {
                if let Some(conflict) = detect_active_conflict(&tx, req) {
                    return Err(conflict);
                }
                return Err(FollowupConflict::InFlightPending);
            }
            Err(FollowupConflict::DbError(err.to_string()))
        }
    }
}

fn update_ledger_status(
    conn: &Connection,
    ledger_id: i64,
    status: &str,
    receipt_after: Option<&str>,
    reason: &str,
) -> rusqlite::Result<()> {
    let now = Utc::now().to_rfc3339();
    let changed = match receipt_after {
        Some(receipt) => conn.execute(
            "UPDATE unread_followup_ledger
             SET status = ?1, receipt_after = ?2, reason = ?3, updated_at = ?4
             WHERE id = ?5",
            params![status, receipt.trim(), reason.trim(), now, ledger_id],
        )?,
        None => conn.execute(
            "UPDATE unread_followup_ledger
             SET status = ?1, reason = ?2, updated_at = ?3
             WHERE id = ?4",
            params![status, reason.trim(), now, ledger_id],
        )?,
    };
    if changed == 0 {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }
    Ok(())
}

pub fn mark_sent(
    conn: &Connection,
    ledger_id: i64,
    receipt_after: &str,
    reason: &str,
) -> rusqlite::Result<()> {
    update_ledger_status(conn, ledger_id, "SENT", Some(receipt_after), reason)
}

pub fn mark_unknown(conn: &Connection, ledger_id: i64, reason: &str) -> rusqlite::Result<()> {
    update_ledger_status(conn, ledger_id, "UNKNOWN", None, reason)
}

pub fn mark_cancelled(conn: &Connection, ledger_id: i64, reason: &str) -> rusqlite::Result<()> {
    update_ledger_status(conn, ledger_id, "CANCELLED", None, reason)
}

/// 列出某个 profile 的全部账本记录（按 id 倒序，最新在前）。
pub fn list_ledger_for_profile(conn: &Connection, profile_id: &str) -> Vec<Value> {
    let Ok(mut stmt) = conn.prepare(
        "SELECT id, profile_id, platform, thread_key, recruiter_key, job_id, status,
                receipt_before, receipt_after, reason, draft_text, created_at, updated_at
         FROM unread_followup_ledger
         WHERE profile_id = ?1
         ORDER BY id DESC",
    ) else {
        return Vec::new();
    };
    let Ok(rows) = stmt.query_map(params![profile_id.trim()], |row| {
        Ok(json!({
            "id": row.get::<_, i64>(0)?,
            "profile_id": row.get::<_, String>(1)?,
            "platform": row.get::<_, String>(2)?,
            "thread_key": row.get::<_, String>(3)?,
            "recruiter_key": row.get::<_, String>(4)?,
            "job_id": row.get::<_, Option<i64>>(5)?,
            "status": row.get::<_, String>(6)?,
            "receipt_before": row.get::<_, String>(7)?,
            "receipt_after": row.get::<_, String>(8)?,
            "reason": row.get::<_, String>(9)?,
            "draft_text": row.get::<_, String>(10)?,
            "created_at": row.get::<_, String>(11)?,
            "updated_at": row.get::<_, String>(12)?,
        }))
    }) else {
        return Vec::new();
    };
    rows.flatten().collect()
}

// ---------------------------------------------------------------------------
// 5. 内置测试（AC-01 / AC-02 / AC-04 / AC-05 / AC-08 / AC-09）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    fn bj_ms(year: i32, month: u32, day: u32, hour: u32, minute: u32) -> i64 {
        let offset = beijing_offset();
        offset
            .with_ymd_and_hms(year, month, day, hour, minute, 0)
            .single()
            .unwrap()
            .timestamp_millis()
    }

    fn now_0924_bj() -> i64 {
        bj_ms(2026, 12, 29, 9, 24)
    }

    fn yesterday_2136_bj() -> i64 {
        bj_ms(2026, 12, 28, 21, 36)
    }

    fn me_msg(ts: i64, receipt: &str, text: &str) -> Value {
        json!({
            "sender": "ME",
            "kind": "text",
            "text": text,
            "receipt": receipt,
            "msg_ts_ms": ts,
            "msg_date": beijing_date_from_ms(ts),
            "time_precision": "exact",
            "time": beijing_date_from_ms(ts),
            "peer": "peer-1",
            "preview": false,
        })
    }

    fn base_job_with(messages: Vec<Value>) -> Value {
        json!({
            "id": 42,
            "external_id": "ext-42",
            "platform": "boss",
            "job_title": "虚构测试工程师",
            "company_name": "虚构科技有限公司",
            "recruiter_name": "林测试",
            "status": "DELIVERED",
            "boss_stage": "GREETED",
            "boss_unread_count": 0,
            "messages": messages,
            "updated_at": "2026-12-29T01:00:00Z",
            "last_synced_at": "2026-12-29T01:00:00Z",
        })
    }

    fn eligible_job() -> Value {
        base_job_with(vec![me_msg(
            yesterday_2136_bj(),
            "未读",
            "您好，我是虚构候选人，想应聘测试工程师岗位。",
        )])
    }

    fn empty_locks() -> UnreadFollowupLockView {
        UnreadFollowupLockView::default()
    }

    #[test]
    fn beijing_calendar_day_helpers_use_utc8_not_local() {
        // 2026-12-28 21:36 北京时间 = 2026-12-28T13:36:00Z
        let yest_2136 = yesterday_2136_bj();
        assert_eq!(beijing_date_from_ms(yest_2136), "2026-12-28");
        // 2026-12-28 00:00 北京时间 = 2026-12-27T16:00:00Z
        let yest_0000 = bj_ms(2026, 12, 28, 0, 0);
        assert_eq!(beijing_date_from_ms(yest_0000), "2026-12-28");
        // 2026-12-28 23:59 北京时间 = 2026-12-28T15:59:00Z
        let yest_2359 = bj_ms(2026, 12, 28, 23, 59);
        assert_eq!(beijing_date_from_ms(yest_2359), "2026-12-28");
        // 2026-12-29 00:00 北京时间 = 2026-12-28T16:00:00Z
        let today_0000 = bj_ms(2026, 12, 29, 0, 0);
        assert_eq!(beijing_date_from_ms(today_0000), "2026-12-29");
        // 当前 2026-12-29 09:24 北京时间 -> 昨日 2026-12-28
        assert_eq!(beijing_yesterday_date(now_0924_bj()), "2026-12-28");
    }

    #[test]
    fn ac01_only_yesterday_beijing_day_is_eligible() {
        let now = now_0924_bj();
        for (label, ts, expect_eligible) in [
            ("昨天 21:36", bj_ms(2026, 12, 28, 21, 36), true),
            ("昨天 00:00", bj_ms(2026, 12, 28, 0, 0), true),
            ("今天 09:24", bj_ms(2026, 12, 29, 9, 24), false),
            ("前天 23:59", bj_ms(2026, 12, 27, 23, 59), false),
        ] {
            let job = base_job_with(vec![me_msg(
                ts,
                "未读",
                "您好，我是虚构候选人，想应聘测试工程师岗位。",
            )]);
            let res = evaluate_yesterday_unread(&job, &empty_locks(), now);
            assert_eq!(
                res["eligible"], expect_eligible,
                "{label} 判定不符: {res}"
            );
            if !expect_eligible {
                assert_eq!(res["status"], "EXCLUDED", "{label}: {res}");
                assert_eq!(res["reason"], "NOT_YESTERDAY", "{label}: {res}");
            }
        }
    }

    #[test]
    fn ac09_uses_message_time_not_sync_or_updated_at() {
        let now = now_0924_bj();
        let mut job = eligible_job();
        // 今日补拉同步：updated_at / last_synced_at / fetched_at 都是今天，但消息真实时间仍是昨天
        job["updated_at"] = json!("2026-12-29T01:00:00Z");
        job["last_synced_at"] = json!("2026-12-29T01:00:00Z");
        job["messages"][0]["fetched_at"] = json!("2026-12-29T01:00:00Z");
        // 即使 msg_date 被写成今天，msg_ts_ms 仍优先换算北京时间
        job["messages"][0]["msg_date"] = json!("2026-12-29");
        let res = evaluate_yesterday_unread(&job, &empty_locks(), now);
        assert_eq!(res["eligible"], true, "{res}");
        assert_eq!(res["firstGreetingDate"], "2026-12-28");

        // 无真实消息时间时绝不回退到 updated_at / last_synced_at
        let mut no_time = base_job_with(vec![json!({
            "sender": "ME",
            "kind": "text",
            "text": "您好，我是虚构候选人。",
            "receipt": "未读",
            "preview": false,
        })]);
        no_time["updated_at"] = json!("2026-12-28T13:36:00Z");
        no_time["last_synced_at"] = json!("2026-12-28T13:36:00Z");
        let res = evaluate_yesterday_unread(&no_time, &empty_locks(), now);
        assert_eq!(res["eligible"], false, "{res}");
        assert_eq!(res["reason"], "NOT_YESTERDAY", "{res}");
        assert_eq!(res["firstGreetingDate"], "");

        // date_only 的 msg_date 可用
        let date_only = base_job_with(vec![json!({
            "sender": "ME",
            "kind": "text",
            "text": "您好，我是虚构候选人。",
            "receipt": "未读",
            "msg_date": "2026-12-28",
            "time_precision": "date_only",
            "time": "2026-12-28",
            "preview": false,
        })]);
        let res = evaluate_yesterday_unread(&date_only, &empty_locks(), now);
        assert_eq!(res["eligible"], true, "{res}");
        assert_eq!(res["firstGreetingDate"], "2026-12-28");
    }

    #[test]
    fn ac02_exclusions_cover_all_categories() {
        let now = now_0924_bj();
        let locks = empty_locks();

        // 1) 非 BOSS
        let mut job = eligible_job();
        job["platform"] = json!("zhaopin");
        let res = evaluate_yesterday_unread(&job, &locks, now);
        assert_eq!(res["status"], "EXCLUDED");
        assert_eq!(res["reason"], "UNSUPPORTED_PLATFORM");
        assert_eq!(res["platformSupported"], false);

        // 2) 仅送达 / 已读 / 状态未知或空
        for (receipt, read_status, expected) in [
            ("送达", "", "DELIVERED_ONLY"),
            ("已送达", "", "DELIVERED_ONLY"),
            ("", "DELIVERED", "DELIVERED_ONLY"),
            ("已读", "", "ALREADY_READ"),
            ("", "READ", "ALREADY_READ"),
            ("", "", "RECEIPT_UNKNOWN"),
            ("发送中", "", "RECEIPT_UNKNOWN"),
            ("等待对方确认", "", "RECEIPT_UNKNOWN"),
            ("发送失败", "", "RECEIPT_UNKNOWN"),
        ] {
            let mut job = eligible_job();
            job["messages"][0]["receipt"] = json!(receipt);
            job["messages"][0]["read_status"] = json!(read_status);
            let res = evaluate_yesterday_unread(&job, &locks, now);
            assert_eq!(res["status"], "EXCLUDED", "{receipt}/{read_status}: {res}");
            assert_eq!(res["reason"], expected, "{receipt}/{read_status}: {res}");
        }

        // read_status == UNREAD 可作为明确未读
        let mut job = eligible_job();
        job["messages"][0]["receipt"] = json!("");
        job["messages"][0]["read_status"] = json!("UNREAD");
        let res = evaluate_yesterday_unread(&job, &locks, now);
        assert_eq!(res["eligible"], true, "{res}");

        // 3) HR 来信 / 未读角标 / 沟通阶段
        let mut job = eligible_job();
        job["boss_unread_count"] = json!(1);
        assert_eq!(
            evaluate_yesterday_unread(&job, &locks, now)["reason"],
            "HR_REPLIED"
        );
        let mut job = eligible_job();
        job["messages"].as_array_mut().unwrap().push(json!({
            "sender": "HR", "text": "你好", "kind": "text", "preview": false
        }));
        assert_eq!(
            evaluate_yesterday_unread(&job, &locks, now)["reason"],
            "HR_REPLIED"
        );
        let mut job = eligible_job();
        job["messages"].as_array_mut().unwrap().push(json!({
            "sender": "SYSTEM", "kind": "resume_request", "text": "索要简历", "preview": false
        }));
        assert_eq!(
            evaluate_yesterday_unread(&job, &locks, now)["reason"],
            "HR_REPLIED"
        );
        for stage in ["CHATTING", "INTERVIEW", "EXCHANGED"] {
            let mut job = eligible_job();
            job["boss_stage"] = json!(stage);
            assert_eq!(
                evaluate_yesterday_unread(&job, &locks, now)["reason"],
                "HR_REPLIED",
                "{stage}"
            );
        }

        // 4) 岗位失效/拒绝/关闭
        let mut job = eligible_job();
        job["status"] = json!("REJECTED");
        assert_eq!(
            evaluate_yesterday_unread(&job, &locks, now)["reason"],
            "JOB_INACTIVE_OR_REJECTED"
        );
        let mut job = eligible_job();
        job["boss_stage"] = json!("NOT_INTERESTED");
        assert_eq!(
            evaluate_yesterday_unread(&job, &locks, now)["reason"],
            "JOB_INACTIVE_OR_REJECTED"
        );
        for (field, value) in [
            ("platform_stage", "已关闭"),
            ("recruiter_active", "停止招聘"),
            ("job_status", "JOB_UNAVAILABLE"),
            ("job_status", "OFFLINE"),
            ("platform_stage", "职位已下架"),
            ("job_status", "招聘已结束"),
            ("platform_stage", "不合适"),
            ("recruiter_active", "已失效"),
        ] {
            let mut job = eligible_job();
            job[field] = json!(value);
            assert_eq!(
                evaluate_yesterday_unread(&job, &locks, now)["reason"],
                "JOB_INACTIVE_OR_REJECTED",
                "{field}={value}"
            );
        }

        // 5) 拒绝/关闭系统消息
        for text in ["职位已关闭", "停止招聘", "不合适", "岗位已下架", "招聘已结束"] {
            let mut job = eligible_job();
            job["messages"].as_array_mut().unwrap().push(json!({
                "sender": "SYSTEM", "kind": "text", "text": text, "preview": false
            }));
            assert_eq!(
                evaluate_yesterday_unread(&job, &locks, now)["reason"],
                "JOB_INACTIVE_OR_REJECTED",
                "{text}"
            );
        }

        // 6) 空消息 / 全是列表预览
        let job = base_job_with(vec![]);
        assert_eq!(
            evaluate_yesterday_unread(&job, &locks, now)["reason"],
            "PREVIEW_ONLY_UNKNOWN"
        );
        let mut preview_msg = me_msg(yesterday_2136_bj(), "未读", "您好，我是虚构候选人。");
        preview_msg["preview"] = json!(true);
        let job = base_job_with(vec![preview_msg]);
        assert_eq!(
            evaluate_yesterday_unread(&job, &locks, now)["reason"],
            "PREVIEW_ONLY_UNKNOWN"
        );

        // 7) 无 ME 首招呼
        let job = base_job_with(vec![json!({
            "sender": "SYSTEM", "kind": "card", "text": "平台提示", "preview": false
        })]);
        assert_eq!(
            evaluate_yesterday_unread(&job, &locks, now)["reason"],
            "NO_FIRST_GREETING"
        );

        // 8) 已追加跟进消息：第二条文字 / 晚于首条超过 10 分钟 / 跨自然日
        let first_ts = yesterday_2136_bj();
        let mut job = eligible_job();
        job["messages"].as_array_mut().unwrap().push(me_msg(
            first_ts + 60_000,
            "未读",
            "再补充一句，期待进一步沟通。",
        ));
        assert_eq!(
            evaluate_yesterday_unread(&job, &locks, now)["reason"],
            "ALREADY_FOLLOWED_UP"
        );

        // 首轮 1 条文字 + 同轮 1 条图片简历（10 分钟内，均明确未读）仍可入选
        let mut job = eligible_job();
        let mut image_msg = me_msg(first_ts + 60_000, "未读", "[图片]");
        image_msg["kind"] = json!("image");
        job["messages"].as_array_mut().unwrap().push(image_msg);
        let res = evaluate_yesterday_unread(&job, &locks, now);
        assert_eq!(res["eligible"], true, "{res}");

        // 图片消息晚于首条超过 10 分钟 -> 视为已追加
        let mut job = eligible_job();
        let mut image_msg = me_msg(first_ts + 11 * 60_000, "未读", "[图片]");
        image_msg["kind"] = json!("image");
        job["messages"].as_array_mut().unwrap().push(image_msg);
        assert_eq!(
            evaluate_yesterday_unread(&job, &locks, now)["reason"],
            "ALREADY_FOLLOWED_UP"
        );

        // 跨自然日 -> 已追加
        let mut job = eligible_job();
        let mut next_day = me_msg(bj_ms(2026, 12, 29, 0, 5), "未读", "[图片]");
        next_day["kind"] = json!("image");
        job["messages"].as_array_mut().unwrap().push(next_day);
        assert_eq!(
            evaluate_yesterday_unread(&job, &locks, now)["reason"],
            "ALREADY_FOLLOWED_UP"
        );

        // 9) 账本状态
        let mut sent_locks = UnreadFollowupLockView::default();
        sent_locks.sent_thread_keys.insert("peer-1".into());
        let res = evaluate_yesterday_unread(&eligible_job(), &sent_locks, now);
        assert_eq!(res["status"], "FOLLOWED_UP");
        assert_eq!(res["reason"], "ALREADY_FOLLOWED_UP");
        assert_eq!(res["followedUp"], true);

        let mut unknown_locks = UnreadFollowupLockView::default();
        unknown_locks.unknown_thread_keys.insert("peer-1".into());
        let res = evaluate_yesterday_unread(&eligible_job(), &unknown_locks, now);
        assert_eq!(res["status"], "LOCKED_UNKNOWN");
        assert_eq!(res["reason"], "LOCKED_UNKNOWN");
        assert_eq!(res["locked"], true);

        let mut active_locks = UnreadFollowupLockView::default();
        active_locks.active_thread_keys.insert("peer-1".into());
        let res = evaluate_yesterday_unread(&eligible_job(), &active_locks, now);
        assert_eq!(res["status"], "LOCKED_UNKNOWN");
        assert_eq!(res["locked"], true);

        let mut recruiter_locks = UnreadFollowupLockView::default();
        recruiter_locks.sent_recruiter_keys.insert("peer-1".into());
        let res = evaluate_yesterday_unread(&eligible_job(), &recruiter_locks, now);
        assert_eq!(res["status"], "FOLLOWED_UP");
    }

    #[test]
    fn keys_resolve_with_required_priority_and_normalization() {
        // thread key: 消息 peer > external_id > job:{id}
        let job = eligible_job();
        assert_eq!(resolve_thread_key(&job), "peer-1");
        let mut no_peer = eligible_job();
        no_peer["messages"][0].as_object_mut().unwrap().remove("peer");
        assert_eq!(resolve_thread_key(&no_peer), "ext-42");
        no_peer["external_id"] = json!("");
        assert_eq!(resolve_thread_key(&no_peer), "job:42");

        // recruiter key: 消息 peer > external_meta.hr_key > platform|company|recruiter_name
        assert_eq!(resolve_recruiter_key(&job), "peer-1");
        let mut no_peer = eligible_job();
        no_peer["messages"][0].as_object_mut().unwrap().remove("peer");
        no_peer["external_meta"] = json!({"hr_key": "hr-key-9"});
        assert_eq!(resolve_recruiter_key(&no_peer), "hr-key-9");
        no_peer["external_meta"] = json!({});
        assert_eq!(
            resolve_recruiter_key(&no_peer),
            "boss|虚构科技有限公司|林测试"
        );
        no_peer["recruiter_name"] = json!("");
        assert_eq!(resolve_recruiter_key(&no_peer), "");
        no_peer["company_name"] = json!("虚构 科技有限公司！");
        no_peer["recruiter_name"] = json!("林 测试");
        assert_eq!(
            resolve_recruiter_key(&no_peer),
            "boss|虚构科技有限公司！|林测试"
        );
    }

    #[test]
    fn ac04_draft_validation_guards() {
        let job = json!({"job_title": "虚构测试工程师", "company_name": "虚构科技有限公司"});
        let resume = json!({
            "years_label": "2年",
            "skills": ["Python", "接口测试"],
            "summary": "做过订单接口测试",
            "experiences": ["虚构蓝海科技有限公司 测试工程师，负责订单接口回归测试"],
            "raw_text": "虚构蓝海科技有限公司 订单接口回归测试 Python"
        });
        let greeting = "您好，我是虚构候选人，想应聘测试工程师岗位，做过订单接口测试。";

        let valid = "岗位偏重接口自动化测试，我在订单接口回归项目里补充一下 Python 用例实践，期待进一步交流。";
        assert!(
            validate_yesterday_unread_draft(&job, &resume, greeting, valid).is_ok(),
            "合法草稿应通过"
        );

        // 长度
        assert!(validate_yesterday_unread_draft(&job, &resume, greeting, "   ").is_err());
        assert!(validate_yesterday_unread_draft(&job, &resume, greeting, "太短了").is_err());
        let long = format!("您好{}", "测".repeat(160));
        assert!(validate_yesterday_unread_draft(&job, &resume, greeting, &long).is_err());

        // 重复首招呼：完全相等 / 清洗标点空白后相等 / 包含且长度比 >= 0.6 / bigram Dice >= 0.72
        assert!(validate_yesterday_unread_draft(&job, &resume, greeting, greeting).is_err());
        assert!(validate_yesterday_unread_draft(
            &job,
            &resume,
            greeting,
            "您好 我是虚构候选人 想应聘测试工程师岗位 做过订单接口测试"
        )
        .is_err());
        let contains = format!("{greeting}期待交流");
        assert!(validate_yesterday_unread_draft(&job, &resume, greeting, &contains).is_err());
        let near_dup = "您好，我是虚构候选人，想应聘测试工程师岗位，做过订单接口测试和自动化。";
        assert!(validate_yesterday_unread_draft(&job, &resume, greeting, near_dup).is_err());

        // 声称对方已回复
        for bad in [
            "感谢您的回复，我对这个岗位很感兴趣。",
            "收到您的回复后想再补充一下项目经历。",
            "看到您刚才提到测试团队在扩招，想补充我的情况。",
            "您刚才提到团队在招人，我这边补充一下经历。",
            "谢谢您回复，想进一步沟通岗位情况。",
        ] {
            assert!(
                validate_yesterday_unread_draft(&job, &resume, greeting, bad).is_err(),
                "应拦截声称回复: {bad}"
            );
        }

        // 阅读监测/催读
        for bad in [
            "您好，这条消息目前还是未读状态，想提醒您查看一下。",
            "之前发的消息一直没回，想再确认一下岗位情况。",
            "看到您还没查看消息，补充一下我的项目经历。",
            "消息已送达但尚未查看，想再补充一点。",
        ] {
            assert!(
                validate_yesterday_unread_draft(&job, &resume, greeting, bad).is_err(),
                "应拦截阅读监测: {bad}"
            );
        }

        // 附简历/声称已发简历
        for bad in [
            "简历已发，请查收，期待您的反馈。",
            "附上简历一份，期待有机会进一步交流。",
            "想再发一份简历给您参考一下。",
            "重新发一份简历给您看看是否合适。",
        ] {
            assert!(
                validate_yesterday_unread_draft(&job, &resume, greeting, bad).is_err(),
                "应拦截简历附件: {bad}"
            );
        }

        // 占位符/联系方式
        for bad in [
            "您好，我的微信是 abc123，方便沟通。",
            "您好，[岗位]方向和我很匹配，期待交流。",
            "您好，我的手机号 13800138000，请查收。",
            "您好，我的电话随时可以联系，期待交流。",
        ] {
            assert!(
                validate_yesterday_unread_draft(&job, &resume, greeting, bad).is_err(),
                "应拦截联系方式/占位符: {bad}"
            );
        }

        // AC-04：允许礼貌的岗位问题，严禁外部链接
        for good_q in [
            "您好，请问团队目前的测试重点是什么？",
            "您好，想再请教一下，贵司这个岗位目前更侧重接口自动化还是持续集成质量检查？",
        ] {
            assert!(
                validate_yesterday_unread_draft(&job, &resume, greeting, good_q).is_ok(),
                "应允许合法岗位问题: {good_q}"
            );
        }
        for bad in [
            "您好，我的主页 https://example.com 有项目介绍。",
            "您好，详情请访问 www.example.com/demo 查看。",
        ] {
            assert!(
                validate_yesterday_unread_draft(&job, &resume, greeting, bad).is_err(),
                "应拦截外部链接: {bad}"
            );
        }

        // 编造雇主/公司
        for bad in [
            "我之前在虚构银河公司做过接口测试，期待进一步交流。",
            "我之前在虚构银河公司做过测试，想了解岗位情况。",
            "我在虚构银河科技负责过核心项目，期待交流。",
            "曾在虚构银河任职测试工程师，期待交流。",
            "之前在虚构银河工作过，期待交流。",
            "我之前在某知名大厂做过测试，期待进一步交流。",
        ] {
            assert!(
                validate_yesterday_unread_draft(&job, &resume, greeting, bad).is_err(),
                "应拦截编造雇主: {bad}"
            );
        }

        // 简历中真实存在的雇主可通过
        let real_employer = "我之前在虚构蓝海公司做过接口测试，期待进一步交流。";
        assert!(
            validate_yesterday_unread_draft(&job, &resume, greeting, real_employer).is_ok(),
            "简历中真实雇主应通过"
        );
        // 提及目标公司本身不误伤
        let mention_job_company = "想进一步了解虚构科技有限公司测试团队的协作方式。";
        assert!(
            validate_yesterday_unread_draft(&job, &resume, greeting, mention_job_company).is_ok(),
            "提及目标公司应通过"
        );
    }

    #[tokio::test]
    async fn ac05_unconfigured_llm_returns_exact_readable_response() {
        let job = eligible_job();
        let resume = json!({"skills": ["Python"]});
        let messages = extract_messages(&job);
        let settings = HashMap::new();
        let result = generate_yesterday_unread_followup(&job, &resume, &messages, &settings).await;
        assert_eq!(result["scenario"], "yesterday_unread");
        assert_eq!(result["used_llm"], false);
        assert_eq!(result["requires_llm"], true);
        assert_eq!(result["intent_label"], "未配置 AI 模型");
        assert_eq!(result["strategy_tip"], "未配置 AI 模型，可直接手写跟进内容。");
        assert_eq!(result["llm_model"], "");
        assert_eq!(result["llm_error"], "未配置 AI 模型");
        assert_eq!(result["templates"], json!([]));
        assert_eq!(result["autoReplyAllowed"], false);
    }

    fn spawn_mock_llm(
        status_line: &'static str,
        body: String,
    ) -> (
        String,
        Arc<AtomicUsize>,
        Arc<Mutex<String>>,
        Arc<AtomicBool>,
        std::thread::JoinHandle<()>,
    ) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let addr = listener.local_addr().unwrap();
        let counter = Arc::new(AtomicUsize::new(0));
        let prompt_sink = Arc::new(Mutex::new(String::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let c = counter.clone();
        let p = prompt_sink.clone();
        let s = stop.clone();
        let handle = std::thread::spawn(move || {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
            while !s.load(Ordering::SeqCst) && std::time::Instant::now() < deadline {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        c.fetch_add(1, Ordering::SeqCst);
                        let _ = stream.set_nonblocking(false);
                        let mut reader = BufReader::new(stream.try_clone().unwrap());
                        let mut len = 0usize;
                        loop {
                            let mut line = String::new();
                            if reader.read_line(&mut line).unwrap_or(0) == 0 {
                                break;
                            }
                            if line == "\r\n" {
                                break;
                            }
                            if let Some(n) = line.to_lowercase().strip_prefix("content-length:") {
                                len = n.trim().parse().unwrap_or(0);
                            }
                        }
                        let mut bytes = vec![0u8; len];
                        let _ = reader.read_exact(&mut bytes);
                        if let Ok(payload) = serde_json::from_slice::<Value>(&bytes) {
                            if let Some(text) = payload
                                .pointer("/messages/1/content")
                                .and_then(Value::as_str)
                            {
                                if let Ok(mut guard) = p.lock() {
                                    *guard = text.to_string();
                                }
                            }
                        }
                        let _ = write!(
                            stream,
                            "{status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = stream.flush();
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(std::time::Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });
        (
            format!("http://{addr}/v1"),
            counter,
            prompt_sink,
            stop,
            handle,
        )
    }

    fn llm_http_body(content: &str) -> String {
        json!({
            "model": "fiction-model",
            "choices": [{"message": {"content": content}}]
        })
        .to_string()
    }

    fn mock_settings(base: String) -> HashMap<String, String> {
        HashMap::from([
            ("llm_base_url".into(), base),
            ("llm_api_key".into(), "fiction-key".into()),
            ("llm_model".into(), "fiction-model".into()),
        ])
    }

    fn sample_resume() -> Value {
        json!({
            "years_label": "2年",
            "skills": ["Python", "接口测试"],
            "summary": "做过订单接口测试",
            "experiences": ["虚构项目：订单接口回归测试"],
            "raw_text": "订单接口回归测试 Python"
        })
    }

    #[tokio::test]
    async fn ac04_generate_calls_configured_ai_exactly_once_and_validates() {
        let content = json!({
            "intent_label": "昨日未读跟进",
            "strategy_tip": "补充简历中的真实接口测试亮点",
            "text": "岗位偏重接口自动化测试，我补充一下订单接口回归中的 Python 用例实践，期待进一步交流。"
        })
        .to_string();
        let body = llm_http_body(&content);
        let (base, counter, prompt_sink, stop, handle) =
            spawn_mock_llm("HTTP/1.1 200 OK", body);
        let settings = mock_settings(base);
        let job = eligible_job();
        let resume = sample_resume();
        let messages = extract_messages(&job);
        let result =
            generate_yesterday_unread_followup(&job, &resume, &messages, &settings).await;
        stop.store(true, Ordering::SeqCst);
        handle.join().unwrap();

        assert_eq!(counter.load(Ordering::SeqCst), 1, "只能调用 AI 1 次: {result}");
        assert_eq!(result["scenario"], "yesterday_unread");
        assert_eq!(result["used_llm"], true, "{result}");
        assert_eq!(result["llm_model"], "fiction-model");
        assert_eq!(result["response_model"], "fiction-model");
        assert_eq!(result["llm_error"], "");
        assert_eq!(result["autoReplyAllowed"], false);
        let templates = result["templates"].as_array().unwrap();
        assert_eq!(templates.len(), 1);
        assert_eq!(templates[0]["label"], "昨日未读跟进");
        assert_eq!(templates[0]["tag"], "AI草稿");
        let expected_text =
            "岗位偏重接口自动化测试，我补充一下订单接口回归中的 Python 用例实践，期待进一步交流。";
        assert_eq!(templates[0]["text"], expected_text);
        assert_eq!(result["text"], expected_text);

        let prompt = prompt_sink.lock().unwrap().clone();
        assert!(prompt.contains("严禁重复首招呼"), "{prompt}");
        assert!(prompt.contains("严禁声称对方已回复"), "{prompt}");
        assert!(prompt.contains("严禁提及阅读监测"), "{prompt}");
        assert!(prompt.contains("严禁编造"), "{prompt}");
        assert!(prompt.contains("严禁附简历"), "{prompt}");
        assert!(prompt.contains("只输出 1 条"), "{prompt}");
        assert!(prompt.contains("虚构测试工程师"), "{prompt}");
        assert!(prompt.contains("您好，我是虚构候选人，想应聘测试工程师岗位。"), "{prompt}");
        assert!(prompt.contains("订单接口回归测试"), "{prompt}");
    }

    #[tokio::test]
    async fn ac05_magpie_preview_request_sends_32768_tokens_and_low_reasoning() {
        let content = json!({
            "intent_label": "昨日未读跟进",
            "strategy_tip": "补充简历中的真实接口测试亮点",
            "text": "岗位偏重接口自动化测试，我补充一下订单接口回归中的 Python 用例实践，期待进一步交流。"
        })
        .to_string();
        let body = llm_http_body(&content);
        for (magpie_preview, model) in [(true, "group/free"), (false, "third-party-model")] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let base = format!("http://{}/v1", listener.local_addr().unwrap());
            let reply_body = body.clone();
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
                if magpie_preview {
                    assert_eq!(payload["max_tokens"], 32768, "{payload}");
                    assert_eq!(payload["reasoning_effort"], "low", "{payload}");
                } else {
                    assert_eq!(payload["max_tokens"], 8192, "{payload}");
                    assert!(payload.get("reasoning_effort").is_none(), "{payload}");
                }
                write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    reply_body.len(),
                    reply_body
                )
                .unwrap();
                stream.flush().unwrap();
            });
            let mut settings = mock_settings(base);
            settings.insert("llm_model".into(), model.into());
            if magpie_preview {
                settings.insert("_preview_free".into(), String::new());
            }
            let job = eligible_job();
            let resume = sample_resume();
            let messages = extract_messages(&job);
            let result =
                generate_yesterday_unread_followup(&job, &resume, &messages, &settings).await;
            worker.join().unwrap();
            assert_eq!(result["used_llm"], true, "{result}");
            assert_eq!(result["llm_error"], "", "{result}");
        }
    }

    #[tokio::test]
    async fn ac05_invalid_llm_draft_is_rejected_without_fallback_template() {
        let content = json!({
            "intent_label": "昨日未读跟进",
            "strategy_tip": "测试",
            "text": "感谢您的回复，我补充一下订单接口测试的项目经历。"
        })
        .to_string();
        let body = llm_http_body(&content);
        let (base, counter, _prompt, stop, handle) =
            spawn_mock_llm("HTTP/1.1 200 OK", body);
        let settings = mock_settings(base);
        let job = eligible_job();
        let resume = sample_resume();
        let messages = extract_messages(&job);
        let result =
            generate_yesterday_unread_followup(&job, &resume, &messages, &settings).await;
        stop.store(true, Ordering::SeqCst);
        handle.join().unwrap();

        assert_eq!(counter.load(Ordering::SeqCst), 1);
        assert_eq!(result["used_llm"], false, "{result}");
        assert_eq!(result["templates"], json!([]));
        assert!(
            result["llm_error"].as_str().unwrap_or("").contains("未通过内容校验"),
            "{result}"
        );
    }

    #[tokio::test]
    async fn ac05_http_error_and_empty_response_fail_cleanly() {
        let body = "upstream failed".to_string();
        let (base, counter, _prompt, stop, handle) =
            spawn_mock_llm("HTTP/1.1 502 Bad Gateway", body);
        let mut settings = mock_settings(base);
        settings.insert("_preview_free".into(), String::new());
        let job = eligible_job();
        let resume = sample_resume();
        let messages = extract_messages(&job);
        let result =
            generate_yesterday_unread_followup(&job, &resume, &messages, &settings).await;
        stop.store(true, Ordering::SeqCst);
        handle.join().unwrap();
        assert_eq!(counter.load(Ordering::SeqCst), 1);
        assert_eq!(result["used_llm"], false, "{result}");
        assert_eq!(result["templates"], json!([]));
        assert_eq!(result["llm_error"], "HTTP 502");

        let body = json!({
            "model": "fiction-model",
            "choices": [{"message": {"content": ""}}]
        })
        .to_string();
        let (base, counter, _prompt, stop, handle) =
            spawn_mock_llm("HTTP/1.1 200 OK", body);
        let settings = mock_settings(base);
        let result =
            generate_yesterday_unread_followup(&job, &resume, &messages, &settings).await;
        stop.store(true, Ordering::SeqCst);
        handle.join().unwrap();
        assert_eq!(counter.load(Ordering::SeqCst), 1);
        assert_eq!(result["used_llm"], false, "{result}");
        assert_eq!(result["templates"], json!([]));
        assert!(!result["llm_error"].as_str().unwrap_or("").is_empty());
    }

    fn claim_req(thread: &str, recruiter: &str) -> ClaimFollowupRequest {
        ClaimFollowupRequest {
            profile_id: "profile-1".into(),
            platform: "boss".into(),
            thread_key: thread.into(),
            recruiter_key: recruiter.into(),
            job_id: Some(42),
            receipt_before: "未读".into(),
            draft_text: "测试草稿".into(),
        }
    }

    #[test]
    fn ac08_sqlite_ledger_claim_lock_and_conflict_resolution() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();
        init_schema(&conn).unwrap(); // 幂等

        // 首次占位 PENDING
        let id1 = claim_attempt(&conn, &claim_req("peer-1", "peer-1")).unwrap();
        let view = load_lock_view(&conn, "profile-1", "boss");
        assert!(view.active_thread_keys.contains("peer-1"));
        assert!(view.active_recruiter_keys.contains("peer-1"));
        // 快速双击/并发重入 -> IN_FLIGHT_PENDING
        assert_eq!(
            claim_attempt(&conn, &claim_req("peer-1", "peer-1")),
            Err(FollowupConflict::InFlightPending)
        );
        // 同招聘者跨任务会话 -> 仍被拦截
        assert_eq!(
            claim_attempt(&conn, &claim_req("peer-other", "peer-1")),
            Err(FollowupConflict::InFlightPending)
        );

        // 标记 SENT -> 后续重入 ALREADY_SENT
        mark_sent(&conn, id1, "未读", "CONFIRMED_SENT").unwrap();
        let view = load_lock_view(&conn, "profile-1", "boss");
        assert!(view.sent_thread_keys.contains("peer-1"));
        assert!(view.sent_recruiter_keys.contains("peer-1"));
        assert!(!view.active_thread_keys.contains("peer-1"));
        assert_eq!(
            claim_attempt(&conn, &claim_req("peer-1", "peer-1")),
            Err(FollowupConflict::AlreadySent)
        );
        assert_eq!(
            claim_attempt(&conn, &claim_req("peer-other", "peer-1")),
            Err(FollowupConflict::AlreadySent)
        );

        // 未知回执 -> UNKNOWN 锁，重入 LOCKED_UNKNOWN
        let id2 = claim_attempt(&conn, &claim_req("peer-2", "peer-2")).unwrap();
        mark_unknown(&conn, id2, "SEND_TIMEOUT").unwrap();
        let view = load_lock_view(&conn, "profile-1", "boss");
        assert!(view.unknown_thread_keys.contains("peer-2"));
        assert!(view.unknown_recruiter_keys.contains("peer-2"));
        assert_eq!(
            claim_attempt(&conn, &claim_req("peer-2", "peer-2")),
            Err(FollowupConflict::LockedUnknown)
        );

        // 取消占位后释放唯一约束，可重新占位
        let id3 = claim_attempt(&conn, &claim_req("peer-3", "peer-3")).unwrap();
        mark_cancelled(&conn, id3, "USER_CANCELLED").unwrap();
        let view = load_lock_view(&conn, "profile-1", "boss");
        assert!(!view.active_thread_keys.contains("peer-3"));
        let id4 = claim_attempt(&conn, &claim_req("peer-3", "peer-3")).unwrap();
        assert!(id4 > id3);

        // 空 recruiter_key 不触发招聘者维度唯一约束
        let mut req_a = claim_req("peer-a", "");
        req_a.recruiter_key.clear();
        let mut req_b = claim_req("peer-b", "");
        req_b.recruiter_key.clear();
        assert!(claim_attempt(&conn, &req_a).is_ok());
        assert!(claim_attempt(&conn, &req_b).is_ok());

        // profile/platform 隔离
        let mut other_profile = claim_req("peer-1", "peer-1");
        other_profile.profile_id = "profile-2".into();
        assert!(claim_attempt(&conn, &other_profile).is_ok());
        let mut other_platform = claim_req("peer-1", "peer-1");
        other_platform.platform = "zhaopin".into();
        assert!(claim_attempt(&conn, &other_platform).is_ok());

        // 账本列表
        let rows = list_ledger_for_profile(&conn, "profile-1");
        assert!(!rows.is_empty());
        assert!(rows.iter().any(|r| r["status"] == "SENT" && r["id"] == id1));
        assert!(rows.iter().any(|r| r["status"] == "UNKNOWN" && r["id"] == id2));
        assert!(rows.iter().any(|r| r["status"] == "CANCELLED" && r["id"] == id3));

        // 更新不存在的记录返回错误
        assert!(mark_sent(&conn, 999_999, "未读", "x").is_err());
        assert!(mark_unknown(&conn, 999_999, "x").is_err());
        assert!(mark_cancelled(&conn, 999_999, "x").is_err());
    }

    #[test]
    fn ac08_ledger_survives_restart_on_disk() {
        let path = std::env::temp_dir().join(format!(
            "offerrouter_unread_followup_{}_{}.db",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let _ = std::fs::remove_file(&path);
        {
            let conn = Connection::open(&path).unwrap();
            init_schema(&conn).unwrap();
            let id = claim_attempt(&conn, &claim_req("peer-1", "peer-1")).unwrap();
            mark_sent(&conn, id, "未读", "CONFIRMED_SENT").unwrap();
        }
        {
            let conn = Connection::open(&path).unwrap();
            init_schema(&conn).unwrap();
            let view = load_lock_view(&conn, "profile-1", "boss");
            assert!(view.sent_thread_keys.contains("peer-1"));
            assert!(view.sent_recruiter_keys.contains("peer-1"));
            assert_eq!(
                claim_attempt(&conn, &claim_req("peer-1", "peer-1")),
                Err(FollowupConflict::AlreadySent)
            );
        }
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(path.with_extension("db-wal"));
        let _ = std::fs::remove_file(path.with_extension("db-shm"));
    }
}
