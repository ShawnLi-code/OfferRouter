use boss_ai_router_lib::api::{dispatch, AppState, NoopEventSink};
use boss_ai_router_lib::db::Database;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

static TEST_LOCK: Mutex<()> = Mutex::new(());

// V1 core behavior checks against the real production Rust API/DB layer.
// Every case runs on an isolated temporary SQLite database with fictional
// data. No browser, network, credential, or production data is touched.

struct TempDir(PathBuf);

impl TempDir {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "offerrouter-v1-core-{tag}-{}-{}",
            std::process::id(),
            rand::random::<u64>()
        ));
        fs::create_dir_all(&dir).expect("create temp test dir");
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

fn open_state(dir: &Path) -> Arc<AppState> {
    let db = Database::open_in_dir(dir).expect("open isolated router db");
    Arc::new(AppState::new(Arc::new(db), Arc::new(NoopEventSink)))
}

fn seed_job(db: &Database, ext: &str, platform: &str, company: &str) -> i64 {
    let job_url = if platform == "boss" {
        format!("https://www.zhipin.com/job_detail/{ext}.html")
    } else {
        format!("https://www.liepin.com/job/{ext}.shtml")
    };
    let (id, _) = db
        .upsert_job(&json!({
            "external_id": ext,
            "platform": platform,
            "job_title": "虚构测试工程师",
            "company_name": company,
            "city": "深圳",
            "salary_range": "10-12K",
            "job_url": job_url,
            "source_profile_id": "Profile 1",
            "assigned_profile_id": "Profile 1",
            "filter_status": "PASS",
            "risk_score": 10,
            "zone": "GREEN",
            "match_score": 80,
            "apply_advice": "DIRECT_APPLY",
            "status": "NEW"
        }))
        .expect("seed fictional job");
    id
}

fn hr_hash(raw: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(raw.trim().as_bytes());
    hasher.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

fn seed_log(
    db: &Database,
    job_id: i64,
    company: &str,
    platform: &str,
    status: &str,
    hr_key: &str,
) -> i64 {
    db.insert_delivery_log(&json!({
        "job_id": job_id,
        "company_name": company,
        "job_title": "虚构测试工程师",
        "track_key": "A",
        "profile_id": "Profile 1",
        "platform": platform,
        "action": "FIRST_GREETING",
        "greeting_text": "",
        "text_sent": false,
        "image_sent": false,
        "image_status": "NONE",
        "status": status,
        "detail": "v1 isolated fixture",
        "hr_key": hr_key,
        "proof": { "source": "auto_greet", "hr_key": hr_key, "outcome": status }
    }))
    .expect("seed fictional delivery log")
}

fn log_by_id<'a>(logs: &'a [Value], id: i64) -> &'a Value {
    logs.iter()
        .find(|row| row["id"] == json!(id))
        .expect("delivery log should exist")
}

#[test]
fn v1_duplicate_greeting_blocks_without_side_effects_and_after_restart() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = TempDir::new("dup");
    let company = "虚构示例科技一号有限公司";
    let rt = tokio::runtime::Runtime::new().unwrap();

    let log_id;
    {
        let state = open_state(tmp.path());
        let job_id = seed_job(&state.db, "v1-dup-boss", "boss", company);
        log_id = seed_log(&state.db, job_id, company, "boss", "DELIVERED", "");

        let first = rt.block_on(dispatch(
            state.clone(),
            "POST",
            &format!("/api/jobs/{job_id}/deliver"),
            "{}",
        ));
        assert_eq!(first.status, 409, "duplicate greeting must be blocked: {:?}", first.body);
        assert_eq!(first.body["code"], "DUPLICATE_GREETING");

        let second = rt.block_on(dispatch(
            state.clone(),
            "POST",
            &format!("/api/jobs/{job_id}/deliver"),
            "{}",
        ));
        assert_eq!(second.status, 409);
        assert_eq!(second.body["code"], "DUPLICATE_GREETING");
        assert_eq!(state.db.list_delivery_logs(50).len(), 1, "blocked retry must not add logs");
    }

    // Fresh state from the same directory simulates an application restart.
    let state = open_state(tmp.path());
    let logs = state.db.list_delivery_logs(50);
    assert_eq!(logs.len(), 1);
    assert_eq!(log_by_id(&logs, log_id)["status"], "DELIVERED");
    let job = state
        .db
        .get_jobs_for_state()
        .into_iter()
        .find(|j| j["company_name"] == company)
        .expect("seeded job should persist");
    let job_id = job["id"].as_i64().unwrap();
    let after_restart = rt.block_on(dispatch(
        state.clone(),
        "POST",
        &format!("/api/jobs/{job_id}/deliver"),
        "{}",
    ));
    assert_eq!(after_restart.status, 409);
    assert_eq!(after_restart.body["code"], "DUPLICATE_GREETING");

    // Same company on another platform must be blocked as cross-platform duplicate.
    let other_platform_job = seed_job(&state.db, "v1-dup-liepin", "liepin", company);
    let cross = rt.block_on(dispatch(
        state.clone(),
        "POST",
        &format!("/api/jobs/{other_platform_job}/deliver"),
        "{}",
    ));
    assert_eq!(cross.status, 409, "cross-platform duplicate must be blocked: {:?}", cross.body);
    assert_eq!(cross.body["code"], "CROSS_PLATFORM_DUPLICATE");
    assert_eq!(state.db.list_delivery_logs(50).len(), 1);
}

#[test]
fn v1_failed_or_unknown_delivery_stays_fail_closed_across_restart() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = TempDir::new("unknown");
    let company = "虚构示例科技二号有限公司";
    let hr_key = hr_hash("v1-fictional-hr-002");
    let rt = tokio::runtime::Runtime::new().unwrap();

    let job_id;
    let log_id;
    {
        let state = open_state(tmp.path());
        job_id = seed_job(&state.db, "v1-unknown-boss", "boss", company);
        log_id = seed_log(&state.db, job_id, company, "boss", "PENDING", &hr_key);

        let pending = rt.block_on(dispatch(
            state.clone(),
            "POST",
            &format!("/api/jobs/{job_id}/deliver"),
            r#"{"hrId":"v1-fictional-hr-002"}"#,
        ));
        assert_eq!(pending.status, 409, "pending receipt must block resend: {:?}", pending.body);
        assert_eq!(pending.body["code"], "UNKNOWN_RECEIPT_PENDING");

        state
            .db
            .mark_first_greeting_unknown(job_id, log_id, &hr_key, "v1 fictional send not confirmed")
            .expect("mark unknown receipt");
        let job = state.db.get_job_by_id(job_id).unwrap();
        assert_eq!(job["status"], "NEW", "unknown outcome must not fake DELIVERED status");
        let logs = state.db.list_delivery_logs(50);
        let unknown = log_by_id(&logs, log_id);
        assert_eq!(unknown["status"], "UNKNOWN");
        assert_eq!(unknown["text_sent"], false);
        assert_eq!(unknown["greeting_text"], "");

        let after_unknown = rt.block_on(dispatch(
            state.clone(),
            "POST",
            &format!("/api/jobs/{job_id}/deliver"),
            r#"{"hrId":"v1-fictional-hr-002"}"#,
        ));
        assert_eq!(after_unknown.status, 409);
        assert_eq!(after_unknown.body["code"], "UNKNOWN_RECEIPT_PENDING");

        // Wrong log id must fail atomically and leave the job untouched.
        assert!(state
            .db
            .commit_first_greeting_sent(
                job_id,
                log_id + 999,
                "Profile 1",
                "虚构招呼正文",
                &hr_key,
                "v1 mismatch",
            )
            .is_err());
        assert_eq!(state.db.get_job_by_id(job_id).unwrap()["status"], "NEW");
        assert_eq!(log_by_id(&state.db.list_delivery_logs(50), log_id)["status"], "UNKNOWN");
    }

    // Restart: UNKNOWN receipt and NEW job status must survive persistent storage.
    let state = open_state(tmp.path());
    let job = state.db.get_job_by_id(job_id).unwrap();
    assert_eq!(job["status"], "NEW");
    let logs = state.db.list_delivery_logs(50);
    assert_eq!(logs.len(), 1);
    assert_eq!(log_by_id(&logs, log_id)["status"], "UNKNOWN");
    let after_restart = rt.block_on(dispatch(
        state.clone(),
        "POST",
        &format!("/api/jobs/{job_id}/deliver"),
        r#"{"hrId":"v1-fictional-hr-002"}"#,
    ));
    assert_eq!(after_restart.status, 409);
    assert_eq!(after_restart.body["code"], "UNKNOWN_RECEIPT_PENDING");
}

#[test]
fn v1_confirmed_sent_commit_is_idempotent_and_persists_after_restart() {
    let tmp = TempDir::new("sent");
    let company = "虚构示例科技三号有限公司";
    let hr_key = hr_hash("v1-fictional-hr-003");
    let text = "您好，虚构候选人希望了解这个测试岗位。";

    let job_id;
    let log_id;
    {
        let state = open_state(tmp.path());
        job_id = seed_job(&state.db, "v1-sent-boss", "boss", company);
        log_id = seed_log(&state.db, job_id, company, "boss", "PENDING", &hr_key);

        let first = state
            .db
            .commit_first_greeting_sent(job_id, log_id, "Profile 1", text, &hr_key, "v1 confirmed")
            .expect("first confirmed commit succeeds");
        assert_eq!(first["status"], "SENT");
        assert_eq!(state.db.get_job_by_id(job_id).unwrap()["status"], "DELIVERED");
        let logs = state.db.list_delivery_logs(50);
        let sent = log_by_id(&logs, log_id);
        assert_eq!(sent["status"], "SENT");
        assert_eq!(sent["text_sent"], true);
        assert_eq!(sent["greeting_text"], text);

        // Replaying the same commit must not create a second transition or log.
        assert!(state
            .db
            .commit_first_greeting_sent(job_id, log_id, "Profile 1", text, &hr_key, "v1 replay")
            .is_err());
        assert_eq!(state.db.list_delivery_logs(50).len(), 1);
    }

    let state = open_state(tmp.path());
    let logs = state.db.list_delivery_logs(50);
    assert_eq!(logs.len(), 1);
    assert_eq!(log_by_id(&logs, log_id)["status"], "SENT");
    assert_eq!(state.db.get_job_by_id(job_id).unwrap()["status"], "DELIVERED");
}

#[test]
fn v1_authorization_boundary_blocks_auto_greet_outside_desktop_entry() {
    let tmp = TempDir::new("auth");
    let state = open_state(tmp.path());
    let rt = tokio::runtime::Runtime::new().unwrap();

    // The CLI/MCP-facing dispatch entry must never start auto-greeting.
    let blocked = rt.block_on(dispatch(
        state.clone(),
        "POST",
        "/api/search",
        r#"{"autoGreet":true,"keywords":["虚构测试"]}"#,
    ));
    assert_eq!(blocked.status, 403);
    assert!(blocked.body["error"].is_string());
    assert!(state.db.get_jobs_for_state().is_empty(), "blocked request must not mutate jobs");
}
