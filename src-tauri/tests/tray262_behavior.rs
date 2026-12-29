use boss_ai_router_lib::api::{dispatch, AppState, NoopEventSink};
use boss_ai_router_lib::db::Database;
use boss_ai_router_lib::email_summary;
use boss_ai_router_lib::monitor;
use boss_ai_router_lib::tray_policy::{
    should_hide_on_close, toggle_menu_text, TrayPolicy, MENU_TEXT_PAUSE, MENU_TEXT_RESUME,
};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

static PAUSE_LOCK: Mutex<()> = Mutex::new(());

// All cases use isolated temporary SQLite databases and fictional data.
// No browser/network/SMTP/production database/credential is touched.

struct TempDir(PathBuf);

impl TempDir {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "offerrouter-tray262-{tag}-{}-{}",
            std::process::id(),
            rand::random::<u64>()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }
    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct PausedGuard(#[allow(dead_code)] MutexGuard<'static, ()>);

impl PausedGuard {
    fn lock() -> Self {
        let guard = PAUSE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        monitor::set_paused(false);
        Self(guard)
    }
}

impl Drop for PausedGuard {
    fn drop(&mut self) {
        monitor::set_paused(false);
    }
}

#[test]
fn tray262_pause_toggles_state_payload_and_keeps_manual_actions() {
    let _guard = PausedGuard::lock();
    let tmp = TempDir::new("state");
    let db = Arc::new(Database::open_in_dir(tmp.path()).expect("open temp db"));
    let state = Arc::new(AppState::new(db, Arc::new(NoopEventSink)));
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let before = dispatch(state.clone(), "GET", "/api/state", "").await;
        assert_eq!(before.status, 200);
        assert_eq!(before.body["monitorPaused"], json!(false));

        assert!(monitor::set_paused(true));
        assert!(monitor::is_paused());
        assert!(!monitor::automatic_checks_allowed());

        let paused = dispatch(state.clone(), "GET", "/api/state", "").await;
        assert_eq!(paused.status, 200);
        assert_eq!(paused.body["monitorPaused"], json!(true));

        // Manual import still works while automatic monitoring is paused.
        let imported = dispatch(
            state.clone(),
            "POST",
            "/api/jobs/import",
            &json!({
                "runWebSearch": false,
                "jobs": [{
                    "external_id": "tray262-fictional-job-1",
                    "job_title": "虚构测试工程师",
                    "company_name": "虚构示例科技有限公司",
                    "city": "深圳",
                    "salary_range": "15-20K",
                    "experience_req": "1-3年",
                    "jd_text": "仅用于托盘暂停状态下的离线手动功能验证。"
                }]
            })
            .to_string(),
        )
        .await;
        assert_eq!(imported.status, 200, "manual import must not be blocked by monitor pause");
        assert_eq!(imported.body["jobs"].as_array().map(|a| a.len()), Some(1));

        // Resume restores the flag and the production gate.
        assert!(!monitor::set_paused(false));
        assert!(monitor::automatic_checks_allowed());
        let resumed = dispatch(state.clone(), "GET", "/api/state", "").await;
        assert_eq!(resumed.body["monitorPaused"], json!(false));
    });
}

#[test]
fn tray262_notifier_trigger_is_skipped_while_paused_without_touching_state() {
    let _guard = PausedGuard::lock();
    let tmp = TempDir::new("notifier");
    let db = Arc::new(Database::open_in_dir(tmp.path()).expect("open temp db"));
    db.set_setting("email_notify_enabled", "true").expect("save fake enabled flag");
    db.set_setting("email_smtp_user", "fixture@example.invalid").expect("save fake user");
    db.set_setting("email_smtp_to", "fixture-to@example.invalid").expect("save fake recipient");
    // Fictional non-deliverable secret; the paused path returns before any send thread exists.
    std::env::set_var("OFFERROUTER_SMTP_PASS", "fixture-not-a-real-secret");
    assert!(email_summary::mail_config::is_active(&db));

    let events = vec![json!({
        "id": 1,
        "event_type": "NEW_REPLY",
        "company_name": "虚构示例科技有限公司",
        "job_title": "虚构测试工程师",
        "summary": "虚构回复摘要"
    })];
    monitor::set_paused(true);
    let result = email_summary::trigger_after_sync(db.clone(), &events);
    assert_eq!(result, None);
    let status = boss_ai_router_lib::email_summary::notifier::read_state_status(&db);
    let outbox_empty = status
        .get("recent")
        .and_then(Value::as_array)
        .map(|rows| rows.is_empty())
        .unwrap_or(true);
    assert!(outbox_empty, "paused trigger must not enqueue outbox rows: {status}");

    std::env::remove_var("OFFERROUTER_SMTP_PASS");
}

#[test]
fn tray262_close_decision_helpers_match_tray_and_quit_lifecycle() {
    let policy = TrayPolicy::new();
    assert!(!policy.tray_ready());
    assert!(!should_hide_on_close(&policy), "no tray -> close must exit normally");

    policy.set_tray_ready(true);
    assert!(policy.tray_ready());
    assert!(should_hide_on_close(&policy), "tray ready -> X hides window");
    assert_eq!(toggle_menu_text(false), MENU_TEXT_PAUSE);
    assert_eq!(toggle_menu_text(true), MENU_TEXT_RESUME);

    assert!(policy.mark_quitting());
    assert!(policy.is_quitting());
    assert!(!should_hide_on_close(&policy), "explicit quit must not be intercepted");
    assert!(!policy.mark_quitting(), "quit is idempotent");
}
