//! Isolated email notification engine for OfferRouter.
//!
//! This module owns its own SQLite state file (`email_notify_state.db`) under the
//! OfferRouter data directory, so it does not require changes to the production
//! router schema or the in-flight auto-greet / reply-monitor files.
//!
//! Categories and mandatory contiguous subject tokens:
//! - 面试/笔试邀请       -> ORJobInvite7Q92  (立即)
//! - HR 主动联系/询问意向 -> ORJobContact7Q92 (立即)
//! - 普通回复 / 异常      -> ORJobReply7Q92   (普通回复每 30 分钟合并；异常去重后立即)
//! - 拒绝/不合适 + 投递统计 -> ORJobDaily7Q92   (每晚合并一封)

use chrono::{DateTime, Duration as ChronoDuration, FixedOffset, Local, Timelike, Utc};
use regex::Regex;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration as StdDuration;

use crate::db::{Database, JobFilter};

pub const TOKEN_INVITE: &str = "ORJobInvite7Q92";
pub const TOKEN_CONTACT: &str = "ORJobContact7Q92";
pub const TOKEN_REPLY: &str = "ORJobReply7Q92";
pub const TOKEN_DAILY: &str = "ORJobDaily7Q92";

pub const CATEGORY_INVITE: &str = "INVITE";
pub const CATEGORY_CONTACT: &str = "CONTACT";
pub const CATEGORY_REPLY: &str = "REPLY";
pub const CATEGORY_ANOMALY: &str = "ANOMALY";
pub const CATEGORY_REJECTION: &str = "REJECTION";
pub const CATEGORY_DAILY: &str = "DAILY";

const MAX_LISTED_ITEMS: usize = 20;
const MAX_BODY_CHARS: usize = 6000;
const MAX_SNIPPET_CHARS: usize = 120;
const MAX_COMPANY_CHARS: usize = 60;
const MAX_TITLE_CHARS: usize = 80;
const MAX_HR_CHARS: usize = 40;
const DEFAULT_DAILY_TIME: &str = "21:30";

static ENGINE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static DISPATCH_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static SCHEDULER_STARTED: AtomicBool = AtomicBool::new(false);

fn engine_lock() -> &'static Mutex<()> {
    ENGINE_LOCK.get_or_init(|| Mutex::new(()))
}

fn dispatch_lock() -> &'static Mutex<()> {
    DISPATCH_LOCK.get_or_init(|| Mutex::new(()))
}

#[derive(Debug, Clone, Default)]
pub struct TickReport {
    pub new_candidates: usize,
    pub accepted_items: usize,
    pub queued_ordinary: usize,
    pub queued_rejections: usize,
    pub absorbed_ordinary: usize,
    pub immediate_batches: usize,
    pub anomaly_batches: usize,
    pub ordinary_batches: usize,
    pub daily_batches: usize,
    pub outbox_created: usize,
    pub sent: usize,
    pub failed: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Category {
    Ignore,
    Invite,
    Contact,
    Ordinary,
    Rejection,
    Anomaly,
}

#[derive(Debug, Clone)]
struct Candidate {
    event_key: String,
    category: Category,
    hr_key: String,
    platform: String,
    job_id: Option<i64>,
    company: String,
    title: String,
    hr_name: String,
    snippet: String,
    anomaly_key: Option<String>,
    anomaly_label: String,
}

#[derive(Debug, Clone)]
struct ImmediateGroup {
    hr_key: String,
    category: Category,
    platform: String,
    company: String,
    title: String,
    hr_name: String,
    snippet: String,
    msg_count: usize,
}

#[derive(Debug, Clone)]
struct PendingRow {
    id: i64,
    hr_key: String,
    platform: String,
    company: String,
    title: String,
    hr_name: String,
    snippet: String,
    msg_count: i64,
    due_at: String,
    last_seen_at: String,
}

#[derive(Debug, Default)]
struct DeliveryStats {
    sent_today: usize,
    first_today: usize,
    followup_today: usize,
    by_platform: Vec<(String, usize)>,
    total_jobs: usize,
    cumulative_contacted: usize,
    cumulative_replied: usize,
    cumulative_interview: usize,
    cumulative_rejected: usize,
}

fn state_db_path(db: &Database) -> PathBuf {
    db.data_dir.join("email_notify_state.db")
}

fn iso_at(now: &DateTime<FixedOffset>) -> String {
    now.with_timezone(&Utc)
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn parse_iso(raw: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(raw.trim())
        .ok()
        .map(|d| d.with_timezone(&Utc))
}

fn hash_hex(raw: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(raw.as_bytes());
    let bytes = hasher.finalize();
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes.iter().take(16) {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

fn clean(raw: &str, max_chars: usize) -> String {
    super::sanitize_text(raw, max_chars)
}

fn local_date_of_utc(iso: &str, offset_secs: i64) -> Option<String> {
    let dt = parse_iso(iso)?;
    Some(
        (dt + ChronoDuration::seconds(offset_secs))
            .format("%Y-%m-%d")
            .to_string(),
    )
}

fn parse_hhmm_minutes(raw: &str) -> Option<i64> {
    let (h, m) = raw.trim().split_once(':')?;
    let h: i64 = h.trim().parse().ok()?;
    let m: i64 = m.trim().parse().ok()?;
    if (0..=23).contains(&h) && (0..=59).contains(&m) {
        Some(h * 60 + m)
    } else {
        None
    }
}

fn platform_display(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "OfferRouter".to_string();
    }
    let norm = crate::platform_sync::normalize_platform(trimmed);
    clean(crate::platform_sync::platform_label(&norm), 24)
}

fn open_state(db: &Database) -> Result<Connection, String> {
    std::fs::create_dir_all(&db.data_dir).map_err(|e| format!("create_state_dir: {e}"))?;
    let conn = Connection::open(state_db_path(db)).map_err(|e| format!("open_state_db: {e}"))?;
    conn.busy_timeout(StdDuration::from_secs(5))
        .map_err(|e| format!("busy_timeout: {e}"))?;
    conn.execute_batch(
        r#"
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA foreign_keys = ON;
        CREATE TABLE IF NOT EXISTS meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS seen (
            dedupe_key TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'SEEN',
            first_seen_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS pending (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            category TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'QUEUED',
            hr_key TEXT NOT NULL DEFAULT '',
            platform TEXT NOT NULL DEFAULT '',
            job_id INTEGER,
            company_name TEXT NOT NULL DEFAULT '',
            job_title TEXT NOT NULL DEFAULT '',
            hr_name TEXT NOT NULL DEFAULT '',
            snippet TEXT NOT NULL DEFAULT '',
            msg_count INTEGER NOT NULL DEFAULT 0,
            day TEXT NOT NULL DEFAULT '',
            due_at TEXT NOT NULL DEFAULT '',
            batch_id TEXT NOT NULL DEFAULT '',
            first_seen_at TEXT NOT NULL,
            last_seen_at TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_pending_lookup ON pending(category, status, hr_key);
        CREATE INDEX IF NOT EXISTS idx_pending_due ON pending(category, status, due_at);
        CREATE TABLE IF NOT EXISTS outbox (
            batch_id TEXT PRIMARY KEY,
            category TEXT NOT NULL,
            subject_token TEXT NOT NULL,
            subject TEXT NOT NULL,
            body TEXT NOT NULL,
            item_count INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'PENDING',
            error TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_outbox_status ON outbox(status);
        CREATE TABLE IF NOT EXISTS hr_burst (
            hr_key TEXT PRIMARY KEY,
            last_immediate_at TEXT NOT NULL
        );
        "#,
    )
    .map_err(|e| format!("init_state_schema: {e}"))?;
    Ok(conn)
}

fn meta_get(conn: &Connection, key: &str) -> Result<Option<String>, String> {
    conn.query_row("SELECT value FROM meta WHERE key = ?1", params![key], |r| {
        r.get::<_, String>(0)
    })
    .optional()
    .map_err(|e| e.to_string())
}

fn meta_set(conn: &Connection, key: &str, value: &str) -> Result<(), String> {
    conn.execute(
        "INSERT INTO meta(key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn seen_contains(conn: &Connection, key: &str) -> Result<bool, String> {
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM seen WHERE dedupe_key = ?1",
            params![key],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    Ok(found.is_some())
}

fn mark_seen(conn: &Connection, key: &str, kind: &str, now_s: &str) -> Result<bool, String> {
    let changed = conn
        .execute(
            "INSERT OR IGNORE INTO seen(dedupe_key, kind, status, first_seen_at)
             VALUES (?1, ?2, 'SEEN', ?3)",
            params![key, kind, now_s],
        )
        .map_err(|e| e.to_string())?;
    Ok(changed > 0)
}

fn job_is_rejected(job: &Value) -> bool {
    let status = job.get("status").and_then(Value::as_str).unwrap_or("");
    let boss_stage = job.get("boss_stage").and_then(Value::as_str).unwrap_or("");
    let plat_stage = job.get("platform_stage").and_then(Value::as_str).unwrap_or("");
    status == "REJECTED"
        || boss_stage == "NOT_INTERESTED"
        || plat_stage.contains("不合适")
        || plat_stage.contains("流程结束")
        || plat_stage.contains("停止招聘")
}

fn ensure_initialized_tx(
    tx: &Transaction<'_>,
    db: &Database,
    now: &DateTime<FixedOffset>,
    explicit_events: &[Value],
) -> Result<(), String> {
    if meta_get(tx, "initialized")?.as_deref() == Some("1") {
        return Ok(());
    }
    let now_s = iso_at(now);
    let max_id = db
        .list_sync_events(1)
        .first()
        .and_then(|e| e.get("id").and_then(Value::as_i64))
        .unwrap_or(0);
    let explicit_min = explicit_events
        .iter()
        .filter_map(|e| e.get("id").and_then(Value::as_i64))
        .filter(|id| *id > 0)
        .min();
    // First activation without explicit new events: baseline at the current max
    // event id so old history is never emailed. First activation inside a sync
    // hook may include newly inserted events; baseline just before them.
    let baseline = match explicit_min {
        Some(min_id) => (min_id - 1).max(0),
        None => max_id,
    };
    for row in db.list_event_email_log(5000) {
        if let Some(id) = row.get("event_id").and_then(Value::as_i64) {
            mark_seen(tx, &format!("legacy_event:{id}"), "legacy", &now_s)?;
        }
    }
    // Old rejected jobs are history only; new rejections are queued after init.
    for job in db.get_jobs(&JobFilter::default()) {
        if job_is_rejected(&job) {
            if let Some(id) = job.get("id").and_then(Value::as_i64) {
                mark_seen(tx, &format!("reject:job:{id}"), "reject_baseline", &now_s)?;
            }
        }
    }
    meta_set(tx, "initialized", "1")?;
    meta_set(tx, "cursor", &baseline.to_string())?;
    meta_set(tx, "initialized_at", &now_s)?;
    Ok(())
}

fn re_reject() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)不合适|暂不匹配|暂不合适|不匹配|未通过|遗憾|感谢您的投递|感谢投递|已招满|停止招聘|岗位关闭|职位关闭|流程结束|已结束|已终止|不予录用|人才库|暂不考虑|无法安排|不再推进|简历未通过|不符合")
            .unwrap()
    })
}

fn re_invite_strong() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)面试邀请|邀请面试|面试邀约|邀约面试|约面|约个面|安排面试|预约面试|视频面试|现场面试|电话面试|线上面试|线下面试|面试通知|面试时间|面试安排|参加面试|方便面试|能面试|可以面试|面试吗|面试一下|笔试邀请|邀请笔试|在线笔试|笔试通知|安排笔试|参加笔试|笔试时间|笔试安排|笔试吗|在线测评|测评邀请|测评通知|安排测评|参加测评|录用通知|发放offer|\boffer\b")
            .unwrap()
    })
}

fn re_invite_soft() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"面试|笔试|测评|录用").unwrap())
}

fn re_invite_exclude() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"面试官|面试结果|面试反馈|面试评价|面试未通过|面试不通过|面试没过")
            .unwrap()
    })
}

fn re_contact() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)主动联系|有意向|意向|感兴趣|还在看机会|看机会|考虑一下|考虑我们|考虑这个|是否考虑|方便聊|聊聊|沟通一下|方便沟通|想了解|了解一下你的|期望薪资|薪资要求|薪资期望|到岗时间|什么时候到岗|目前在职|是否在职|在职状态|能接受|简历方便|发.*简历|发份简历|看看简历|索要简历|联系方式|加个微信|微信号|电话多少|方便电话")
            .unwrap()
    })
}

fn re_read_only() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)^(?:\[?已读\]?|对方已读|消息已读|已读回执|read|seen)[。.!！\s]*$")
            .unwrap()
    })
}

fn re_greet_success() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"自动首招呼已确认发送|招呼成功|首招呼已发送|已发送首招呼|打招呼成功|首招呼成功")
            .unwrap()
    })
}

fn text_has_invite(text: &str) -> bool {
    if re_invite_strong().is_match(text) {
        return true;
    }
    re_invite_soft().is_match(text) && !re_invite_exclude().is_match(text)
}

fn extract_message_text(summary: &str) -> String {
    let trimmed = summary.trim();
    if let Some((_, tail)) = trimmed.rsplit_once('：') {
        let tail = tail.trim();
        if !tail.is_empty() {
            return tail.to_string();
        }
    }
    if let Some((_, tail)) = trimmed.rsplit_once(": ") {
        let tail = tail.trim();
        if !tail.is_empty() {
            return tail.to_string();
        }
    }
    trimmed.to_string()
}

fn is_hr_initiated(job: &Value) -> bool {
    let Some(msgs) = job.get("chat_messages").and_then(Value::as_array) else {
        return false;
    };
    let mut has_hr = false;
    for m in msgs {
        let sender = m.get("sender").and_then(Value::as_str).unwrap_or("");
        if sender == "ME" {
            return false;
        }
        if sender == "HR" {
            has_hr = true;
        }
    }
    has_hr
}

fn make_hr_key(
    platform: &str,
    job_id: Option<i64>,
    ext_id: &str,
    hr_name: &str,
    company: &str,
    title: &str,
) -> String {
    hash_hex(&format!(
        "{}|{}|{}|{}|{}|{}",
        platform,
        job_id.map(|x| x.to_string()).unwrap_or_default(),
        ext_id,
        hr_name,
        company,
        title
    ))
}

fn classify_event(db: &Database, ev: &Value) -> Candidate {
    let event_type = ev
        .get("event_type")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let et = event_type.to_ascii_uppercase();
    let summary = ev
        .get("summary")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let payload = ev.get("payload").cloned().unwrap_or_else(|| json!({}));
    let platform = ev
        .get("platform")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let job_id = ev.get("job_id").and_then(Value::as_i64);
    let job = job_id.and_then(|id| db.get_job_by_id(id));

    let job_status = job
        .as_ref()
        .and_then(|j| j.get("status"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let job_rejected = job.as_ref().is_some_and(job_is_rejected);
    let company = ev
        .get("company_name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| {
            job.as_ref()
                .and_then(|j| j.get("company_name"))
                .and_then(Value::as_str)
                .map(String::from)
        })
        .unwrap_or_else(|| "未知公司".to_string());
    let title = ev
        .get("job_title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| {
            job.as_ref()
                .and_then(|j| j.get("job_title"))
                .and_then(Value::as_str)
                .map(String::from)
        })
        .unwrap_or_else(|| "未知岗位".to_string());
    let hr_name = job
        .as_ref()
        .and_then(|j| j.get("recruiter_name"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| {
            payload
                .get("recruiter_name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
        })
        .unwrap_or_else(|| "HR".to_string());
    let ext_id = job
        .as_ref()
        .and_then(|j| j.get("external_id"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let hr_key = make_hr_key(&platform, job_id, ext_id, &hr_name, &company, &title);

    let fallback_text = payload
        .get("text")
        .or_else(|| payload.get("message"))
        .or_else(|| payload.get("last_msg"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let mut text = extract_message_text(summary);
    if text.is_empty() {
        text = fallback_text.trim().to_string();
    }
    let snippet = clean(
        if text.trim().is_empty() { summary } else { &text },
        MAX_SNIPPET_CHARS,
    );

    let mut candidate = Candidate {
        event_key: String::new(),
        category: Category::Ignore,
        hr_key,
        platform,
        job_id,
        company,
        title,
        hr_name,
        snippet,
        anomaly_key: None,
        anomaly_label: event_type.to_string(),
    };

    // Non-HR sender metadata (when present) must never trigger notifications.
    let sender = payload
        .get("sender")
        .or_else(|| payload.get("last_sender"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if !sender.is_empty()
        && !sender.eq_ignore_ascii_case("HR")
        && matches!(
            sender.to_ascii_uppercase().as_str(),
            "ME" | "SYSTEM" | "UNKNOWN" | "SELF"
        )
    {
        return candidate;
    }

    if et == "UNREAD_INCREASED"
        || matches!(
            et.as_str(),
            "MARKED_READ" | "READ_RECEIPT" | "MESSAGE_READ" | "READ" | "ALREADY_READ"
        )
    {
        return candidate;
    }
    if payload.get("read").and_then(Value::as_bool) == Some(true) {
        return candidate;
    }

    // Anomalies are recognized before greet-success filtering so failed greet
    // events can still be surfaced (successful greet events stay silent).
    let is_anomaly = et.contains("BREAKER")
        || et.contains("VERIFICATION")
        || et.contains("AUTH_EXPIRED")
        || et.contains("ERROR")
        || et.contains("FAIL")
        || et.contains("ANOMALY")
        || et.contains("RISK")
        || et.contains("UNKNOWN")
        || et.contains("CHECK_HISTORY")
        || et.contains("TIMEOUT")
        || et.contains("EXCEPTION");
    if is_anomaly {
        candidate.category = Category::Anomaly;
        candidate.anomaly_label = if event_type.is_empty() {
            "异常".to_string()
        } else {
            event_type.to_string()
        };
        let normalized = summary.split_whitespace().collect::<Vec<_>>().join(" ");
        candidate.anomaly_key = Some(format!(
            "anomaly:{}:{}:{}",
            if candidate.platform.is_empty() {
                "unknown"
            } else {
                &candidate.platform
            },
            et,
            hash_hex(&normalized)
        ));
        candidate.snippet = clean(summary, 160);
        return candidate;
    }

    if et.contains("GREET") {
        return candidate;
    }
    if re_read_only().is_match(text.trim()) || re_greet_success().is_match(&text) {
        return candidate;
    }

    // Rejection/unsuitable takes precedence over ordinary reply and stage text.
    if job_rejected
        || re_reject().is_match(&text)
        || re_reject().is_match(summary)
        || et.contains("REJECT")
        || et.contains("NOT_INTERESTED")
        || et.contains("UNSUITABLE")
    {
        candidate.category = Category::Rejection;
        return candidate;
    }

    if et == "INTERVIEW_INVITE" || et.contains("INVITE") || et.contains("EXAM") {
        candidate.category = Category::Invite;
        return candidate;
    }
    if text_has_invite(&text) || text_has_invite(summary) {
        candidate.category = Category::Invite;
        return candidate;
    }

    let reply_like = et.contains("NEW_REPLY")
        || et.contains("REPLY")
        || et.contains("MESSAGE")
        || et.contains("CONTACT")
        || et.contains("INTENT");
    if reply_like && re_contact().is_match(&text) {
        candidate.category = Category::Contact;
        return candidate;
    }
    if reply_like && job.as_ref().is_some_and(is_hr_initiated) && !text.trim().is_empty() {
        candidate.category = Category::Contact;
        return candidate;
    }
    if et.contains("CONTACT") || et.contains("INTENT") {
        candidate.category = Category::Contact;
        return candidate;
    }
    if reply_like && job_status != "REJECTED" && !text.trim().is_empty() {
        candidate.category = Category::Ordinary;
    }
    candidate
}

fn create_outbox(
    tx: &Transaction<'_>,
    category: &str,
    token: &str,
    subject: &str,
    body: &str,
    item_count: usize,
    now_s: &str,
) -> Result<String, String> {
    let safe_subject: String = subject
        .replace(['\r', '\n'], " ")
        .chars()
        .filter(|c| !c.is_control())
        .collect();
    let batch_id = format!(
        "{}-{}-{:016x}",
        category.to_lowercase(),
        Utc::now().timestamp_millis(),
        rand::random::<u64>()
    );
    tx.execute(
        "INSERT INTO outbox(batch_id, category, subject_token, subject, body, item_count, status, error, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'PENDING', '', ?7, ?7)",
        params![
            batch_id,
            category,
            token,
            safe_subject,
            body,
            item_count as i64,
            now_s
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(batch_id)
}

fn append_limited(body: &mut String, line: &str, max_chars: usize) -> bool {
    if body.chars().count() + line.chars().count() > max_chars {
        return false;
    }
    body.push_str(line);
    true
}

fn render_immediate_email(groups: &[ImmediateGroup], now: &DateTime<FixedOffset>) -> String {
    let category_label = if groups.first().map(|g| &g.category) == Some(&Category::Invite) {
        "面试/笔试通知（发现即通知）"
    } else {
        "HR 主动联系 / 意向询问（发现即通知）"
    };
    let mut body = String::new();
    body.push_str(&format!("OfferRouter {category_label}\n"));
    body.push_str("仅发送简短摘要，不读取或发送完整聊天；完整聊天仅保存在本地 OfferRouter；本邮件不自动回复。\n");
    body.push_str(&format!("生成时间：{}\n", clean(&now.format("%Y-%m-%d %H:%M").to_string(), 32)));
    body.push_str("----------------------------------------\n");
    let mut included = 0usize;
    for g in groups.iter().take(MAX_LISTED_ITEMS) {
        let line = format!(
            "{}. 【{}】{} · {} — {}：{}（合并 {} 条消息）\n",
            included + 1,
            platform_display(&g.platform),
            clean(&g.company, MAX_COMPANY_CHARS),
            clean(&g.title, MAX_TITLE_CHARS),
            clean(&g.hr_name, MAX_HR_CHARS),
            if g.snippet.is_empty() {
                "（无摘要）".to_string()
            } else {
                clean(&g.snippet, MAX_SNIPPET_CHARS)
            },
            g.msg_count
        );
        if !append_limited(&mut body, &line, MAX_BODY_CHARS) {
            break;
        }
        included += 1;
    }
    if groups.len() > included {
        body.push_str(&format!("（另有 {} 条会话未在摘要展开，请打开 OfferRouter 查看）\n", groups.len() - included));
    }
    body.push_str("----------------------------------------\n请打开 OfferRouter 查看完整会话。\n");
    body
}

fn render_ordinary_email(rows: &[PendingRow], now: &DateTime<FixedOffset>) -> String {
    let mut body = String::new();
    body.push_str("OfferRouter 普通回复汇总（每 30 分钟合并；同一 HR 连发已合并）\n");
    body.push_str("仅发送简短摘要，不读取或发送完整聊天；完整聊天仅保存在本地 OfferRouter；本邮件不自动回复。\n");
    body.push_str(&format!("生成时间：{}\n", clean(&now.format("%Y-%m-%d %H:%M").to_string(), 32)));
    body.push_str("----------------------------------------\n");
    let mut included = 0usize;
    for r in rows.iter().take(MAX_LISTED_ITEMS) {
        let line = format!(
            "{}. 【{}】{} · {} — {}：{}（合并 {} 条消息）\n",
            included + 1,
            platform_display(&r.platform),
            clean(&r.company, MAX_COMPANY_CHARS),
            clean(&r.title, MAX_TITLE_CHARS),
            clean(&r.hr_name, MAX_HR_CHARS),
            if r.snippet.is_empty() {
                "（无摘要）".to_string()
            } else {
                clean(&r.snippet, MAX_SNIPPET_CHARS)
            },
            r.msg_count
        );
        if !append_limited(&mut body, &line, MAX_BODY_CHARS) {
            break;
        }
        included += 1;
    }
    if rows.len() > included {
        body.push_str(&format!("（另有 {} 条会话未在摘要展开，请打开 OfferRouter 查看）\n", rows.len() - included));
    }
    body.push_str("----------------------------------------\n请打开 OfferRouter 查看完整会话。\n");
    body
}

fn render_anomaly_email(items: &[Candidate], now: &DateTime<FixedOffset>) -> String {
    let mut body = String::new();
    body.push_str("OfferRouter 异常提醒（重复异常已去重）\n");
    body.push_str("仅发送简短摘要，不读取或发送完整聊天；本邮件不自动回复。\n");
    body.push_str(&format!("生成时间：{}\n", clean(&now.format("%Y-%m-%d %H:%M").to_string(), 32)));
    body.push_str("----------------------------------------\n");
    let mut included = 0usize;
    for c in items.iter().take(MAX_LISTED_ITEMS) {
        let line = format!(
            "{}. [{}] 【{}】{} · {} — {}\n",
            included + 1,
            clean(&c.anomaly_label, 32),
            platform_display(&c.platform),
            clean(&c.company, MAX_COMPANY_CHARS),
            clean(&c.title, MAX_TITLE_CHARS),
            if c.snippet.is_empty() {
                "（无摘要）".to_string()
            } else {
                clean(&c.snippet, 160)
            }
        );
        if !append_limited(&mut body, &line, MAX_BODY_CHARS) {
            break;
        }
        included += 1;
    }
    if items.len() > included {
        body.push_str(&format!("（另有 {} 条异常未在摘要展开，请打开 OfferRouter 查看）\n", items.len() - included));
    }
    body.push_str("----------------------------------------\n请打开 OfferRouter 查看平台状态。\n");
    body
}

fn compute_delivery_stats(
    db: &Database,
    now: &DateTime<FixedOffset>,
    today: &str,
) -> DeliveryStats {
    let offset = now.offset().local_minus_utc() as i64;
    let mut stats = DeliveryStats::default();
    let mut by_map: HashMap<String, usize> = HashMap::new();
    for log in db.list_delivery_logs(5000) {
        let created = log.get("created_at").and_then(Value::as_str).unwrap_or("");
        if local_date_of_utc(created, offset).as_deref() != Some(today) {
            continue;
        }
        let status = log.get("status").and_then(Value::as_str).unwrap_or("");
        if !matches!(status, "SENT" | "DELIVERED") {
            continue;
        }
        let action = log.get("action").and_then(Value::as_str).unwrap_or("");
        if matches!(
            action,
            "BOSS_HISTORY_SYNC"
                | "PLATFORM_SYNC"
                | "MANUAL_SYNC"
                | "JOB_STATUS"
                | "EMAIL_DRAFT_IMPORT"
                | "PLATFORM_IMPORT"
                | ""
        ) {
            continue;
        }
        if !matches!(
            action,
            "FIRST_GREETING"
                | "GREET"
                | "AUTO_SEND"
                | "MANUAL_DELIVER"
                | "FOLLOWUP_REPLY"
                | "DELIVER"
                | "SEND"
        ) {
            continue;
        }
        let text_sent = log.get("text_sent").and_then(Value::as_bool).unwrap_or(false);
        let image_sent = log.get("image_sent").and_then(Value::as_bool).unwrap_or(false);
        if !text_sent && !image_sent {
            continue;
        }
        stats.sent_today += 1;
        if action == "FOLLOWUP_REPLY" {
            stats.followup_today += 1;
        } else {
            stats.first_today += 1;
        }
        let plat = log.get("platform").and_then(Value::as_str).unwrap_or("");
        *by_map.entry(platform_display(plat)).or_insert(0) += 1;
    }
    let mut by_platform: Vec<(String, usize)> = by_map.into_iter().collect();
    by_platform.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    stats.by_platform = by_platform;

    let jobs = db.get_jobs_for_state();
    stats.total_jobs = jobs.len();
    for job in &jobs {
        let st = job.get("status").and_then(Value::as_str).unwrap_or("");
        match st {
            "DELIVERED" | "CONTACTED" | "REPLIED" | "INTERVIEW" => stats.cumulative_contacted += 1,
            _ => {}
        }
        if matches!(st, "REPLIED" | "INTERVIEW") {
            stats.cumulative_replied += 1;
        }
        if st == "INTERVIEW" {
            stats.cumulative_interview += 1;
        }
        if st == "REJECTED" {
            stats.cumulative_rejected += 1;
        }
    }
    stats
}

fn render_daily_email(
    rejections: &[PendingRow],
    stats: &DeliveryStats,
    today: &str,
    now: &DateTime<FixedOffset>,
) -> String {
    let mut body = String::new();
    body.push_str("OfferRouter 拒绝/不合适与投递统计日报（每晚合并一封）\n");
    body.push_str("仅发送摘要与统计，不读取或发送完整聊天；完整聊天仅保存在本地 OfferRouter；本邮件不自动回复。\n");
    body.push_str(&format!("生成时间：{}\n", clean(&now.format("%Y-%m-%d %H:%M").to_string(), 32)));
    body.push_str("----------------------------------------\n");
    body.push_str(&format!("一、拒绝 / 不合适（{} 条）\n", rejections.len()));
    if rejections.is_empty() {
        body.push_str("今日无新增拒绝/不合适记录。\n");
    } else {
        let mut included = 0usize;
        for r in rejections.iter().take(MAX_LISTED_ITEMS) {
            let line = format!(
                "{}. 【{}】{} · {} — {}：{}\n",
                included + 1,
                platform_display(&r.platform),
                clean(&r.company, MAX_COMPANY_CHARS),
                clean(&r.title, MAX_TITLE_CHARS),
                clean(&r.hr_name, MAX_HR_CHARS),
                if r.snippet.is_empty() {
                    "（不合适/流程结束）".to_string()
                } else {
                    clean(&r.snippet, MAX_SNIPPET_CHARS)
                }
            );
            if !append_limited(&mut body, &line, MAX_BODY_CHARS) {
                break;
            }
            included += 1;
        }
        if rejections.len() > included {
            body.push_str(&format!("（另有 {} 条未展开，请打开 OfferRouter 查看）\n", rejections.len() - included));
        }
    }
    body.push_str("二、投递统计\n");
    body.push_str(&format!(
        "今日（{}）实际发送：{} 条（首招呼/投递 {} 条，跟进回复 {} 条）\n",
        today, stats.sent_today, stats.first_today, stats.followup_today
    ));
    if stats.by_platform.is_empty() {
        body.push_str("今日平台分布：无\n");
    } else {
        let dist = stats
            .by_platform
            .iter()
            .map(|(p, n)| format!("{p} {n}"))
            .collect::<Vec<_>>()
            .join("，");
        body.push_str(&format!("今日平台分布：{dist}\n"));
    }
    body.push_str(&format!(
        "当前累计：岗位 {} 个；已沟通/已投递 {}；已回复 {}；面试 {}；不合适 {}\n",
        stats.total_jobs,
        stats.cumulative_contacted,
        stats.cumulative_replied,
        stats.cumulative_interview,
        stats.cumulative_rejected
    ));
    body.push_str("----------------------------------------\n请打开 OfferRouter 查看详情。\n");
    body
}

fn enqueue_ordinary(
    tx: &Transaction<'_>,
    cand: &Candidate,
    now: &DateTime<FixedOffset>,
    today: &str,
    window_minutes: i64,
) -> Result<bool, String> {
    let now_s = iso_at(now);
    let existing: Option<i64> = tx
        .query_row(
            "SELECT id FROM pending WHERE category = 'ORDINARY' AND status = 'QUEUED' AND hr_key = ?1 ORDER BY id DESC LIMIT 1",
            params![cand.hr_key],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some(id) = existing {
        tx.execute(
            "UPDATE pending SET msg_count = msg_count + 1,
                    snippet = CASE WHEN ?1 != '' THEN ?1 ELSE snippet END,
                    last_seen_at = ?2, updated_at = ?2
             WHERE id = ?3",
            params![cand.snippet, now_s, id],
        )
        .map_err(|e| e.to_string())?;
    } else {
        let due_at = iso_at(&(*now + ChronoDuration::minutes(window_minutes.max(1))));
        tx.execute(
            "INSERT INTO pending(category, status, hr_key, platform, job_id, company_name, job_title, hr_name, snippet, msg_count, day, due_at, batch_id, first_seen_at, last_seen_at, created_at, updated_at)
             VALUES ('ORDINARY', 'QUEUED', ?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, ?8, ?9, '', ?10, ?10, ?10, ?10)",
            params![
                cand.hr_key,
                cand.platform,
                cand.job_id,
                cand.company,
                cand.title,
                cand.hr_name,
                cand.snippet,
                today,
                due_at,
                now_s
            ],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(true)
}

fn enqueue_rejection(
    tx: &Transaction<'_>,
    cand: &Candidate,
    now_s: &str,
    today: &str,
) -> Result<bool, String> {
    let reject_key = cand
        .job_id
        .map(|id| format!("reject:job:{id}"))
        .unwrap_or_else(|| format!("reject:{}", cand.event_key));
    if !mark_seen(tx, &reject_key, "reject", now_s)? {
        return Ok(false);
    }
    tx.execute(
        "INSERT INTO pending(category, status, hr_key, platform, job_id, company_name, job_title, hr_name, snippet, msg_count, day, due_at, batch_id, first_seen_at, last_seen_at, created_at, updated_at)
         VALUES ('REJECTION', 'QUEUED', ?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, ?8, '', '', ?9, ?9, ?9, ?9)",
        params![
            cand.hr_key,
            cand.platform,
            cand.job_id,
            cand.company,
            cand.title,
            cand.hr_name,
            cand.snippet,
            today,
            now_s
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(true)
}

/// Evaluate new events / due windows and create outbox rows. Does not perform
/// network I/O. Production hooks call this then dispatch asynchronously.
pub fn tick_and_prepare(
    db: &Database,
    now: DateTime<FixedOffset>,
    explicit_events: &[Value],
) -> Result<TickReport, String> {
    let _guard = engine_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut conn = open_state(db)?;
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    ensure_initialized_tx(&tx, db, &now, explicit_events)?;

    let now_s = iso_at(&now);
    let now_u = now.with_timezone(&Utc);
    let today = now.format("%Y-%m-%d").to_string();
    let settings = db.get_settings();
    let ordinary_window_minutes = settings
        .get("email_ordinary_interval_min")
        .map(|s| super::mail_config::normalize_interval(Some(s.as_str())))
        .unwrap_or(super::mail_config::DEFAULT_ORDINARY_INTERVAL_MIN);
    let burst_suppress_minutes = ordinary_window_minutes;
    let cursor = meta_get(&tx, "cursor")?
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(0);

    let mut by_id: HashMap<i64, Value> = HashMap::new();
    for ev in db.list_sync_events(5000) {
        if let Some(id) = ev.get("id").and_then(Value::as_i64) {
            if id > cursor {
                by_id.insert(id, ev);
            }
        }
    }
    for ev in explicit_events {
        if let Some(id) = ev.get("id").and_then(Value::as_i64) {
            if id > cursor {
                by_id.entry(id).or_insert_with(|| ev.clone());
            }
        }
    }
    let mut events: Vec<Value> = by_id.into_values().collect();
    events.sort_by_key(|e| e.get("id").and_then(Value::as_i64).unwrap_or(0));
    let max_event_id = events
        .iter()
        .filter_map(|e| e.get("id").and_then(Value::as_i64))
        .max()
        .unwrap_or(cursor);

    let mut report = TickReport::default();
    let mut classified: Vec<Candidate> = Vec::new();
    let mut seen_event_keys: HashSet<String> = HashSet::new();

    for ev in &events {
        let id = ev.get("id").and_then(Value::as_i64).unwrap_or(0);
        let dedup = ev.get("dedup_key").and_then(Value::as_str).unwrap_or("").trim();
        let event_key = if !dedup.is_empty() {
            format!("evt:dedup:{dedup}")
        } else {
            format!("evt:id:{id}")
        };
        if !seen_event_keys.insert(event_key.clone()) {
            continue;
        }
        if id > 0 && seen_contains(&tx, &format!("legacy_event:{id}"))? {
            continue;
        }
        if !mark_seen(&tx, &event_key, "event", &now_s)? {
            continue;
        }
        let mut cand = classify_event(db, ev);
        if cand.category == Category::Ignore {
            continue;
        }
        cand.event_key = event_key;
        report.new_candidates += 1;
        classified.push(cand);
    }

    // Group immediate HR events (same HR consecutive messages merge together).
    let mut invite_groups: Vec<ImmediateGroup> = Vec::new();
    let mut contact_groups: Vec<ImmediateGroup> = Vec::new();
    let mut group_index: HashMap<String, (bool, usize)> = HashMap::new(); // (is_invite, idx)
    let mut ordinary_cands: Vec<Candidate> = Vec::new();
    let mut rejection_cands: Vec<Candidate> = Vec::new();
    let mut anomaly_cands: Vec<Candidate> = Vec::new();

    for cand in classified {
        match cand.category {
            Category::Invite | Category::Contact => {
                let is_invite = cand.category == Category::Invite;
                if let Some(&(existing_invite, idx)) = group_index.get(&cand.hr_key) {
                    if existing_invite {
                        invite_groups[idx].msg_count += 1;
                        if invite_groups[idx].snippet.is_empty() {
                            invite_groups[idx].snippet = cand.snippet.clone();
                        }
                    } else if is_invite {
                        // Upgrade an active contact burst to invite priority.
                        let old = contact_groups[idx].clone();
                        contact_groups.remove(idx);
                        // Rebuild indices after removal to keep references valid.
                        group_index.clear();
                        for (i, g) in invite_groups.iter().enumerate() {
                            group_index.insert(g.hr_key.clone(), (true, i));
                        }
                        for (i, g) in contact_groups.iter().enumerate() {
                            group_index.insert(g.hr_key.clone(), (false, i));
                        }
                        let mut g = old;
                        g.category = Category::Invite;
                        g.snippet = cand.snippet.clone();
                        g.msg_count += 1;
                        let new_idx = invite_groups.len();
                        group_index.insert(g.hr_key.clone(), (true, new_idx));
                        invite_groups.push(g);
                    } else {
                        contact_groups[idx].msg_count += 1;
                        if contact_groups[idx].snippet.is_empty() {
                            contact_groups[idx].snippet = cand.snippet.clone();
                        }
                    }
                } else {
                    let group = ImmediateGroup {
                        hr_key: cand.hr_key.clone(),
                        category: cand.category.clone(),
                        platform: cand.platform.clone(),
                        company: cand.company.clone(),
                        title: cand.title.clone(),
                        hr_name: cand.hr_name.clone(),
                        snippet: cand.snippet.clone(),
                        msg_count: 1,
                    };
                    if is_invite {
                        let idx = invite_groups.len();
                        invite_groups.push(group);
                        group_index.insert(cand.hr_key, (true, idx));
                    } else {
                        let idx = contact_groups.len();
                        contact_groups.push(group);
                        group_index.insert(cand.hr_key, (false, idx));
                    }
                }
            }
            Category::Ordinary => ordinary_cands.push(cand),
            Category::Rejection => rejection_cands.push(cand),
            Category::Anomaly => anomaly_cands.push(cand),
            Category::Ignore => {}
        }
    }

    // Ordinary messages from an HR who already has an immediate burst in this
    // evaluation pass are absorbed into that burst's message count.
    let mut queue_ordinary: Vec<Candidate> = Vec::new();
    for cand in ordinary_cands {
        if let Some(&(is_invite, idx)) = group_index.get(&cand.hr_key) {
            if is_invite {
                invite_groups[idx].msg_count += 1;
            } else {
                contact_groups[idx].msg_count += 1;
            }
        } else {
            queue_ordinary.push(cand);
        }
    }

    for cand in rejection_cands {
        if enqueue_rejection(&tx, &cand, &now_s, &today)? {
            report.queued_rejections += 1;
            report.accepted_items += 1;
        }
    }

    // Anomaly dedupe: same anomaly signature is emitted at most once per local day.
    let mut new_anomalies: Vec<Candidate> = Vec::new();
    for cand in anomaly_cands {
        let base = cand
            .anomaly_key
            .clone()
            .unwrap_or_else(|| format!("anomaly:{}", cand.event_key));
        let key = format!("{base}:{today}");
        if mark_seen(&tx, &key, "anomaly_day", &now_s)? {
            new_anomalies.push(cand);
        }
    }
    if !new_anomalies.is_empty() {
        let n = new_anomalies.len();
        let subject = format!("[OfferRouter][{TOKEN_REPLY}] 异常提醒（{n} 条）");
        let body = render_anomaly_email(&new_anomalies, &now);
        create_outbox(&tx, CATEGORY_ANOMALY, TOKEN_REPLY, &subject, &body, n, &now_s)?;
        report.anomaly_batches += 1;
        report.outbox_created += 1;
        report.accepted_items += n;
    }

    let emit_immediate = |tx: &Transaction<'_>,
                          groups: &[ImmediateGroup],
                          report: &mut TickReport|
     -> Result<(), String> {
        if groups.is_empty() {
            return Ok(());
        }
        let (category, token, label) = if groups.first().map(|g| &g.category) == Some(&Category::Invite) {
            (CATEGORY_INVITE, TOKEN_INVITE, "面试/笔试通知")
        } else {
            (CATEGORY_CONTACT, TOKEN_CONTACT, "HR主动联系/意向询问")
        };
        let total_msgs: usize = groups.iter().map(|g| g.msg_count).sum();
        let subject = format!(
            "[OfferRouter][{token}] {label}（{} 条会话 / {} 条消息）",
            groups.len(),
            total_msgs
        );
        let body = render_immediate_email(groups, &now);
        create_outbox(tx, category, token, &subject, &body, groups.len(), &now_s)?;
        for g in groups {
            // An earlier queued ordinary reply from the same HR is absorbed into
            // this immediate notification so it is not emailed a second time.
            let absorbed = tx
                .execute(
                    "UPDATE pending SET status = 'ABSORBED', updated_at = ?1
                     WHERE category = 'ORDINARY' AND status = 'QUEUED' AND hr_key = ?2",
                    params![now_s, g.hr_key],
                )
                .map_err(|e| e.to_string())?;
            report.absorbed_ordinary += absorbed;
            tx.execute(
                "INSERT INTO hr_burst(hr_key, last_immediate_at) VALUES (?1, ?2)
                 ON CONFLICT(hr_key) DO UPDATE SET last_immediate_at = excluded.last_immediate_at",
                params![g.hr_key, now_s],
            )
            .map_err(|e| e.to_string())?;
        }
        report.immediate_batches += 1;
        report.outbox_created += 1;
        report.accepted_items += total_msgs;
        Ok(())
    };
    emit_immediate(&tx, &invite_groups, &mut report)?;
    emit_immediate(&tx, &contact_groups, &mut report)?;

    // Queue ordinary replies, absorbing a same-HR burst just after an immediate
    // notification so rapid consecutive messages do not cause a second email.
    for cand in queue_ordinary {
        let last_burst: Option<String> = tx
            .query_row(
                "SELECT last_immediate_at FROM hr_burst WHERE hr_key = ?1",
                params![cand.hr_key],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if let Some(ts) = last_burst {
            if let Some(last) = parse_iso(&ts) {
                let diff = now_u.signed_duration_since(last);
                if diff >= ChronoDuration::zero()
                    && diff <= ChronoDuration::minutes(burst_suppress_minutes.max(1))
                {
                    report.absorbed_ordinary += 1;
                    continue;
                }
            }
        }
        enqueue_ordinary(&tx, &cand, &now, &today, ordinary_window_minutes)?;
        report.queued_ordinary += 1;
        report.accepted_items += 1;
    }

    // New job-level rejection status (covers platforms that only flip a status
    // without emitting NEW_REPLY). Existing rejected jobs were seeded at init.
    for job in db.get_jobs_for_state() {
        if !job_is_rejected(&job) {
            continue;
        }
        let Some(job_id) = job.get("id").and_then(Value::as_i64) else {
            continue;
        };
        let key = format!("reject:job:{job_id}");
        if seen_contains(&tx, &key)? {
            continue;
        }
        if !mark_seen(&tx, &key, "reject_scan", &now_s)? {
            continue;
        }
        let company = job.get("company_name").and_then(Value::as_str).unwrap_or("未知公司");
        let title = job.get("job_title").and_then(Value::as_str).unwrap_or("未知岗位");
        let hr_name = job.get("recruiter_name").and_then(Value::as_str).unwrap_or("HR");
        let platform = job.get("platform").and_then(Value::as_str).unwrap_or("");
        let ext_id = job.get("external_id").and_then(Value::as_str).unwrap_or("");
        let hr_key = make_hr_key(platform, Some(job_id), ext_id, hr_name, company, title);
        let stage = job.get("platform_stage").and_then(Value::as_str).unwrap_or("");
        let snippet = clean(
            if stage.trim().is_empty() {
                "状态更新为不合适 / 流程结束"
            } else {
                stage
            },
            MAX_SNIPPET_CHARS,
        );
        let cand = Candidate {
            event_key: format!("job:{job_id}"),
            category: Category::Rejection,
            hr_key,
            platform: platform.to_string(),
            job_id: Some(job_id),
            company: company.to_string(),
            title: title.to_string(),
            hr_name: hr_name.to_string(),
            snippet,
            anomaly_key: None,
            anomaly_label: String::new(),
        };
        // mark_seen was already done above; insert pending directly.
        tx.execute(
            "INSERT INTO pending(category, status, hr_key, platform, job_id, company_name, job_title, hr_name, snippet, msg_count, day, due_at, batch_id, first_seen_at, last_seen_at, created_at, updated_at)
             VALUES ('REJECTION', 'QUEUED', ?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, ?8, '', '', ?9, ?9, ?9, ?9)",
            params![
                cand.hr_key,
                cand.platform,
                cand.job_id,
                cand.company,
                cand.title,
                cand.hr_name,
                cand.snippet,
                today,
                now_s
            ],
        )
        .map_err(|e| e.to_string())?;
        report.queued_rejections += 1;
        report.accepted_items += 1;
    }

    // Due ordinary replies: all queues whose 30-minute window elapsed are sent
    // together, one entry per HR/thread.
    let mut due_rows: Vec<PendingRow> = Vec::new();
    {
        let mut stmt = tx
            .prepare(
                "SELECT id, hr_key, platform, company_name, job_title, hr_name, snippet, msg_count, due_at, last_seen_at
                 FROM pending WHERE category = 'ORDINARY' AND status = 'QUEUED' ORDER BY id ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok(PendingRow {
                    id: r.get(0)?,
                    hr_key: r.get(1)?,
                    platform: r.get(2)?,
                    company: r.get(3)?,
                    title: r.get(4)?,
                    hr_name: r.get(5)?,
                    snippet: r.get(6)?,
                    msg_count: r.get(7)?,
                    due_at: r.get(8)?,
                    last_seen_at: r.get(9)?,
                })
            })
            .map_err(|e| e.to_string())?;
        for row in rows.flatten() {
            if let Some(due) = parse_iso(&row.due_at) {
                if due <= now_u {
                    due_rows.push(row);
                }
            }
        }
    }
    if !due_rows.is_empty() {
        // Merge any duplicate active rows for the same HR defensively.
        let mut merged: Vec<PendingRow> = Vec::new();
        let mut idx_by_hr: HashMap<String, usize> = HashMap::new();
        for row in &due_rows {
            if let Some(&idx) = idx_by_hr.get(&row.hr_key) {
                merged[idx].msg_count += row.msg_count;
                if !row.snippet.is_empty() && row.last_seen_at >= merged[idx].last_seen_at {
                    merged[idx].snippet = row.snippet.clone();
                }
            } else {
                idx_by_hr.insert(row.hr_key.clone(), merged.len());
                merged.push(row.clone());
            }
        }
        let total_msgs: i64 = merged.iter().map(|r| r.msg_count).sum();
        let subject = format!(
            "[OfferRouter][{TOKEN_REPLY}] 普通回复汇总（{} 条会话 / {} 条消息）",
            merged.len(),
            total_msgs
        );
        let body = render_ordinary_email(&merged, &now);
        let batch_id = create_outbox(
            &tx,
            CATEGORY_REPLY,
            TOKEN_REPLY,
            &subject,
            &body,
            merged.len(),
            &now_s,
        )?;
        for row in &due_rows {
            tx.execute(
                "UPDATE pending SET status = 'CLAIMED', batch_id = ?1, updated_at = ?2
                 WHERE id = ?3 AND status = 'QUEUED'",
                params![batch_id, now_s, row.id],
            )
            .map_err(|e| e.to_string())?;
        }
        report.ordinary_batches += 1;
        report.outbox_created += 1;
    }

    // Nightly combined rejection + delivery stats email (at most one batch per day).
    let daily_time = settings
        .get("email_daily_time")
        .map(|s| s.trim())
        .and_then(parse_hhmm_minutes)
        .unwrap_or_else(|| parse_hhmm_minutes(DEFAULT_DAILY_TIME).unwrap_or(1290));
    let now_minutes = now.hour() as i64 * 60 + now.minute() as i64;
    let daily_batch_today = meta_get(&tx, "daily_batch_date")?.as_deref() == Some(today.as_str());
    if now_minutes >= daily_time && !daily_batch_today {
        let mut rejections: Vec<PendingRow> = Vec::new();
        {
            let mut stmt = tx
                .prepare(
                    "SELECT id, hr_key, platform, company_name, job_title, hr_name, snippet, msg_count, due_at, last_seen_at
                     FROM pending WHERE category = 'REJECTION' AND status = 'QUEUED' ORDER BY id ASC",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(PendingRow {
                        id: r.get(0)?,
                        hr_key: r.get(1)?,
                        platform: r.get(2)?,
                        company: r.get(3)?,
                        title: r.get(4)?,
                        hr_name: r.get(5)?,
                        snippet: r.get(6)?,
                        msg_count: r.get(7)?,
                        due_at: r.get(8)?,
                        last_seen_at: r.get(9)?,
                    })
                })
                .map_err(|e| e.to_string())?;
            for row in rows.flatten() {
                rejections.push(row);
            }
        }
        let stats = compute_delivery_stats(db, &now, &today);
        if !rejections.is_empty() || stats.sent_today > 0 {
            let subject = format!("[OfferRouter][{TOKEN_DAILY}] 拒绝与投递日报（{today}）");
            let body = render_daily_email(&rejections, &stats, &today, &now);
            let batch_id = create_outbox(
                &tx,
                CATEGORY_DAILY,
                TOKEN_DAILY,
                &subject,
                &body,
                rejections.len(),
                &now_s,
            )?;
            for row in &rejections {
                tx.execute(
                    "UPDATE pending SET status = 'CLAIMED', batch_id = ?1, updated_at = ?2
                     WHERE id = ?3 AND status = 'QUEUED'",
                    params![batch_id, now_s, row.id],
                )
                .map_err(|e| e.to_string())?;
            }
            meta_set(&tx, "daily_batch_date", &today)?;
            report.daily_batches += 1;
            report.outbox_created += 1;
        }
    }

    meta_set(&tx, "cursor", &max_event_id.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(report)
}

fn sanitize_error_code(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | ':' | '.'))
        .take(64)
        .collect();
    if cleaned.is_empty() {
        "SEND_FAILED".to_string()
    } else {
        cleaned
    }
}

/// Send every PENDING outbox row exactly once (CAS PENDING -> SENDING before
/// invoking the sender). Failed rows stay FAILED and are not auto-retried, which
/// prevents duplicate mail on ambiguous timeout outcomes.
pub fn dispatch_outbox(
    db: &Database,
    sender: &mut dyn FnMut(&str, &str) -> Result<(), String>,
) -> Result<TickReport, String> {
    let _guard = dispatch_lock().lock().unwrap_or_else(|e| e.into_inner());
    let conn = open_state(db)?;
    let mut report = TickReport::default();
    let rows: Vec<(String, String, String, String)> = {
        let mut stmt = conn
            .prepare("SELECT batch_id, category, subject, body FROM outbox WHERE status = 'PENDING' ORDER BY rowid ASC")
            .map_err(|e| e.to_string())?;
        let mapped = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        mapped.flatten().collect()
    };
    for (batch_id, _category, subject, body) in rows {
        let now_s = crate::db::now_iso();
        let claimed = conn
            .execute(
                "UPDATE outbox SET status = 'SENDING', updated_at = ?1 WHERE batch_id = ?2 AND status = 'PENDING'",
                params![now_s, batch_id],
            )
            .map_err(|e| e.to_string())?;
        if claimed != 1 {
            continue;
        }
        let result = sender(&subject, &body);
        let done_s = crate::db::now_iso();
        let (status, error) = match result {
            Ok(()) => ("SENT", String::new()),
            Err(code) => ("FAILED", sanitize_error_code(&code)),
        };
        conn.execute(
            "UPDATE outbox SET status = ?1, error = ?2, updated_at = ?3 WHERE batch_id = ?4",
            params![status, error, done_s, batch_id],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE pending SET status = ?1, updated_at = ?2 WHERE batch_id = ?3 AND status = 'CLAIMED'",
            params![status, done_s, batch_id],
        )
        .map_err(|e| e.to_string())?;
        if status == "SENT" {
            report.sent += 1;
        } else {
            report.failed += 1;
        }
    }
    Ok(report)
}

/// Full deterministic tick + send with an injected sender (used by tests and
/// other offline callers). Production uses the env SMTP sender instead.
pub fn tick_with_sender(
    db: &Database,
    now: DateTime<FixedOffset>,
    explicit_events: &[Value],
    sender: &mut dyn FnMut(&str, &str) -> Result<(), String>,
) -> Result<TickReport, String> {
    let mut report = tick_and_prepare(db, now, explicit_events)?;
    let dispatch = dispatch_outbox(db, sender)?;
    report.sent += dispatch.sent;
    report.failed += dispatch.failed;
    Ok(report)
}

fn default_status() -> Value {
    json!({
        "configured": false,
        "last_status": "",
        "last_error": "",
        "updated_at": "",
        "recent": [],
        "event_types": super::TARGET_EVENT_TYPES.to_vec(),
        "categories": [CATEGORY_INVITE, CATEGORY_CONTACT, CATEGORY_REPLY, CATEGORY_ANOMALY, CATEGORY_REJECTION, CATEGORY_DAILY],
        "tokens": {
            "invite": TOKEN_INVITE,
            "contact": TOKEN_CONTACT,
            "reply": TOKEN_REPLY,
            "daily": TOKEN_DAILY,
        },
        "pending_ordinary": 0,
        "pending_rejections": 0,
        "daily_batch_date": "",
        "initialized": false,
    })
}

/// Read-only status; safe to call without configured SMTP. Never returns body
/// content, credentials, or recipient addresses.
pub fn read_state_status(db: &Database) -> Value {
    let mut out = default_status();
    let path = state_db_path(db);
    if !path.exists() {
        return out;
    }
    let Ok(conn) = Connection::open(path) else {
        return out;
    };
    let _ = conn.busy_timeout(StdDuration::from_secs(2));
    let mut recent: Vec<Value> = Vec::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT batch_id, category, subject, status, error, item_count, created_at, updated_at
         FROM outbox ORDER BY rowid DESC LIMIT 10",
    ) {
        if let Ok(rows) = stmt.query_map([], |r| {
            Ok(json!({
                "batch_id": r.get::<_, String>(0)?,
                "category": r.get::<_, String>(1)?,
                "subject": r.get::<_, String>(2)?,
                "status": r.get::<_, String>(3)?,
                "error": r.get::<_, String>(4)?,
                "item_count": r.get::<_, i64>(5)?,
                "created_at": r.get::<_, String>(6)?,
                "updated_at": r.get::<_, String>(7)?,
            }))
        }) {
            recent = rows.flatten().collect();
        }
    }
    if let Some(last) = recent.first() {
        let raw_status = last.get("status").and_then(Value::as_str).unwrap_or("");
        let mapped = if raw_status == "SENDING" { "PENDING" } else { raw_status };
        out["last_status"] = json!(mapped);
        out["last_error"] = last.get("error").cloned().unwrap_or(json!(""));
        out["updated_at"] = last.get("updated_at").cloned().unwrap_or(json!(""));
    }
    out["recent"] = json!(recent);
    let pending_ordinary: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM pending WHERE category = 'ORDINARY' AND status = 'QUEUED'",
            [],
            |r| r.get(0),
        )
        .optional()
        .ok()
        .flatten()
        .unwrap_or(0);
    let pending_rejections: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM pending WHERE category = 'REJECTION' AND status = 'QUEUED'",
            [],
            |r| r.get(0),
        )
        .optional()
        .ok()
        .flatten()
        .unwrap_or(0);
    out["pending_ordinary"] = json!(pending_ordinary);
    out["pending_rejections"] = json!(pending_rejections);
    out["daily_batch_date"] = json!(meta_get(&conn, "daily_batch_date").ok().flatten().unwrap_or_default());
    out["initialized"] = json!(meta_get(&conn, "initialized").ok().flatten().as_deref() == Some("1"));
    out
}

fn init_state_only(db: &Database, now: DateTime<FixedOffset>) -> Result<(), String> {
    let _guard = engine_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut conn = open_state(db)?;
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    ensure_initialized_tx(&tx, db, &now, &[])?;
    tx.commit().map_err(|e| e.to_string())
}

/// When notifications are disabled (or config becomes incomplete), stop any
/// queued work and advance the event watermark so re-enabling later never
/// replays messages received while the switch was off.
pub fn cancel_pending_and_advance(db: &Database) -> Result<(), String> {
    let _guard = engine_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut conn = open_state(db)?;
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let now = Local::now().fixed_offset();
    let now_s = iso_at(&now);
    ensure_initialized_tx(&tx, db, &now, &[])?;
    tx.execute(
        "UPDATE outbox SET status = 'CANCELLED', updated_at = ?1 WHERE status = 'PENDING'",
        params![now_s],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "UPDATE pending SET status = 'DROPPED', updated_at = ?1 WHERE status IN ('QUEUED', 'CLAIMED')",
        params![now_s],
    )
    .map_err(|e| e.to_string())?;
    let max_id = db
        .list_sync_events(1)
        .first()
        .and_then(|e| e.get("id").and_then(Value::as_i64))
        .unwrap_or(0);
    let cursor = meta_get(&tx, "cursor")?
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(0);
    if max_id > cursor {
        meta_set(&tx, "cursor", &max_id.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())
}

pub fn on_settings_changed(db: &Database) {
    let public = super::mail_config::public_config(db);
    if public.active {
        let now = Local::now().fixed_offset();
        if init_state_only(db, now).is_ok() {
            start_scheduler_from_paths(db.data_dir.clone(), db.db_path.clone());
        }
    } else {
        let _ = cancel_pending_and_advance(db);
    }
}

fn send_via_backend(db: &Database, subject: &str, body: &str) -> Result<(), String> {
    let cfg = super::mail_config::resolve_runtime_config(db)?;
    super::run_python_smtp_configured(subject, body, &cfg).map_err(|e| e.to_string())
}

fn start_scheduler_from_paths(data_dir: PathBuf, db_path: PathBuf) {
    if SCHEDULER_STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    let spawned = std::thread::Builder::new()
        .name("offerrouter-email-scheduler".to_string())
        .spawn(move || {
            let db = match Database::open_at(data_dir, db_path) {
                Ok(db) => db,
                Err(_) => {
                    SCHEDULER_STARTED.store(false, Ordering::SeqCst);
                    return;
                }
            };
            loop {
                std::thread::sleep(StdDuration::from_secs(60));
                if !crate::monitor::automatic_checks_allowed() {
                    continue;
                }
                if !super::mail_config::is_active(&db) {
                    let _ = cancel_pending_and_advance(&db);
                    continue;
                }
                let now = Local::now().fixed_offset();
                if tick_and_prepare(&db, now, &[]).is_ok() {
                    let mut sender = |s: &str, b: &str| send_via_backend(&db, s, b);
                    let _ = dispatch_outbox(&db, &mut sender);
                }
            }
        });
    if spawned.is_err() {
        SCHEDULER_STARTED.store(false, Ordering::SeqCst);
    }
}

/// Production hook called from the existing email_summary wrapper.
pub fn trigger_with_arc(db: Arc<Database>, events: &[Value]) -> Option<usize> {
    if !crate::monitor::automatic_checks_allowed() {
        return None;
    }
    if !super::mail_config::is_active(&db) {
        let _ = cancel_pending_and_advance(&db);
        return None;
    }
    let now = Local::now().fixed_offset();
    let report = match tick_and_prepare(&db, now, events) {
        Ok(r) => r,
        Err(_) => return None,
    };
    start_scheduler_from_paths(db.data_dir.clone(), db.db_path.clone());
    // Always dispatch asynchronously so any pending outbox row (including one
    // left by a previous interrupted run) is handled; CAS prevents duplicates.
    let db_for_send = db.clone();
    let _ = std::thread::Builder::new()
        .name("offerrouter-email-send".to_string())
        .spawn(move || {
            if !crate::monitor::automatic_checks_allowed() {
                return;
            }
            if !super::mail_config::is_active(&db_for_send) {
                let _ = cancel_pending_and_advance(&db_for_send);
                return;
            }
            let mut sender = |s: &str, b: &str| send_via_backend(&db_for_send, s, b);
            let _ = dispatch_outbox(&db_for_send, &mut sender);
        });
    if report.accepted_items > 0 {
        Some(report.accepted_items)
    } else {
        None
    }
}

/// Testable production scheduler tick: checks the settings switch/config gate
/// before preparing/dispatching, and cancels pending work when inactive.
pub fn scheduler_tick_with_sender(
    db: &Database,
    now: DateTime<FixedOffset>,
    sender: &mut dyn FnMut(&str, &str) -> Result<(), String>,
) -> Result<TickReport, String> {
    if !super::mail_config::is_active(db) {
        cancel_pending_and_advance(db)?;
        return Ok(TickReport::default());
    }
    let mut report = tick_and_prepare(db, now, &[])?;
    let dispatch = dispatch_outbox(db, sender)?;
    report.sent += dispatch.sent;
    report.failed += dispatch.failed;
    Ok(report)
}

fn render_test_email(now: &DateTime<FixedOffset>) -> String {
    let mut body = String::new();
    body.push_str("OfferRouter 邮件通知测试（设置页手动确认）\n");
    body.push_str("这是一封配置校验测试邮件，用于确认 163 SMTP SSL 465 与收件邮箱可用。\n");
    body.push_str("本邮件不包含完整聊天，不会触发自动回复，也不会自动发送其他通知。\n");
    body.push_str(&format!(
        "生成时间：{}\n",
        clean(&now.format("%Y-%m-%d %H:%M").to_string(), 32)
    ));
    body
}

/// Deterministic manual test-email path with an injected sender.
pub fn send_test_email_with_sender(
    db: &Database,
    sender: &mut dyn FnMut(&str, &str) -> Result<(), String>,
) -> Result<Value, String> {
    let _guard = dispatch_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut conn = open_state(db)?;
    let now = Local::now().fixed_offset();
    let now_s = iso_at(&now);
    let subject = format!("[OfferRouter][{TOKEN_REPLY}] 邮件通知测试");
    let body = render_test_email(&now);
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let batch_id = create_outbox(&tx, "TEST", TOKEN_REPLY, &subject, &body, 1, &now_s)?;
    tx.execute(
        "UPDATE outbox SET status = 'SENDING', updated_at = ?1 WHERE batch_id = ?2",
        params![now_s, batch_id],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    let result = sender(&subject, &body);
    let done_s = iso_at(&Local::now().fixed_offset());
    let (status, error) = match result {
        Ok(()) => ("SENT", String::new()),
        Err(code) => ("FAILED", sanitize_error_code(&code)),
    };
    conn.execute(
        "UPDATE outbox SET status = ?1, error = ?2, updated_at = ?3 WHERE batch_id = ?4",
        params![status, error, done_s, batch_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(json!({
        "batch_id": batch_id,
        "status": status,
        "error": error,
        "subject_token": TOKEN_REPLY,
        "updated_at": done_s,
    }))
}

pub fn send_test_email_production(db: &Database) -> Result<Value, String> {
    let cfg = super::mail_config::resolve_runtime_config(db).map_err(|code| match code.as_str() {
        "授权码未保存" | "SECRET_NOT_SAVED" => "请先保存 163 授权码".to_string(),
        "SECRET_DECRYPT_FAILED" => "授权码无法解密，请重新保存".to_string(),
        "发件邮箱格式无效" | "收件邮箱格式无效" => code,
        _ => "邮件配置不完整或授权码不可用".to_string(),
    })?;
    let mut sender = |s: &str, b: &str| {
        super::run_python_smtp_configured(s, b, &cfg).map_err(|e| e.to_string())
    };
    send_test_email_with_sender(db, &mut sender)
}

/// Production status payload; preserves the existing keys consumed by the UI.
pub fn status_payload(db: &Database) -> Value {
    let public = super::mail_config::public_config(db);
    if public.active {
        let now = Local::now().fixed_offset();
        if init_state_only(db, now).is_ok() {
            start_scheduler_from_paths(db.data_dir.clone(), db.db_path.clone());
        }
    }
    let mut out = read_state_status(db);
    out["configured"] = json!(public.configured);
    out["enabled"] = json!(public.enabled);
    out["active"] = json!(public.active);
    out["config"] = super::mail_config::format_public_status(&public);
    out
}
