//! Unified history classification and conflict lookup.
//!
//! This module is the single source of truth for deciding whether a historical
//! delivery log / job record should block a new outreach attempt. It replaces
//! the old "any non-DRAFT log blocks" and `LIMIT 5000` scans.

use crate::db::normalize_company_name;
use rusqlite::{params, Connection};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashSet;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum HistoryLogClass {
    RealAppliedOrContacted,
    UnknownNeedsVerify,
    ClosedJob,
    RetryableNonSent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum HistoryConflictKind {
    RealAppliedOrContacted,
    UnknownNeedsVerify,
}

impl HistoryConflictKind {
    pub fn as_str(self) -> &'static str {
        match self {
            HistoryConflictKind::RealAppliedOrContacted => "real_applied_or_contacted",
            HistoryConflictKind::UnknownNeedsVerify => "unknown_needs_verify",
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct HistoryConflict {
    pub kind: HistoryConflictKind,
    pub scope: String,
    pub source: String,
    pub log_id: i64,
    pub job_id: i64,
    pub status: String,
    pub action: String,
    pub detail: String,
    pub created_at: String,
    pub message: String,
}

impl HistoryConflict {
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.log_id,
            "log_id": self.log_id,
            "job_id": self.job_id,
            "scope": self.scope,
            "source": self.source,
            "status": self.status,
            "action": self.action,
            "detail": self.detail,
            "created_at": self.created_at,
            "message": self.message,
            "kind": self.kind.as_str(),
            "conflict_kind": self.kind.as_str(),
        })
    }
}

fn contains_any_lower(haystack_lower: &str, needles: &[&str]) -> bool {
    needles.iter().any(|needle| haystack_lower.contains(needle))
}

fn has_closed_marker(detail_lower: &str) -> bool {
    contains_any_lower(
        detail_lower,
        &[
            "已下线",
            "停止招聘",
            "职位关闭",
            "已关闭",
            "job_unavailable",
            "closed",
        ],
    )
}

fn has_unknown_marker(detail_lower: &str) -> bool {
    contains_any_lower(
        detail_lower,
        &[
            "未确证完成",
            "check_target",
            "check_target_or_risk",
            "check_incoming",
            "check_",
            "已触发",
            "已发出",
        ],
    )
}

fn has_retry_marker(detail_lower: &str) -> bool {
    contains_any_lower(
        detail_lower,
        &[
            "预填",
            "请确认后发送",
            "暂不可直接发图",
            "与目标不符",
            "页面未加载",
            "风险",
            "预检",
            "未发送",
            "未提交",
            "auth_expired",
            "verification_required",
            "limit",
            "prefill",
        ],
    )
}

fn proof_outcome_unknown_or_pending(proof_json: &str) -> bool {
    let raw = proof_json.trim();
    if raw.is_empty() {
        return false;
    }
    if let Ok(value) = serde_json::from_str::<Value>(raw) {
        if let Some(outcome) = value.get("outcome").and_then(Value::as_str) {
            let normalized = outcome.trim().to_ascii_lowercase();
            return normalized == "unknown" || normalized == "pending";
        }
    }
    let lower = raw.to_ascii_lowercase();
    lower.contains("\"outcome\":\"unknown\"") || lower.contains("\"outcome\":\"pending\"")
}

/// Classify one delivery log row. The order of checks matters:
/// closed -> unknown receipt -> draft/retryable -> real sent -> retryable.
pub fn classify_log(
    status: &str,
    action: &str,
    detail: &str,
    proof_json: &str,
    text_sent: bool,
    image_sent: bool,
) -> HistoryLogClass {
    let status = status.trim().to_ascii_uppercase();
    let action = action.trim().to_ascii_uppercase();
    let detail_lower = detail.to_lowercase();
    let sent_any = text_sent || image_sent;
    let proof_unknown = proof_outcome_unknown_or_pending(proof_json);

    if status == "OFFLINE" {
        return HistoryLogClass::ClosedJob;
    }
    if matches!(status.as_str(), "PREPARED" | "FAILED" | "PREPARED_HANDOFF")
        && !sent_any
        && has_closed_marker(&detail_lower)
    {
        return HistoryLogClass::ClosedJob;
    }

    if matches!(status.as_str(), "PENDING" | "UNKNOWN" | "VERIFICATION") {
        return HistoryLogClass::UnknownNeedsVerify;
    }
    if status == "FAILED" && sent_any {
        return HistoryLogClass::UnknownNeedsVerify;
    }

    if action == "EMAIL_DRAFT_IMPORT" && !sent_any {
        return HistoryLogClass::RetryableNonSent;
    }
    if status == "DRAFT" {
        return HistoryLogClass::RetryableNonSent;
    }

    if matches!(
        action.as_str(),
        "BOSS_ALREADY_CONTACTED" | "ALREADY_CONTACTED" | "FOLLOWUP_REPLY"
    ) {
        if status == "FAILED" && !sent_any {
            return HistoryLogClass::RetryableNonSent;
        }
        return HistoryLogClass::RealAppliedOrContacted;
    }

    if status == "PREPARED" {
        if sent_any {
            return HistoryLogClass::UnknownNeedsVerify;
        }
        if has_unknown_marker(&detail_lower) || proof_unknown {
            return HistoryLogClass::UnknownNeedsVerify;
        }
        if has_retry_marker(&detail_lower) {
            return HistoryLogClass::RetryableNonSent;
        }
        // Empty or ambiguous PREPARED detail cannot prove nothing was sent.
        return HistoryLogClass::UnknownNeedsVerify;
    }

    if matches!(status.as_str(), "DELIVERED" | "SENT" | "ALREADY_CONTACTED") {
        return HistoryLogClass::RealAppliedOrContacted;
    }
    if sent_any {
        return HistoryLogClass::RealAppliedOrContacted;
    }
    if matches!(
        status.as_str(),
        "PREPARED_HANDOFF" | "AUTH_EXPIRED" | "VERIFICATION_REQUIRED" | "LIMIT"
    ) {
        return HistoryLogClass::RetryableNonSent;
    }
    if status == "FAILED" {
        return HistoryLogClass::RetryableNonSent;
    }
    if proof_unknown {
        return HistoryLogClass::UnknownNeedsVerify;
    }
    // Unknown status without any send proof: fail closed.
    HistoryLogClass::UnknownNeedsVerify
}

fn value_truthy(value: Option<&Value>) -> bool {
    match value {
        Some(Value::Bool(v)) => *v,
        Some(Value::Number(n)) => n.as_i64().map(|v| v != 0).unwrap_or_else(|| n.as_f64().unwrap_or(0.0) != 0.0),
        Some(Value::String(s)) => matches!(s.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"),
        _ => false,
    }
}

/// Classify a log JSON value as returned by `Database::list_delivery_logs` / company history.
pub fn classify_log_value(log: &Value) -> HistoryLogClass {
    let status = log.get("status").and_then(Value::as_str).unwrap_or("");
    let action = log.get("action").and_then(Value::as_str).unwrap_or("");
    let detail = log.get("detail").and_then(Value::as_str).unwrap_or("");
    let proof_json = match log.get("proof_json") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Null) | None => log
            .get("proof")
            .map(|v| v.to_string())
            .unwrap_or_else(|| "{}".to_string()),
        Some(other) => other.to_string(),
    };
    let text_sent = value_truthy(log.get("text_sent"));
    let image_sent = value_truthy(log.get("image_sent"));
    classify_log(status, action, detail, &proof_json, text_sent, image_sent)
}

#[derive(Debug, Clone)]
struct LogRow {
    id: i64,
    job_id: i64,
    company_name: String,
    normalized_company: String,
    track_key: String,
    profile_id: String,
    action: String,
    greeting_text: String,
    status: String,
    detail: String,
    job_title: String,
    text_sent: bool,
    image_sent: bool,
    image_status: String,
    platform: String,
    proof_json: String,
    hr_key: String,
    created_at: String,
}

impl LogRow {
    fn to_json(&self) -> Value {
        let proof = serde_json::from_str::<Value>(&self.proof_json).unwrap_or_else(|_| json!({}));
        json!({
            "id": self.id,
            "job_id": self.job_id,
            "company_name": self.company_name,
            "normalized_company": self.normalized_company,
            "track_key": self.track_key,
            "profile_id": self.profile_id,
            "action": self.action,
            "greeting_text": self.greeting_text,
            "status": self.status,
            "detail": self.detail,
            "job_title": self.job_title,
            "text_sent": self.text_sent,
            "image_sent": self.image_sent,
            "image_status": self.image_status,
            "platform": self.platform,
            "proof": proof,
            "created_at": self.created_at,
        })
    }
}

const LOG_SELECT_COLS: &str = "id, job_id, company_name, normalized_company, track_key, profile_id, action, greeting_text, status, detail, job_title, text_sent, image_sent, image_status, platform, proof_json, hr_key, created_at";

fn map_log_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<LogRow> {
    Ok(LogRow {
        id: row.get(0)?,
        job_id: row.get(1)?,
        company_name: row.get(2)?,
        normalized_company: row.get(3)?,
        track_key: row.get(4)?,
        profile_id: row.get(5)?,
        action: row.get(6)?,
        greeting_text: row.get(7)?,
        status: row.get(8)?,
        detail: row.get(9)?,
        job_title: row.get(10)?,
        text_sent: row.get::<_, i64>(11)? != 0,
        image_sent: row.get::<_, i64>(12)? != 0,
        image_status: row.get(13)?,
        platform: row.get(14)?,
        proof_json: row.get(15)?,
        hr_key: row.get(16)?,
        created_at: row.get(17)?,
    })
}

fn company_matches(row: &LogRow, norm: &str, company: &str) -> bool {
    (!norm.is_empty()
        && (row.normalized_company == norm || normalize_company_name(&row.company_name) == norm))
        || (!company.is_empty() && row.company_name == company)
}

/// Load all delivery logs that could belong to this job / company / HR.
/// No global `LIMIT` is applied. A second pass covers historical
/// `normalized_company` drift by re-normalizing `company_name` in Rust.
fn load_relevant_logs(
    conn: &Connection,
    profile_id: &str,
    job_id: i64,
    company: &str,
    norm: &str,
    hr_key: &str,
) -> Vec<LogRow> {
    let mut out: Vec<LogRow> = Vec::new();
    let mut seen: HashSet<i64> = HashSet::new();

    let primary_sql = format!(
        "SELECT {LOG_SELECT_COLS} FROM delivery_logs
         WHERE profile_id = ?1
           AND (job_id = ?2
             OR (?3 != '' AND hr_key = ?3)
             OR (?4 != '' AND (normalized_company = ?4 OR company_name = ?5)))
         ORDER BY id DESC"
    );
    if let Ok(mut stmt) = conn.prepare(&primary_sql) {
        if let Ok(rows) = stmt.query_map(
            params![profile_id, job_id, hr_key, norm, company],
            map_log_row,
        ) {
            for row in rows.flatten() {
                if seen.insert(row.id) {
                    out.push(row);
                }
            }
        }
    }

    if !norm.is_empty() {
        let drift_sql = format!(
            "SELECT {LOG_SELECT_COLS} FROM delivery_logs
             WHERE profile_id = ?1
               AND company_name != ''
               AND (normalized_company = '' OR normalized_company != ?2)
             ORDER BY id DESC"
        );
        if let Ok(mut stmt) = conn.prepare(&drift_sql) {
            if let Ok(rows) = stmt.query_map(params![profile_id, norm], map_log_row) {
                for row in rows.flatten() {
                    if seen.contains(&row.id) {
                        continue;
                    }
                    if normalize_company_name(&row.company_name) == norm
                        || (!company.is_empty() && row.company_name == company)
                    {
                        seen.insert(row.id);
                        out.push(row);
                    }
                }
            }
        }
    }

    out
}

fn scope_of<'a>(
    row: &LogRow,
    job_id: i64,
    norm: &str,
    company: &str,
    hr_key: &str,
) -> Option<&'a str> {
    if job_id > 0 && row.job_id == job_id {
        return Some("job");
    }
    if company_matches(row, norm, company) {
        return Some("company");
    }
    if !hr_key.is_empty() && row.hr_key == hr_key {
        return Some("hr");
    }
    None
}

fn conflict_message(
    kind: HistoryConflictKind,
    scope: &str,
    company_label: &str,
) -> String {
    match (kind, scope) {
        (HistoryConflictKind::RealAppliedOrContacted, "job") => {
            "该岗位已有真实投递/沟通记录".to_string()
        }
        (HistoryConflictKind::RealAppliedOrContacted, "company") => {
            format!("同公司已有真实历史投递/沟通记录：{company_label}")
        }
        (HistoryConflictKind::RealAppliedOrContacted, _) => {
            "同 HR 已有真实历史投递/沟通记录".to_string()
        }
        (HistoryConflictKind::UnknownNeedsVerify, "job") => {
            "上次发送结果未知，须先核实后再决定".to_string()
        }
        (HistoryConflictKind::UnknownNeedsVerify, "company") => {
            format!("同公司上次发送结果未知，须先核实：{company_label}")
        }
        (HistoryConflictKind::UnknownNeedsVerify, _) => {
            "同 HR 上次发送结果未知，须先核实后再决定".to_string()
        }
    }
}

fn has_real_chat_messages(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "[]" || trimmed == "null" {
        return false;
    }
    let parsed = serde_json::from_str::<Value>(trimmed).unwrap_or(Value::Null);
    let arr = match parsed {
        Value::Array(items) => items,
        Value::String(inner) => serde_json::from_str::<Value>(&inner)
            .ok()
            .and_then(|v| v.as_array().cloned())
            .unwrap_or_default(),
        _ => return false,
    };
    arr.iter().any(|msg| {
        let sender = msg
            .get("sender")
            .or_else(|| msg.get("role"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_ascii_uppercase();
        if sender != "ME" && sender != "HR" {
            return false;
        }
        let text = msg.get("text").and_then(Value::as_str).unwrap_or("").trim();
        let kind = msg.get("kind").and_then(Value::as_str).unwrap_or("").trim();
        !text.is_empty() || !kind.is_empty()
    })
}

fn find_job_record_conflict_on(
    conn: &Connection,
    profile_id: &str,
    job_id: i64,
    company: &str,
    norm: &str,
) -> Option<HistoryConflict> {
    if company.trim().is_empty() && norm.is_empty() {
        return None;
    }
    let mut stmt = conn
        .prepare(
            "SELECT id, company_name, normalized_company, status, chat_messages_json, created_at, updated_at
             FROM jobs
             WHERE account_profile_id = ?1 AND id != ?2
             ORDER BY id DESC",
        )
        .ok()?;
    let rows = stmt
        .query_map(params![profile_id, job_id], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, String>(6)?,
            ))
        })
        .ok()?;
    for row in rows.flatten() {
        let (other_id, other_company, other_norm, status, chat_json, created_at, updated_at) = row;
        let same_company = (!norm.is_empty()
            && (other_norm == norm || normalize_company_name(&other_company) == norm))
            || (!company.trim().is_empty() && other_company == company.trim());
        if !same_company {
            continue;
        }
        let status_upper = status.trim().to_ascii_uppercase();
        let real_status = matches!(
            status_upper.as_str(),
            "DELIVERED" | "CONTACTED" | "REPLIED" | "INTERVIEW"
        );
        let real_chat = has_real_chat_messages(&chat_json);
        if !real_status && !real_chat {
            continue;
        }
        let label = if !company.trim().is_empty() {
            company.trim()
        } else {
            other_company.trim()
        };
        let detail = if real_status {
            format!("同公司其他岗位状态：{status_upper}")
        } else {
            "同公司其他岗位已有真实聊天记录".to_string()
        };
        let created = if updated_at.trim().is_empty() {
            created_at
        } else {
            updated_at
        };
        return Some(HistoryConflict {
            kind: HistoryConflictKind::RealAppliedOrContacted,
            scope: "company".to_string(),
            source: "job_record".to_string(),
            log_id: 0,
            job_id: other_id,
            status: status_upper,
            action: "JOB_RECORD".to_string(),
            detail,
            created_at: created,
            message: conflict_message(
                HistoryConflictKind::RealAppliedOrContacted,
                "company",
                label,
            ),
        });
    }
    None
}

/// Unified history conflict lookup for one profile. Real applied/contacted
/// records always win over unknown-receipt records; closed/retryable logs never
/// block. There is intentionally no global row limit.
pub fn find_history_conflict_on(
    conn: &Connection,
    profile_id: &str,
    job_id: i64,
    company_name: &str,
    hr_key: &str,
) -> Option<HistoryConflict> {
    let company = company_name.trim();
    let norm = normalize_company_name(company);
    let hr = hr_key.trim();
    let relevant = load_relevant_logs(conn, profile_id, job_id, company, &norm, hr);

    let mut real_best: Option<(u8, LogRow)> = None;
    let mut unknown_best: Option<(u8, LogRow)> = None;
    for row in relevant {
        let Some(scope) = scope_of(&row, job_id, &norm, company, hr) else {
            continue;
        };
        let rank = match scope {
            "job" => 0u8,
            "company" => 1u8,
            _ => 2u8,
        };
        let class = classify_log(
            &row.status,
            &row.action,
            &row.detail,
            &row.proof_json,
            row.text_sent,
            row.image_sent,
        );
        let better = |best: &Option<(u8, LogRow)>| match best {
            None => true,
            Some((best_rank, best_row)) => {
                rank < *best_rank || (rank == *best_rank && row.id > best_row.id)
            }
        };
        match class {
            HistoryLogClass::RealAppliedOrContacted => {
                if better(&real_best) {
                    real_best = Some((rank, row));
                }
            }
            HistoryLogClass::UnknownNeedsVerify => {
                if better(&unknown_best) {
                    unknown_best = Some((rank, row));
                }
            }
            HistoryLogClass::ClosedJob | HistoryLogClass::RetryableNonSent => {}
        }
    }

    let label_owned: String = if !company.is_empty() {
        company.to_string()
    } else {
        real_best
            .as_ref()
            .map(|(_, row)| row.company_name.clone())
            .or_else(|| unknown_best.as_ref().map(|(_, row)| row.company_name.clone()))
            .unwrap_or_default()
    };
    let label = label_owned.as_str();

    if let Some((_, row)) = real_best {
        let scope = scope_of(&row, job_id, &norm, company, hr)
            .unwrap_or("job")
            .to_string();
        return Some(HistoryConflict {
            kind: HistoryConflictKind::RealAppliedOrContacted,
            scope: scope.clone(),
            source: "delivery_log".to_string(),
            log_id: row.id,
            job_id: row.job_id,
            status: row.status.clone(),
            action: row.action.clone(),
            detail: row.detail.clone(),
            created_at: row.created_at.clone(),
            message: conflict_message(
                HistoryConflictKind::RealAppliedOrContacted,
                &scope,
                if label.is_empty() { row.company_name.as_str() } else { label },
            ),
        });
    }

    if let Some(record) = find_job_record_conflict_on(conn, profile_id, job_id, company, &norm) {
        return Some(record);
    }

    if let Some((_, row)) = unknown_best {
        let scope = scope_of(&row, job_id, &norm, company, hr)
            .unwrap_or("job")
            .to_string();
        return Some(HistoryConflict {
            kind: HistoryConflictKind::UnknownNeedsVerify,
            scope: scope.clone(),
            source: "delivery_log".to_string(),
            log_id: row.id,
            job_id: row.job_id,
            status: row.status.clone(),
            action: row.action.clone(),
            detail: row.detail.clone(),
            created_at: row.created_at.clone(),
            message: conflict_message(
                HistoryConflictKind::UnknownNeedsVerify,
                &scope,
                if label.is_empty() { row.company_name.as_str() } else { label },
            ),
        });
    }

    None
}

/// True when this exact job has a log classified as ClosedJob.
pub fn has_job_closed_log_on(conn: &Connection, profile_id: &str, job_id: i64) -> bool {
    let sql = format!(
        "SELECT {LOG_SELECT_COLS} FROM delivery_logs
         WHERE profile_id = ?1 AND job_id = ?2
         ORDER BY id DESC"
    );
    let Ok(mut stmt) = conn.prepare(&sql) else {
        return false;
    };
    let Ok(rows) = stmt.query_map(params![profile_id, job_id], map_log_row) else {
        return false;
    };
    let found = rows.flatten().any(|row| {
        classify_log(
            &row.status,
            &row.action,
            &row.detail,
            &row.proof_json,
            row.text_sent,
            row.image_sent,
        ) == HistoryLogClass::ClosedJob
    });
    found
}

/// True when this PREPARED job has at least one log and every log is
/// RetryableNonSent (no real / unknown / closed history).
pub fn can_recheck_prepared_job_on(conn: &Connection, profile_id: &str, job_id: i64) -> bool {
    let sql = format!(
        "SELECT {LOG_SELECT_COLS} FROM delivery_logs
         WHERE profile_id = ?1 AND job_id = ?2
         ORDER BY id DESC"
    );
    let Ok(mut stmt) = conn.prepare(&sql) else {
        return false;
    };
    let Ok(rows) = stmt.query_map(params![profile_id, job_id], map_log_row) else {
        return false;
    };
    let mut count = 0usize;
    for row in rows.flatten() {
        count += 1;
        let class = classify_log(
            &row.status,
            &row.action,
            &row.detail,
            &row.proof_json,
            row.text_sent,
            row.image_sent,
        );
        if class != HistoryLogClass::RetryableNonSent {
            return false;
        }
    }
    count > 0
}

/// All logs for one profile without any truncation limit.
pub fn list_profile_logs_on(conn: &Connection, profile_id: &str) -> Vec<Value> {
    let mut out = Vec::new();
    let sql = format!(
        "SELECT {LOG_SELECT_COLS} FROM delivery_logs
         WHERE profile_id = ?1 ORDER BY id DESC"
    );
    if let Ok(mut stmt) = conn.prepare(&sql) {
        if let Ok(rows) = stmt.query_map(params![profile_id], map_log_row) {
            for row in rows.flatten() {
                out.push(row.to_json());
            }
        }
    }
    out
}

/// All logs for one profile matching a company (exact or normalized, including
/// historical normalized_company drift). No truncation limit.
pub fn find_company_logs_on(conn: &Connection, profile_id: &str, company_name: &str) -> Vec<Value> {
    let company = company_name.trim();
    let norm = normalize_company_name(company);
    let rows = load_relevant_logs(conn, profile_id, 0, company, &norm, "");
    let mut matched: Vec<LogRow> = rows
        .into_iter()
        .filter(|row| company_matches(row, &norm, company))
        .collect();
    matched.sort_by(|a, b| b.id.cmp(&a.id));
    matched.iter().map(LogRow::to_json).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classification_covers_core_statuses() {
        assert_eq!(
            classify_log("DELIVERED", "AUTO_SEND", "", "{}", true, false),
            HistoryLogClass::RealAppliedOrContacted
        );
        assert_eq!(
            classify_log("SENT", "BOSS_HISTORY_SYNC", "", "{}", false, false),
            HistoryLogClass::RealAppliedOrContacted
        );
        assert_eq!(
            classify_log("DRAFT", "BOSS_HISTORY_SYNC", "", "{}", false, false),
            HistoryLogClass::RetryableNonSent
        );
        assert_eq!(
            classify_log("FAILED", "AUTO_SEND", "网络错误", "{}", false, false),
            HistoryLogClass::RetryableNonSent
        );
        assert_eq!(
            classify_log("FAILED", "AUTO_SEND", "部分发送", "{}", true, false),
            HistoryLogClass::UnknownNeedsVerify
        );
        assert_eq!(
            classify_log("UNKNOWN", "FIRST_GREETING", "", "{}", false, false),
            HistoryLogClass::UnknownNeedsVerify
        );
        assert_eq!(
            classify_log("PREPARED", "AUTO_SEND", "投递暂停，未确证完成：CHECK_TARGET", "{}", false, false),
            HistoryLogClass::UnknownNeedsVerify
        );
        assert_eq!(
            classify_log("PREPARED", "AUTO_SEND", "已在对应账号窗口预填好招呼语，请确认后发送", "{}", false, false),
            HistoryLogClass::RetryableNonSent
        );
        assert_eq!(
            classify_log("PREPARED", "AUTO_SEND", "Boss 上该职位已下线或停止招聘，无法发起沟通", "{}", false, false),
            HistoryLogClass::ClosedJob
        );
        assert_eq!(
            classify_log("OFFLINE", "AUTO_APPLY", "", "{}", false, false),
            HistoryLogClass::ClosedJob
        );
    }
}
