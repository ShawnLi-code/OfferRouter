use serde_json::{json, Value};
use std::io::Write;
use std::process::{Command, Stdio};
use std::sync::Arc;

use crate::db::Database;

pub mod mail_config;
pub mod notifier;

pub const ENV_HOST: &str = "OFFERROUTER_SMTP_HOST";
pub const ENV_USER: &str = "OFFERROUTER_SMTP_USER";
pub const ENV_PASS: &str = "OFFERROUTER_SMTP_PASS";
pub const ENV_TO: &str = "OFFERROUTER_SMTP_TO";
pub const ENV_FROM: &str = "OFFERROUTER_SMTP_FROM";
pub const ENV_PYTHON: &str = "OFFERROUTER_PYTHON";

pub const TARGET_EVENT_TYPES: [&str; 2] = ["NEW_REPLY", "INTERVIEW_INVITE"];

const SMTP_SUMMARY_PY: &str = include_str!("smtp_summary.py");
const MAX_COMPANY_CHARS: usize = 60;
const MAX_JOB_CHARS: usize = 80;
const MAX_SUMMARY_CHARS: usize = 180;
const MAX_LISTED_EVENTS: usize = 20;
const MAX_BODY_CHARS: usize = 4000;

fn env_has(name: &str) -> bool {
    std::env::var(name)
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false)
}

pub fn is_configured() -> bool {
    let pass_ok = std::env::var(ENV_PASS)
        .map(|v| !v.is_empty())
        .unwrap_or(false);
    pass_ok && env_has(ENV_HOST) && env_has(ENV_USER) && env_has(ENV_TO)
}

pub fn sanitize_text(raw: &str, max_chars: usize) -> String {
    let mut out = String::new();
    let mut pending_space = false;
    for ch in raw.chars() {
        if ch == '\n' || ch == '\r' || ch == '\t' || ch.is_whitespace() {
            if !out.is_empty() {
                pending_space = true;
            }
            continue;
        }
        if ch.is_control()
            || matches!(
                ch,
                '\u{2028}'
                    | '\u{2029}'
                    | '\u{200B}'
                    | '\u{200E}'
                    | '\u{200F}'
                    | '\u{FEFF}'
                    | '\u{202A}'..='\u{202E}'
                    | '\u{2066}'..='\u{2069}'
            )
        {
            continue;
        }
        if pending_space {
            out.push(' ');
            pending_space = false;
        }
        out.push(ch);
    }
    let trimmed = out.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let mut shortened: String = trimmed.chars().take(max_chars.saturating_sub(1)).collect();
    shortened.push('…');
    shortened
}

fn event_type_label(event_type: &str) -> &'static str {
    match event_type {
        "NEW_REPLY" => "新回复",
        "INTERVIEW_INVITE" => "面试/笔试邀请",
        _ => "新动态",
    }
}

pub fn select_target_events(events: &[Value]) -> Vec<Value> {
    events
        .iter()
        .filter(|event| {
            event
                .get("id")
                .and_then(Value::as_i64)
                .is_some_and(|id| id > 0)
                && event
                    .get("event_type")
                    .and_then(Value::as_str)
                    .is_some_and(|t| TARGET_EVENT_TYPES.contains(&t))
        })
        .cloned()
        .collect()
}

pub fn build_summary_email(events: &[Value], generated_at: &str) -> (String, String) {
    let total = events.len();
    let subject = format!("[OfferRouter] 新沟通动态摘要（{} 条）", total);
    let mut body = String::new();
    body.push_str("OfferRouter 新沟通动态摘要（仅摘要，不读取整段聊天；本邮件不自动回复）\n");
    body.push_str(&format!(
        "生成时间：{}\n",
        sanitize_text(generated_at, 40)
    ));
    body.push_str("----------------------------------------\n");

    let mut included = 0usize;
    for event in events.iter().take(MAX_LISTED_EVENTS) {
        let event_type = event.get("event_type").and_then(Value::as_str).unwrap_or("");
        let company = sanitize_text(
            event.get("company_name").and_then(Value::as_str).unwrap_or(""),
            MAX_COMPANY_CHARS,
        );
        let title = sanitize_text(
            event.get("job_title").and_then(Value::as_str).unwrap_or(""),
            MAX_JOB_CHARS,
        );
        let summary = sanitize_text(
            event.get("summary").and_then(Value::as_str).unwrap_or(""),
            MAX_SUMMARY_CHARS,
        );
        let platform = sanitize_text(
            event
                .get("payload")
                .and_then(|p| p.get("platform_label"))
                .and_then(Value::as_str)
                .unwrap_or(""),
            24,
        );
        let mut line = format!("{}. [{}]", included + 1, event_type_label(event_type));
        if !platform.is_empty() {
            line.push_str(&format!("【{}】", platform));
        }
        if !company.is_empty() || !title.is_empty() {
            let company_text = if company.is_empty() { "未知公司" } else { company.as_str() };
            let title_text = if title.is_empty() { "未知岗位" } else { title.as_str() };
            line.push_str(&format!(" {} · {}", company_text, title_text));
        }
        if !summary.is_empty() {
            line.push_str(&format!(" — {}", summary));
        }
        line.push('\n');
        if body.chars().count() + line.chars().count() > MAX_BODY_CHARS {
            break;
        }
        body.push_str(&line);
        included += 1;
    }
    if total > included {
        body.push_str(&format!(
            "（另有 {} 条新动态未在摘要展开，请打开 OfferRouter 查看）\n",
            total - included
        ));
    }
    body.push_str("----------------------------------------\n");
    body.push_str("请打开 OfferRouter「沟通跟进」查看详情。\n");
    (subject, body)
}

fn python_candidates() -> Vec<(String, Vec<String>)> {
    let mut out = Vec::new();
    if let Ok(custom) = std::env::var(ENV_PYTHON) {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            out.push((trimmed.to_string(), vec!["-I".into(), "-c".into(), SMTP_SUMMARY_PY.into()]));
        }
    }
    out.push(("python".into(), vec!["-I".into(), "-c".into(), SMTP_SUMMARY_PY.into()]));
    out.push(("python3".into(), vec!["-I".into(), "-c".into(), SMTP_SUMMARY_PY.into()]));
    #[cfg(windows)]
    out.push(("py".into(), vec!["-3".into(), "-I".into(), "-c".into(), SMTP_SUMMARY_PY.into()]));
    out
}

fn run_python_smtp_payload(payload: String) -> Result<(), &'static str> {
    let mut last_error = "PYTHON_UNAVAILABLE";
    for (program, args) in python_candidates() {
        let mut command = Command::new(&program);
        command
            .args(&args)
            .env_remove(ENV_PASS)
            .env_remove(ENV_USER)
            .env_remove(ENV_FROM)
            .env_remove(ENV_TO)
            .env_remove(ENV_HOST)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => {
                last_error = "PYTHON_UNAVAILABLE";
                continue;
            }
        };
        if let Some(mut stdin) = child.stdin.take() {
            if stdin.write_all(payload.as_bytes()).is_err() {
                let _ = child.kill();
                let _ = child.wait();
                last_error = "SMTP_SEND_FAILED";
                continue;
            }
        }
        let output = match child.wait_with_output() {
            Ok(output) => output,
            Err(_) => {
                last_error = "SMTP_SEND_FAILED";
                continue;
            }
        };
        let stdout = String::from_utf8_lossy(&output.stdout);
        let code = stdout
            .lines()
            .rev()
            .map(str::trim)
            .find(|line| !line.is_empty())
            .unwrap_or("");
        return match code {
            "OK" => Ok(()),
            "ERR:CONFIG" => Err("INVALID_CONFIG"),
            "ERR:CERT" => Err("CERT_VERIFY_FAILED"),
            "ERR:AUTH" => Err("AUTH_FAILED"),
            "ERR:CONNECT" => Err("CONNECT_FAILED"),
            "ERR:SMTP" => Err("SMTP_SEND_FAILED"),
            "ERR:INPUT" => Err("INVALID_SUMMARY"),
            _ => Err("SMTP_SEND_FAILED"),
        };
    }
    Err(last_error)
}

/// Send through the backend Python SMTP helper with an explicitly resolved
/// runtime config. The authorization code is passed via stdin JSON only (never
/// argv, persistent env, logs, or SQLite).
pub fn run_python_smtp_configured(
    subject: &str,
    body: &str,
    cfg: &mail_config::RuntimeMailConfig,
) -> Result<(), &'static str> {
    let payload = serde_json::to_string(&json!({
        "subject": subject,
        "body": body,
        "smtp": {
            "host": cfg.host, "port": cfg.port, "security": cfg.security,
            "user": cfg.user,
            "pass": cfg.secret,
            "to": cfg.to,
            "from": cfg.from
        }
    }))
    .unwrap_or_else(|_| "{}".to_string());
    #[cfg(windows)]
    let payload = {
        use base64::Engine;
        let data=mail_config::dpapi_with_entropy(payload.as_bytes(), true).ok_or("SECRET_ENCRYPT_FAILED")?;
        base64::engine::general_purpose::STANDARD.encode(data)
    };
    run_python_smtp_payload(payload)
}

pub fn status_payload(db: &Database) -> Value {
    notifier::status_payload(db)
}

pub fn trigger_after_sync(db: Arc<Database>, events: &[Value]) -> Option<usize> {
    notifier::trigger_with_arc(db, events)
}

pub fn on_settings_changed(db: &Database) {
    notifier::on_settings_changed(db);
}

pub fn save_secret_desktop(db: &Database, secret: &str) -> Result<(), String> {
    let path = mail_config::profile_credential_path(&db.active_profile_id())?;
    mail_config::save_secret_to_path(&path, secret)
}

pub fn send_test_email(db: &Database) -> Result<Value, String> {
    notifier::send_test_email_production(db)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    fn temp_db(tag: &str) -> (Arc<Database>, PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "offerrouter_email_summary_{}_{}_{}",
            tag,
            std::process::id(),
            chrono::Utc::now().timestamp_millis()
        ));
        fs::create_dir_all(&dir).unwrap();
        let db = Arc::new(Database::open_in_dir(&dir).unwrap());
        (db, dir)
    }

    #[test]
    fn sanitize_strips_controls_and_limits_length() {
        let cleaned = sanitize_text("  虚构公司\r\nBcc: evil\u{0007}\t 测试  ", 120);
        assert!(!cleaned.contains('\r') && !cleaned.contains('\n'));
        assert!(cleaned.contains("虚构公司 Bcc: evil 测试"));
        let long = "测".repeat(100);
        let shortened = sanitize_text(&long, 20);
        assert_eq!(shortened.chars().count(), 20);
        assert!(shortened.ends_with('…'));
    }

    #[test]
    fn summary_is_limited_and_neutralizes_injection() {
        let events: Vec<Value> = (0..25)
            .map(|i| {
                json!({
                    "id": i + 1,
                    "event_type": if i % 2 == 0 { "NEW_REPLY" } else { "INTERVIEW_INVITE" },
                    "company_name": format!("虚构公司{}\r\nBcc: evil{}", i, i),
                    "job_title": "岗位\t标题".repeat(20),
                    "summary": "摘要\r\n伪造头部".repeat(60),
                    "payload": { "platform_label": "BOSS" }
                })
            })
            .collect();
        let (subject, body) = build_summary_email(&events, "2026-12-24T00:00:00Z");
        assert!(subject.starts_with("[OfferRouter]"));
        assert!(!subject.contains('\r') && !subject.contains('\n'));
        assert!(!body.contains("\nBcc:"));
        assert!(body.chars().count() <= MAX_BODY_CHARS + 200);
        assert!(body.contains("另有"));
    }

    #[test]
    fn filters_only_new_reply_and_interview_with_id() {
        let events = vec![
            json!({"id": 1, "event_type": "NEW_REPLY"}),
            json!({"id": 2, "event_type": "INTERVIEW_INVITE"}),
            json!({"id": 3, "event_type": "UNREAD_INCREASED"}),
            json!({"event_type": "NEW_REPLY"}),
        ];
        let picked = select_target_events(&events);
        assert_eq!(picked.len(), 2);
    }

    #[test]
    fn event_id_claim_is_idempotent_and_status_visible() {
        let (db, dir) = temp_db("dedupe");
        let event = json!({
            "platform": "boss",
            "job_id": Value::Null,
            "event_type": "NEW_REPLY",
            "dedup_key": "email-summary-test-unique",
            "company_name": "虚构公司",
            "job_title": "测试工程师",
            "summary": "虚构摘要",
            "payload": {}
        });
        let first_id = db.insert_sync_event_with_id(&event).unwrap().unwrap();
        assert!(db.insert_sync_event_with_id(&event).unwrap().is_none());
        assert!(db.claim_event_email(first_id, "NEW_REPLY", None).unwrap());
        assert!(!db.claim_event_email(first_id, "NEW_REPLY", None).unwrap());
        assert_eq!(db.mark_event_emails(&[first_id], "FAILED", "AUTH_FAILED"), 1);
        let rows = db.list_event_email_log(10);
        assert_eq!(rows[0]["event_id"].as_i64(), Some(first_id));
        assert_eq!(rows[0]["status"].as_str(), Some("FAILED"));
        assert_eq!(rows[0]["error"].as_str(), Some("AUTH_FAILED"));
        let _ = fs::remove_dir_all(dir);
    }
}
