use boss_ai_router_lib::api::{dispatch, AppState, NoopEventSink};
use boss_ai_router_lib::db::{today_date_str, Database, LEGACY_UNKNOWN_PROFILE};
use boss_ai_router_lib::email_summary::notifier::{
    decorate_email, dispatch_outbox_at, read_state_status, render_email_html, render_email_parts,
    tick_and_prepare, tick_with_sender, TOKEN_DAILY, TOKEN_INVITE, TOKEN_REPLY,
};
use boss_ai_router_lib::platform_probe::{
    reset_for_tests, set_cooldown_secs, set_mock_executor,
};
use boss_ai_router_lib::platform_sync::{
    chat_message_fingerprint, merge_chat_messages, merge_cursor_state, normalize_boss_chat_item,
    reconcile_platform_items,
};
use chrono::{DateTime, FixedOffset, TimeZone};
use rusqlite::params;
use serde_json::{json, Map, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

struct TempDir(PathBuf);

impl TempDir {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "offerrouter-v2-isolation-{tag}-{}-{}",
            std::process::id(),
            rand::random::<u64>()
        ));
        fs::create_dir_all(&dir).expect("create isolated temp dir");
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

// The production runner invokes "<binary> nodejs" with the wrapped script on stdin.
// Point it at this test executable so no browser or network can be used.
#[test]
fn fixture_nodejs() {
    use boss_ai_router_lib::ego::*;
    use std::io::{Read, Write};
    if std::env::args().nth(1).as_deref() != Some("nodejs") {
        return;
    }
    let mut script = String::new();
    std::io::stdin().read_to_string(&mut script).unwrap();
    let args: Value = serde_json::from_str(script.lines().next().unwrap()
        .strip_prefix("const __ARGS__ = ").unwrap().strip_suffix(';').unwrap()).unwrap();
    if script == wrap_ego_script(SYNC_RESUME_JS, &args)
        || (script == wrap_ego_script(SYNC_BOSS_CHATS_JS, &args) && args.get("lastCursor").is_none())
    {
        assert_eq!(args["profileId"], "Profile 1");
        let result = json!({"status":"OK","parsed":{"summaryText":"fixture-one","fullRawText":"fixture-one"},"chats":[]});
        writeln!(std::io::stdout(), "\nRESULT_JSON:{result}").unwrap();
        return;
    }
    let (platform, _) = [
        ("boss", SYNC_BOSS_CHATS_JS), ("zhaopin", SYNC_ZHAOPIN_JS),
        ("job51", SYNC_JOB51_JS), ("nowcoder", SYNC_NOWCODER_JS),
        ("liepin", SYNC_LIEPIN_JS), ("email163", SYNC_EMAIL163_JS),
    ].into_iter().find(|(_, js)| script == wrap_ego_script(js, &args)).unwrap();
    assert_eq!(args["profileId"], "Profile 1");
    if args["cursor"] == "invalid" {
        writeln!(std::io::stdout(), "\nRESULT_JSON:invalid").unwrap();
        return;
    }
    if args["cursor"] == "not-ready" {
        writeln!(std::io::stdout(), "\nRESULT_JSON:{}", json!({"status":"NOT_READY"})).unwrap();
        return;
    }
    let full = args["mode"] == "full_history";
    let targeted = args["targetCompany"] == "星河智造";
    if full {
        assert!(targeted);
        let expected = match platform {
            "boss" => "https://www.zhipin.com/job_detail/12345678.html".to_string(),
            "email163" => String::new(),
            _ => format!("https://example.invalid/{platform}/12345678"),
        };
        assert_eq!(args["targetJobUrl"], expected);
    } else {
        assert_eq!(args["mode"],"incremental");
        assert_eq!(args["targetCompany"],"");
        assert_eq!(args["targetJobUrl"],"");
    }
    assert_eq!(args["cursor"], args["lastCursor"]["cursor"]);
    let offset = args["cursor"]["offset"].as_u64().unwrap();
    let mut messages = json!([
        {"sender":"ME","time":"09:00","text":"你好"},
        {"sender":"HR","time":"09:10","text":"收到"},
        {"sender":"hr","time":"09:10","text":"收到 "}
    ]);
    if full {
        messages = json!([{"sender":"HR","time":"09:10","text":"收到"},
                          {"sender":"HR","time":"10:00","text":"请确认时间"}]);
    }
    let mut result = json!({"status":"OK","mode":args["mode"],"cursor":{"offset":offset+1},
        "hasMore":!full,"historyComplete":full});
    let mut row = json!({"source":"chat","job_id":"12345678","job_number":"12345678",
        "company_name":"星河智造","job_title":"测试开发工程师",
        "job_url":format!("https://example.invalid/{platform}/12345678"),
        "last_msg":"列表预览","last_sender":"HR","messages":messages,"historyComplete":full});
    match platform {
        "boss" => {
            row["external_id"] = json!("12345678");
            row["thread"] = json!({"contextComplete":true,"messages":messages});
            result["chats"] = json!([row]);
        }
        "email163" => {
            result["inbox"] = json!([{"sender":"星河智造","subject":"测试开发工程师","messages":messages}]);
        }
        _ => {
            let mut other = row.clone();
            other["job_id"] = json!("87654321");
            other["job_number"] = json!("87654321");
            other["job_url"] = json!("https://example.invalid/other");
            other["messages"] = json!([{"sender":"HR","text":"其他岗位"}]);
            result["items"] = if targeted { json!([other, row]) } else { json!([row]) };
        }
    }
    writeln!(std::io::stdout(), "\nRESULT_JSON:{result}").unwrap();
}

#[tokio::test]
async fn six_platform_sync_round_trip_through_script_process_and_sqlite() {
    let tmp = TempDir::new("six-sync");
    let state = open_state(tmp.path());
    state.db.set_setting("ego_browser_path", std::env::current_exe().unwrap().to_str().unwrap()).unwrap();
    for p in boss_ai_router_lib::platform_probe::PROBE_PLATFORMS {
        state.db.update_platform_sync_state(p, &json!({"enabled":true,"last_cursor":{"cursor":{"offset":1}}})).unwrap();
        let res = dispatch(state.clone(), "POST", "/api/deliveries/sync-platforms",
            &json!({"platforms":[p],"mode":"incremental"}).to_string()).await;
        assert_eq!(res.body["platform_results"][p]["status"], "OK", "{p} {}",res.body["platform_results"]);
        let job = state.db.get_jobs_for_state().into_iter().find(|j|j["platform"]==p).unwrap();
        let id = job["id"].as_i64().unwrap();
        assert_eq!(job["chat_messages"].as_array().unwrap().len(), 2, "{p} {}", job["chat_messages"]);
        let cursor = || state.db.get_platform_sync_states().into_iter()
            .find(|s|s["platform"]==p).unwrap()["last_cursor"].clone();
        assert_eq!(cursor()["hasMore"], true);
        assert_eq!(cursor()["historyComplete"], false);
        let path = format!("/api/jobs/{id}/sync-chat");
        let wrong = dispatch(state.clone(),"POST",&path,r#"{"profileId":"Profile 2"}"#).await;
        assert_eq!(wrong.status, 403);
        for n in 3..=4 {
            let r = dispatch(state.clone(),"POST",&path,r#"{"profileId":"Profile 1"}"#).await;
            assert_eq!(r.status, 200, "{p} {}", r.body["error"]);
            assert_eq!(r.body["ok"], true, "{p}");
            assert_eq!(r.body["contextComplete"],true);
            assert_eq!(r.body["messages"],r.body["chat_messages"]);
            assert_eq!(r.body["messages"][0]["text"],"你好");
            assert_eq!(r.body["messages"][2]["text"],"请确认时间", "{p}");
            assert_eq!(r.body["messages"].as_array().unwrap().len(), 3);
            assert_eq!(r.body["messages"],state.db.get_job_by_id(id).unwrap()["chat_messages"]);
            assert_eq!(cursor()["cursor"]["offset"],n);
            assert_eq!(cursor()["hasMore"],false);
            assert_eq!(cursor()["historyComplete"],true);
        }
        if p == "boss" {
            let before = state.db.get_job_by_id(id).unwrap();
            let malformed = dispatch(state.clone(),"POST",&path,r#"{"cursor":"invalid"}"#).await;
            assert_eq!(malformed.status,502);
            let skipped = dispatch(state.clone(),"POST",&path,r#"{"cursor":"not-ready"}"#).await;
            assert_eq!(skipped.body["ok"],false);
            assert_eq!(skipped.body["contextComplete"],false);
            assert_eq!(skipped.body["messages"],before["chat_messages"]);
            assert_eq!(state.db.get_job_by_id(id).unwrap()["chat_messages"],before["chat_messages"]);
            assert_eq!(cursor()["cursor"]["offset"],4);
        }
    }
}

fn at(y: i32, m: u32, d: u32, h: u32, min: u32) -> DateTime<FixedOffset> {
    FixedOffset::east_opt(8 * 3600)
        .unwrap()
        .with_ymd_and_hms(y, m, d, h, min, 0)
        .single()
        .unwrap()
}

fn seed_job(db: &Database, profile: &str, ext: &str, company: &str, title: &str, status: &str, filter: &str) -> i64 {
    let (id, _) = db
        .upsert_job(&json!({
            "external_id": ext,
            "platform": "boss",
            "job_title": title,
            "company_name": company,
            "normalized_company": boss_ai_router_lib::db::normalize_company_name(company),
            "city": "深圳",
            "salary_range": "10-12K",
            "experience_req": "1-3年",
            "jd_text": "负责接口自动化测试与测试用例设计。",
            "job_url": format!("https://www.zhipin.com/job_detail/{ext}.html"),
            "source_profile_id": profile,
            "assigned_profile_id": profile,
            "filter_status": filter,
            "filter_reason": if filter == "FILTERED" { "模拟过滤" } else { "" },
            "risk_score": 10,
            "zone": "GREEN",
            "match_score": 80,
            "apply_advice": "DIRECT_APPLY",
            "status": status,
            "recruiter_name": "陈女士"
        }))
        .expect("seed fictional job");
    id
}

fn add_event(
    db: &Database,
    profile: &str,
    event_type: &str,
    summary: &str,
    dedup: &str,
    job_id: Option<i64>,
    platform: &str,
) -> Option<i64> {
    db.insert_sync_event_with_id(&json!({
        "platform": platform,
        "profile_id": profile,
        "job_id": job_id,
        "event_type": event_type,
        "dedup_key": dedup,
        "company_name": "",
        "job_title": "",
        "summary": summary,
        "payload": {
            "platform": platform,
            "platform_label": "BOSS",
            "status": "REPLIED",
            "unread_count": 1
        }
    }))
    .expect("insert event")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dual_profile_isolation_end_to_end() {
    let tmp = TempDir::new("dual");
    let state = open_state(tmp.path());
    let today = today_date_str();

    // Profile 1 config + data
    let saved = dispatch(
        state.clone(),
        "POST",
        "/api/settings",
        &json!({
            "watchlist_keywords": ["Rust"],
            "expected_cities": ["深圳"],
            "job_profile_preset": "backend",
            "home_address": "Profile1Address"
        })
        .to_string(),
    )
    .await;
    assert_eq!(saved.status, 200, "{:?}", saved.body);
    state.db.set_setting("email_smtp_to", "p1@example.invalid").unwrap();
    let p1_job = seed_job(&state.db, "Profile 1", "dup-ext", "共享公司", "后端工程师", "NEW", "PASS");
    state
        .db
        .upsert_resume("A", &json!({"summary": "Profile 1 专属简历", "skills": ["Rust"]}))
        .unwrap();
    state.db.add_blacklist("Profile1黑名单公司", "仅 Profile 1").unwrap();
    state.db.insert_delivery_log(&json!({
        "job_id": p1_job,
        "company_name": "共享公司",
        "job_title": "后端工程师",
        "track_key": "A",
        "profile_id": "Profile 1",
        "platform": "boss",
        "action": "FIRST_GREETING",
        "status": "DELIVERED",
        "hr_key": "hr-p1-only",
        "detail": "p1 delivery"
    })).unwrap();
    state.db.insert_patrol_run(&json!({
        "profiles": ["Profile 1"],
        "mode": "PATROL",
        "keywords": ["Rust"],
        "summary": "p1 patrol"
    })).unwrap();
    add_event(&state.db, "Profile 1", "NEW_REPLY", "p1 event", "shared-dedup", Some(p1_job), "boss");
    state.db.update_platform_sync_state("boss", &json!({
        "status": "VERIFICATION_REQUIRED",
        "breaker_date": today,
        "breaker_reason": "Profile 1 熔断",
        "last_cursor": {"cursor": "p1-cursor"}
    })).unwrap();
    state.db.set_track_breaker("Profile 1", "Profile 1 账号熔断");

    // Switch to Profile 2: must not inherit or overwrite Profile 1 state.
    let switched = dispatch(
        state.clone(),
        "POST",
        "/api/profile/switch",
        &json!({"profileId": "Profile 2"}).to_string(),
    )
    .await;
    assert_eq!(switched.status, 200, "{:?}", switched.body);
    assert_eq!(switched.body["profileId"], "Profile 2");
    assert_eq!(switched.body["previousProfileId"], "Profile 1");
    assert_eq!(switched.body["active_profile_id"], json!("Profile 2"));
    assert_eq!(switched.body["state"]["active_profile_id"], json!("Profile 2"));
    assert_eq!(switched.body["state"]["jobs"].as_array().unwrap().len(), 0);
    assert_eq!(switched.body["state"]["logs"].as_array().unwrap().len(), 0);
    assert_eq!(switched.body["state"]["blacklist"].as_array().unwrap().len(), 0);
    assert_eq!(switched.body["state"]["patrol_runs"].as_array().unwrap().len(), 0);
    assert_eq!(switched.body["state"]["unnotified_events"].as_array().unwrap().len(), 0);
    assert_eq!(switched.body["state"]["settings"]["job_profile_preset"], json!("general"));
    assert_eq!(switched.body["state"]["settings"]["watchlist_keywords"], json!("[]"));
    assert_eq!(switched.body["state"]["settings"]["email_smtp_to"], json!(""));
    assert_eq!(switched.body["state"]["settings"]["home_address"], json!(""));
    let p2_resumes = state.db.get_all_resumes();
    assert!(p2_resumes.iter().all(|r| r["summary"] != "Profile 1 专属简历"));

    let p2_platforms = state.db.get_platform_sync_states_for_profile("Profile 2");
    assert_eq!(p2_platforms.len(), 6);
    for p in &p2_platforms {
        assert_eq!(p["status"], "IDLE");
        assert_eq!(p["breaker_active"], false);
        assert_eq!(p["last_cursor"], json!({}));
    }
    let p1_platforms = state.db.get_platform_sync_states_for_profile("Profile 1");
    let p1_boss = p1_platforms.iter().find(|p| p["platform"] == "boss").unwrap();
    assert_eq!(p1_boss["status"], "VERIFICATION_REQUIRED");
    assert_eq!(p1_boss["breaker_active"], true);
    assert_eq!(p1_boss["last_cursor"]["cursor"], "p1-cursor");
    let p1_tracks = state.db.get_tracks();
    assert_eq!(p1_tracks[0]["profile_id"], "Profile 2");
    assert_eq!(p1_tracks[0]["breaker_active"], false);

    // Profile 2 can store the same external_id independently.
    let p2_job = seed_job(&state.db, "Profile 2", "dup-ext", "共享公司", "后端工程师", "NEW", "PASS");
    assert_ne!(p1_job, p2_job);
    state.db.insert_delivery_log(&json!({
        "job_id": p2_job,
        "company_name": "Profile2独有公司",
        "job_title": "后端工程师",
        "track_key": "A",
        "profile_id": "Profile 2",
        "platform": "boss",
        "action": "FIRST_GREETING",
        "status": "DELIVERED",
        "hr_key": "hr-p2-only",
        "detail": "p2 delivery"
    })).unwrap();
    // Same dedup_key under Profile 2 must not be blocked by Profile 1's row.
    assert!(add_event(&state.db, "Profile 2", "NEW_REPLY", "p2 event", "shared-dedup", Some(p2_job), "boss").is_some());
    let p2_state = dispatch(state.clone(), "GET", "/api/state", "").await;
    assert_eq!(p2_state.body["active_profile_id"], "Profile 2");
    assert!(p2_state.body["legacy_unknown_count"].is_u64());
    assert!(p2_state.body["patrol_outcomes"].is_array());
    assert_eq!(p2_state.body["jobs"].as_array().unwrap().len(), 1);
    assert_eq!(p2_state.body["jobs"][0]["id"], json!(p2_job));
    assert_eq!(p2_state.body["logs"].as_array().unwrap().len(), 1);
    assert_eq!(p2_state.body["logs"][0]["profile_id"], "Profile 2");
    assert_eq!(p2_state.body["unnotified_events"].as_array().unwrap().len(), 1);
    assert_eq!(p2_state.body["patrol_runs"].as_array().unwrap().len(), 0);
    assert_eq!(p2_state.body["resumes"].as_array().unwrap().iter().all(|r| r["summary"] != "Profile 1 专属简历"), true);
    // Greeting dedup is profile-scoped: Profile 2 does not see Profile 1 HR history.
    assert!(state.db.find_greeting_conflict(p2_job + 1000, "共享公司", "hr-p1-only", false).is_none());
    assert!(state.db.find_greeting_conflict(p2_job, "共享公司", "hr-p2-only", false).is_some());

    // Switch back to Profile 1: all Profile 1 data/state intact.
    let back = dispatch(
        state.clone(),
        "POST",
        "/api/profile/switch",
        &json!({"profileId": "Profile 1"}).to_string(),
    )
    .await;
    assert_eq!(back.status, 200);
    let p1_state = dispatch(state.clone(), "GET", "/api/state", "").await;
    assert_eq!(p1_state.body["active_profile_id"], "Profile 1");
    assert_eq!(p1_state.body["jobs"].as_array().unwrap().len(), 1);
    assert_eq!(p1_state.body["jobs"][0]["id"], json!(p1_job));
    assert_eq!(p1_state.body["settings"]["watchlist_keywords"], json!("[\"Rust\"]"));
    assert_eq!(p1_state.body["settings"]["email_smtp_to"], json!("p1@example.invalid"));
    assert_eq!(p1_state.body["settings"]["home_address"], json!("Profile1Address"));
    assert_eq!(p1_state.body["blacklist"].as_array().unwrap().len(), 1);
    assert_eq!(p1_state.body["patrol_runs"].as_array().unwrap().len(), 1);
    assert_eq!(p1_state.body["unnotified_events"].as_array().unwrap().len(), 1);
    let p1_boss_now = state
        .db
        .get_platform_sync_states_for_profile("Profile 1")
        .into_iter()
        .find(|p| p["platform"] == "boss")
        .unwrap();
    assert_eq!(p1_boss_now["breaker_active"], true);
    assert_eq!(p1_boss_now["last_cursor"]["cursor"], "p1-cursor");
    let p1_track_now = state.db.get_tracks();
    assert_eq!(p1_track_now[0]["profile_id"], "Profile 1");
    assert_eq!(p1_track_now[0]["breaker_active"], true);
    assert!(state.db.find_greeting_conflict(p1_job, "共享公司", "hr-p1-only", false).is_some());
    assert!(state.db.find_greeting_conflict(p2_job + 1000, "Profile2独有公司", "hr-p2-only", false).is_none());
    // Platform breaker switch is still rejected while patrol flag is set.
    state.patrol_running.store(true, Ordering::SeqCst);
    let blocked = dispatch(
        state.clone(),
        "POST",
        "/api/profile/switch",
        &json!({"profileId": "Profile 2"}).to_string(),
    )
    .await;
    assert_eq!(blocked.status, 409);
    state.patrol_running.store(false, Ordering::SeqCst);
}

fn create_legacy_db(dir: &Path) {
    fs::create_dir_all(dir).unwrap();
    let conn = rusqlite::Connection::open(dir.join("router.db")).unwrap();
    conn.execute_batch(
        r#"
        CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE account_tracks (
            track_key TEXT PRIMARY KEY,
            track_label TEXT NOT NULL,
            profile_id TEXT NOT NULL,
            profile_name TEXT NOT NULL,
            resume_strategy TEXT NOT NULL,
            daily_limit INTEGER NOT NULL DEFAULT 150,
            breaker_date TEXT DEFAULT '',
            breaker_reason TEXT DEFAULT '',
            updated_at TEXT NOT NULL
        );
        CREATE TABLE resumes (
            track_key TEXT PRIMARY KEY,
            source TEXT NOT NULL DEFAULT 'manual',
            candidate_name TEXT NOT NULL DEFAULT '',
            years_label TEXT NOT NULL DEFAULT '',
            summary TEXT NOT NULL DEFAULT '',
            skills_json TEXT NOT NULL DEFAULT '[]',
            experiences_json TEXT NOT NULL DEFAULT '[]',
            projects_json TEXT NOT NULL DEFAULT '[]',
            education_json TEXT NOT NULL DEFAULT '[]',
            raw_text TEXT NOT NULL DEFAULT '',
            synced_at TEXT,
            updated_at TEXT NOT NULL
        );
        CREATE TABLE blacklist_companies (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            company_name TEXT NOT NULL,
            normalized_root TEXT NOT NULL UNIQUE,
            reason TEXT NOT NULL DEFAULT '手动拉黑',
            created_at TEXT NOT NULL
        );
        CREATE TABLE jobs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            external_id TEXT UNIQUE,
            job_title TEXT NOT NULL,
            company_name TEXT NOT NULL,
            normalized_company TEXT NOT NULL DEFAULT '',
            scale TEXT NOT NULL DEFAULT '',
            financing TEXT NOT NULL DEFAULT '',
            industry TEXT NOT NULL DEFAULT '',
            city TEXT NOT NULL DEFAULT '',
            recruiter_title TEXT NOT NULL DEFAULT '',
            recruiter_name TEXT NOT NULL DEFAULT '',
            recruiter_active TEXT NOT NULL DEFAULT '',
            salary_range TEXT NOT NULL DEFAULT '',
            experience_req TEXT NOT NULL DEFAULT '',
            education_req TEXT NOT NULL DEFAULT '',
            jd_text TEXT NOT NULL DEFAULT '',
            company_intro TEXT NOT NULL DEFAULT '',
            job_url TEXT NOT NULL DEFAULT '',
            source_profile_id TEXT NOT NULL DEFAULT '',
            parsed_json TEXT NOT NULL DEFAULT '{}',
            risk_score INTEGER NOT NULL DEFAULT 10,
            zone TEXT NOT NULL DEFAULT 'GREEN',
            recommended_track TEXT NOT NULL DEFAULT '常规直投',
            manual_track TEXT,
            assigned_profile_id TEXT,
            evidence_json TEXT NOT NULL DEFAULT '[]',
            intel_summary TEXT NOT NULL DEFAULT '',
            match_score INTEGER NOT NULL DEFAULT 0,
            match_json TEXT NOT NULL DEFAULT '{}',
            intel_json TEXT NOT NULL DEFAULT '{}',
            tailored_resume_json TEXT NOT NULL DEFAULT '{}',
            matched_query TEXT NOT NULL DEFAULT '',
            apply_advice TEXT NOT NULL DEFAULT 'REVISE_FIRST',
            filter_status TEXT NOT NULL DEFAULT 'PASS',
            filter_reason TEXT NOT NULL DEFAULT '',
            work_address TEXT NOT NULL DEFAULT '',
            area_district TEXT NOT NULL DEFAULT '',
            longitude REAL,
            latitude REAL,
            customer_brand TEXT NOT NULL DEFAULT '',
            commute_json TEXT NOT NULL DEFAULT '{}',
            custom_greeting TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'NEW',
            notes TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE TABLE delivery_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
            company_name TEXT NOT NULL,
            normalized_company TEXT NOT NULL DEFAULT '',
            track_key TEXT NOT NULL,
            profile_id TEXT NOT NULL,
            action TEXT NOT NULL,
            greeting_text TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL,
            detail TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL
        );
        CREATE TABLE patrol_runs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            run_date TEXT NOT NULL,
            mode TEXT NOT NULL DEFAULT 'PATROL',
            profiles_json TEXT NOT NULL DEFAULT '[]',
            keywords_json TEXT NOT NULL DEFAULT '[]',
            planned_quota INTEGER NOT NULL DEFAULT 0,
            scanned_count INTEGER NOT NULL DEFAULT 0,
            new_count INTEGER NOT NULL DEFAULT 0,
            kept_count INTEGER NOT NULL DEFAULT 0,
            filtered_count INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'OK',
            summary TEXT NOT NULL DEFAULT '',
            details_json TEXT NOT NULL DEFAULT '[]',
            started_at TEXT NOT NULL,
            finished_at TEXT NOT NULL
        );
        CREATE TABLE platform_sync_state (
            platform TEXT PRIMARY KEY,
            label TEXT NOT NULL,
            profile_id TEXT NOT NULL DEFAULT 'Profile 1',
            enabled INTEGER NOT NULL DEFAULT 1,
            status TEXT NOT NULL DEFAULT 'IDLE',
            breaker_date TEXT NOT NULL DEFAULT '',
            breaker_reason TEXT NOT NULL DEFAULT '',
            last_sync_at TEXT NOT NULL DEFAULT '',
            last_ok_at TEXT NOT NULL DEFAULT '',
            last_cursor_json TEXT NOT NULL DEFAULT '{}',
            last_summary_json TEXT NOT NULL DEFAULT '{}',
            updated_at TEXT NOT NULL
        );
        CREATE TABLE sync_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            platform TEXT NOT NULL,
            job_id INTEGER REFERENCES jobs(id) ON DELETE SET NULL,
            event_type TEXT NOT NULL,
            dedup_key TEXT NOT NULL UNIQUE,
            company_name TEXT NOT NULL DEFAULT '',
            job_title TEXT NOT NULL DEFAULT '',
            summary TEXT NOT NULL DEFAULT '',
            payload_json TEXT NOT NULL DEFAULT '{}',
            notified INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL
        );
        "#,
    )
    .unwrap();
    let now = "2026-12-27T01:00:00.000Z";
    let today = today_date_str();
    for (k, v) in [
        ("active_profile_id", "Profile 1"),
        ("job_profile_preset", "backend"),
        ("watchlist_keywords", r#"["Rust"]"#),
        ("email_smtp_to", "p1@legacy.invalid"),
        ("expected_cities", r#"["深圳"]"#),
        ("home_address", "LegacyHome"),
    ] {
        conn.execute(
            "INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3)",
            params![k, v, now],
        )
        .unwrap();
    }
    conn.execute(
        "INSERT INTO account_tracks (track_key, track_label, profile_id, profile_name, resume_strategy, daily_limit, updated_at)
         VALUES ('A', '主账号投递', 'Profile 1', '默认账号', 'auto', 150, ?1)",
        params![now],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO resumes (track_key, summary, updated_at) VALUES ('A', 'Legacy P1 resume', ?1)",
        params![now],
    )
    .unwrap();
    let jobs = [
        ("legacy-ok", "LegacyOnlyCo", "legacyonlyco", Some("Profile 1"), Some("Profile 1")),
        ("legacy-one", "LegacyOneCo", "legacyoneco", Some("Profile 1"), None),
        ("legacy-conflict-dedup", "ConflictDedupCo", "conflictdedupco", Some("Profile 1"), Some("Profile 2")),
        ("legacy-conflict-ambig", "ConflictAmbigCo", "conflictambigco", Some("Profile 1"), Some("Profile 2")),
        ("legacy-empty-ambig", "EmptyAmbigCo", "emptyambigco", None, None),
        ("legacy-empty-dedup", "EmptyDedupCo", "emptydedupco", None, None),
    ];
    for (ext, company, norm, source, assigned) in jobs {
        conn.execute(
            "INSERT INTO jobs (external_id, job_title, company_name, normalized_company, source_profile_id, assigned_profile_id, created_at, updated_at)
             VALUES (?1, '后端工程师', ?2, ?3, ?4, ?5, ?6, ?6)",
            params![ext, company, norm, source.unwrap_or(""), assigned, now],
        )
        .unwrap();
    }
    // delivery_logs ownership hints for ambiguous conflict / empty rows.
    for (job_id, profile) in [
        (3i64, "Profile 2"),
        (4, "Profile 1"),
        (4, "Profile 2"),
        (6, "Profile 2"),
    ] {
        conn.execute(
            "INSERT INTO delivery_logs (job_id, company_name, normalized_company, track_key, profile_id, action, status, created_at)
             VALUES (?1, 'LegacyCo', '', 'A', ?2, 'FIRST_GREETING', 'SENT', ?3)",
            params![job_id, profile, now],
        )
        .unwrap();
    }
    conn.execute(
        "INSERT INTO platform_sync_state (platform, label, profile_id, enabled, status, breaker_date, breaker_reason, last_cursor_json, updated_at)
         VALUES ('boss', 'Boss直聘', '', 1, 'VERIFICATION_REQUIRED', ?1, 'legacy breaker', '{\"cursor\":\"legacy-cursor\"}', ?2)",
        params![today, now],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO patrol_runs (run_date, mode, profiles_json, keywords_json, summary, started_at, finished_at)
         VALUES (?1, 'PATROL', '[\"Profile 1\"]', '[\"Rust\"]', 'legacy patrol', ?2, ?2)",
        params![today, now],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO sync_events (platform, job_id, event_type, dedup_key, summary, created_at)
         VALUES ('boss', 1, 'NEW_REPLY', 'legacy-evt', 'legacy event', ?1)",
        params![now],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO blacklist_companies (company_name, normalized_root, reason, created_at)
         VALUES ('LegacyOnlyCo', 'legacyonlyco', 'legacy blacklist', ?1)",
        params![now],
    )
    .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn legacy_migration_resolves_ownership_and_parks_unknown() {
    let tmp = TempDir::new("legacy");
    create_legacy_db(tmp.path());
    {
        let state = open_state(tmp.path());
        let db = &state.db;
        let profile_of = |id: i64| {
            db.get_job_by_id(id)
                .unwrap()
                .get("account_profile_id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string()
        };
        assert_eq!(profile_of(1), "Profile 1");
        assert_eq!(profile_of(2), "Profile 1");
        assert_eq!(profile_of(3), "Profile 2");
        assert_eq!(profile_of(4), LEGACY_UNKNOWN_PROFILE);
        assert_eq!(profile_of(5), LEGACY_UNKNOWN_PROFILE);
        assert_eq!(profile_of(6), "Profile 2");
        assert_eq!(db.count_legacy_unknown_jobs(), 2);
        let p1_jobs = db.get_jobs_for_state();
        let mut ids: Vec<i64> = p1_jobs.iter().filter_map(|j| j["id"].as_i64()).collect();
        ids.sort();
        assert_eq!(ids, vec![1, 2]);
        assert!(!db.list_known_external_ids().contains(&"legacy-empty-ambig".to_string()));
        assert!(!db.list_known_external_ids().contains(&"legacy-conflict-ambig".to_string()));

        assert_eq!(db.get_setting("job_profile_preset").as_deref(), Some("backend"));
        assert_eq!(db.get_setting("watchlist_keywords").as_deref(), Some(r#"["Rust"]"#));
        assert_eq!(db.get_setting("email_smtp_to").as_deref(), Some("p1@legacy.invalid"));
        assert_eq!(db.get_setting("home_address").as_deref(), Some("LegacyHome"));

        let boss = db
            .get_platform_sync_states_for_profile("Profile 1")
            .into_iter()
            .find(|p| p["platform"] == "boss")
            .unwrap();
        assert_eq!(boss["status"], "VERIFICATION_REQUIRED");
        assert_eq!(boss["breaker_active"], true);
        assert_eq!(boss["last_cursor"]["cursor"], "legacy-cursor");
        let resumes = db.get_all_resumes();
        assert!(resumes.iter().any(|r| r["summary"] == "Legacy P1 resume"));
        let runs = db.list_patrol_runs(10);
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0]["summary"], "legacy patrol");
        assert_eq!(db.list_sync_events(10).len(), 1);
        assert_eq!(db.list_blacklist().len(), 1);
        assert_eq!(db.list_blacklist()[0]["company_name"], "LegacyOnlyCo");
        let logs = db.list_delivery_logs(50);
        assert_eq!(logs.len(), 1);
        assert_eq!(logs[0]["profile_id"], "Profile 1");
        assert_eq!(logs[0]["job_id"], json!(4));

        // Switch to Profile 2: legacy unknown and Profile 1 data must not leak.
        db.switch_profile("Profile 2").unwrap();
        let p2_jobs = db.get_jobs_for_state();
        let mut ids2: Vec<i64> = p2_jobs.iter().filter_map(|j| j["id"].as_i64()).collect();
        ids2.sort();
        assert_eq!(ids2, vec![3, 6]);
        assert_eq!(db.get_setting("job_profile_preset").as_deref(), Some("general"));
        assert_eq!(db.get_setting("watchlist_keywords").as_deref(), Some("[]"));
        assert_eq!(db.get_setting("email_smtp_to").as_deref(), Some(""));
        assert_eq!(db.get_setting("home_address").as_deref(), Some(""));
        assert_eq!(db.count_legacy_unknown_jobs(), 2);
        let p2_resumes = db.get_all_resumes();
        assert!(p2_resumes.iter().all(|r| r["summary"] != "Legacy P1 resume"));
        assert_eq!(db.list_patrol_runs(10).len(), 0);
        assert_eq!(db.list_sync_events(10).len(), 0);
        assert_eq!(db.list_blacklist().len(), 0);
        let p2_boss = db
            .get_platform_sync_states_for_profile("Profile 2")
            .into_iter()
            .find(|p| p["platform"] == "boss")
            .unwrap();
        assert_eq!(p2_boss["status"], "IDLE");
        assert_eq!(p2_boss["breaker_active"], false);
        assert_eq!(p2_boss["last_cursor"], json!({}));
        // Conflict/empty legacy unknown jobs never participate in matching.
        assert!(db.match_platform_chat("boss", "legacy-conflict-ambig", "", "").is_none());
        assert!(db.match_platform_chat("boss", "legacy-empty-ambig", "", "").is_none());
    }
    // Re-open: idempotent migration preserves rows and ownership.
    {
        let state = open_state(tmp.path());
        assert_eq!(state.db.count_legacy_unknown_jobs(), 2);
        assert_eq!(state.db.get_jobs_for_state().len(), 2);
        let total_jobs: i64 = rusqlite::Connection::open(tmp.path().join("router.db"))
            .unwrap()
            .query_row("SELECT COUNT(*) FROM jobs", [], |r| r.get(0))
            .unwrap();
        assert_eq!(total_jobs, 6);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn platform_probe_statuses_cooldown_recovery_and_coalescing() {
    reset_for_tests();
    let tmp = TempDir::new("probe");
    let state = open_state(tmp.path());
    let today = today_date_str();
    for platform in ["boss", "zhaopin", "job51", "nowcoder", "liepin"] {
        state.db.update_platform_sync_state(platform, &json!({
            "status": "VERIFICATION_REQUIRED",
            "breaker_date": today,
            "breaker_reason": format!("{platform} breaker")
        })).unwrap();
    }
    state.db.set_track_breaker("Profile 1", "boss track breaker");
    state.db.update_platform_sync_state("email163", &json!({"status": "IDLE"})).unwrap();

    let calls = Arc::new(AtomicUsize::new(0));
    let calls_ref = calls.clone();
    set_cooldown_secs(Some(90));
    set_mock_executor(Some(Arc::new(move |_profile: &str, platforms: &[String]| {
        calls_ref.fetch_add(1, Ordering::SeqCst);
        let results: Vec<Value> = platforms
            .iter()
            .map(|p| {
                let (status, reason, url) = match p.as_str() {
                    "boss" => ("LOGGED_IN", "登录有效", "https://www.zhipin.com"),
                    "zhaopin" => ("NOT_LOGGED_IN", "未登录智联", "https://www.zhaopin.com"),
                    "job51" => ("VERIFICATION_REQUIRED", "需要安全验证", "https://www.51job.com"),
                    "nowcoder" => ("UNKNOWN", "探测超时", "https://www.nowcoder.com"),
                    "liepin" => ("BREAKER_ACTIVE", "猎聘熔断中", "https://www.liepin.com"),
                    _ => ("LOGGED_IN", "邮箱登录有效", "https://mail.163.com"),
                };
                json!({
                    "platform": p,
                    "status": status,
                    "reason": reason,
                    "url": url,
                    "elapsedMs": if p == "boss" { 320 } else { 1170 },
                    "checkedAt": "2026-12-27T00:00:00.000Z"
                })
            })
            .collect();
        json!({ "ok": true, "results": results, "parallel": true, "elapsedMs": 1234 })
    })));

    let first = dispatch(state.clone(), "POST", "/api/platforms/probe", "{}").await;
    assert_eq!(first.status, 200, "{:?}", first.body);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(first.body["profileId"], "Profile 1");
    assert_eq!(first.body["parallel"], true);
    assert_eq!(first.body["elapsedMs"], 1234);
    let results = first.body["results"].as_array().unwrap();
    assert_eq!(results.len(), 6);
    for obj in std::iter::once(&first.body).chain(results) {
        assert!(obj["elapsedMs"].is_u64());
        assert!(obj["cooldownRemainingSec"].is_u64());
        assert_eq!(obj["cached"], false);
        assert_eq!(obj["coalesced"], false);
        assert!(obj["breakerCleared"].is_boolean());
    }
    let by_platform = |p: &str| results.iter().find(|r| r["platform"] == p).unwrap().clone();
    assert_eq!(by_platform("boss")["status"], "LOGGED_IN");
    assert_eq!(by_platform("boss")["elapsedMs"], 320);
    assert_eq!(by_platform("nowcoder")["elapsedMs"], 1170);
    assert_eq!(by_platform("zhaopin")["status"], "NOT_LOGGED_IN");
    assert_eq!(by_platform("job51")["status"], "VERIFICATION_REQUIRED");
    assert_eq!(by_platform("nowcoder")["status"], "UNKNOWN");
    assert_eq!(by_platform("liepin")["status"], "BREAKER_ACTIVE");
    assert_eq!(by_platform("email163")["status"], "LOGGED_IN");
    assert_eq!(by_platform("boss")["breakerCleared"], true);
    assert_eq!(by_platform("email163")["breakerCleared"], false);
    assert_eq!(by_platform("zhaopin")["breakerCleared"], false);
    assert_eq!(by_platform("job51")["reason"], "需要安全验证");
    assert_eq!(by_platform("nowcoder")["reason"], "探测超时");

    let states = state.db.get_platform_sync_states_for_profile("Profile 1");
    let boss = states.iter().find(|s| s["platform"] == "boss").unwrap();
    assert_eq!(boss["status"], "OK");
    assert_eq!(boss["breaker_active"], false);
    assert_eq!(boss["breaker_reason"], "");
    let tracks = state.db.get_tracks();
    assert_eq!(tracks[0]["breaker_active"], false);
    for p in ["zhaopin", "job51", "nowcoder", "liepin"] {
        let row = states.iter().find(|s| s["platform"] == p).unwrap();
        assert_eq!(row["breaker_active"], true, "{p} breaker must stay active");
    }

    // Cooldown: even force re-check within 90s returns cache and does not execute.
    let second = dispatch(
        state.clone(),
        "POST",
        "/api/platforms/probe",
        r#"{"force":true}"#,
    )
    .await;
    assert_eq!(second.status, 200);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(second.body["cached"], true);
    assert_eq!(second.body["parallel"], true);
    assert_eq!(second.body["elapsedMs"], 1234);
    assert_eq!(second.body["breakerCleared"], false);
    assert!(second.body["cooldownRemainingSec"].as_u64().unwrap() > 0);
    for r in second.body["results"].as_array().unwrap() {
        assert_eq!(r["cached"], true);
        assert_eq!(r["elapsedMs"], by_platform(r["platform"].as_str().unwrap())["elapsedMs"]);
        assert!(r["cooldownRemainingSec"].as_u64().unwrap() > 0);
    }

    // Onboarding status exposes probe fields per platform.
    let onboarding = dispatch(state.clone(), "GET", "/api/onboarding/status", "").await;
    assert_eq!(onboarding.status, 200);
    let platforms = onboarding.body["platforms"].as_array().unwrap();
    for row in platforms {
        assert!(row["login_status"].is_string());
        assert!(row["last_probe_at"].is_string());
        assert!(row["probe_reason"].is_string());
        assert!(row["probe_cooldown_remaining_sec"].is_u64());
    }
    let find_plat = |p: &str| platforms.iter().find(|r| r["platform"] == p).unwrap();
    assert_eq!(find_plat("boss")["login_status"], "LOGGED_IN");
    assert_eq!(find_plat("zhaopin")["login_status"], "NOT_LOGGED_IN");
    assert_eq!(find_plat("job51")["login_status"], "VERIFICATION_REQUIRED");
    assert_eq!(find_plat("nowcoder")["login_status"], "UNKNOWN");
    assert_eq!(find_plat("liepin")["login_status"], "BREAKER_ACTIVE");
    assert_eq!(find_plat("zhaopin")["probe_reason"], "未登录智联");
    assert_eq!(find_plat("boss")["last_probe_at"], "2026-12-27T00:00:00.000Z");
    assert!(find_plat("boss")["probe_cooldown_remaining_sec"].as_u64().unwrap() > 0);

    // Single-flight: two concurrent probes of same (profile, platform) coalesce.
    reset_for_tests();
    set_cooldown_secs(Some(90));
    let calls2 = Arc::new(AtomicUsize::new(0));
    let calls2_ref = calls2.clone();
    set_mock_executor(Some(Arc::new(move |_profile: &str, platforms: &[String]| {
        calls2_ref.fetch_add(1, Ordering::SeqCst);
        json!({
            "ok": true,
            "parallel": true, "elapsedMs": 789,
            "results": platforms.iter().map(|p| json!({
                "platform": p, "status": "LOGGED_IN", "reason": "ok", "url": "https://example.invalid", "elapsedMs": 456
            })).collect::<Vec<_>>()
        })
    })));
    std::env::set_var("OFFERROUTER_PROBE_MOCK_DELAY_MS", "150");
    let body = r#"{"platforms":["boss"]}"#;
    let (a, b) = tokio::join!(
        dispatch(state.clone(), "POST", "/api/platforms/probe", body),
        dispatch(state.clone(), "POST", "/api/platforms/probe", body)
    );
    std::env::remove_var("OFFERROUTER_PROBE_MOCK_DELAY_MS");
    assert_eq!(a.status, 200);
    assert_eq!(b.status, 200);
    assert_eq!(calls2.load(Ordering::SeqCst), 1);
    for response in [&a, &b] {
        assert_eq!(response.body["parallel"], true);
        assert_eq!(response.body["elapsedMs"], 789);
        assert_eq!(response.body["results"][0]["elapsedMs"], 456);
    }
    let a_res = &a.body["results"][0];
    let b_res = &b.body["results"][0];
    assert_eq!(a_res["status"], "LOGGED_IN");
    assert_eq!(b_res["status"], "LOGGED_IN");
    assert_eq!(a_res["coalesced"].as_bool().unwrap() || b_res["coalesced"].as_bool().unwrap(), true);
    reset_for_tests();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn patrol_outcomes_persist_and_legacy_batch_is_derived() {
    let tmp = TempDir::new("outcomes");
    let state = open_state(tmp.path());
    // Legacy derivation filters by creation time. Start the run before seeding any jobs.
    let started_at = boss_ai_router_lib::db::now_iso();
    let p_new = seed_job(&state.db, "Profile 1", "out-new", "虚构甲", "测试岗", "NEW", "PASS");
    let p_prep = seed_job(&state.db, "Profile 1", "out-prep", "虚构乙", "测试岗", "PREPARED", "PASS");
    let p_filtered = seed_job(&state.db, "Profile 1", "out-filtered", "虚构丙", "测试岗", "NEW", "FILTERED");
    let p_sent = seed_job(&state.db, "Profile 1", "out-sent", "虚构丁", "测试岗", "DELIVERED", "PASS");
    state.db.insert_delivery_log(&json!({
        "job_id": p_sent,
        "company_name": "虚构丁",
        "job_title": "测试岗",
        "track_key": "A",
        "profile_id": "Profile 1",
        "platform": "boss",
        "action": "FIRST_GREETING",
        "status": "SENT",
        "text_sent": true,
        "image_sent": false,
        "image_status": "NONE",
        "detail": "sent"
    })).unwrap();
    let run1 = state.db.insert_patrol_run(&json!({
        "run_date": today_date_str(),
        "profiles": ["Profile 1"],
        "mode": "PATROL",
        "keywords": ["测试"],
        "summary": "历史批次 #249 仅记录摘要",
        "started_at": started_at,
        "finished_at": boss_ai_router_lib::db::now_iso()
    })).unwrap();
    let state_body = dispatch(state.clone(), "GET", "/api/state", "").await;
    let outcomes = state_body.body["patrol_outcomes"].as_array().unwrap();
    assert_eq!(outcomes.len(), 4);
    let find = |job_id: i64| {
        outcomes
            .iter()
            .find(|o| o["job_id"].as_i64() == Some(job_id))
            .unwrap()
            .clone()
    };
    assert_eq!(find(p_new)["run_id"].as_i64(), Some(run1));
    assert_eq!(find(p_new)["outcome_code"], "NOT_SELECTED_CAP");
    assert_eq!(
        find(p_new)["reason_text"],
        "本轮自动打招呼已达发送上限或未排入发送队列，未发起打招呼"
    );
    assert_eq!(find(p_prep)["outcome_code"], "PREPARED_HANDOFF");
    assert_eq!(
        find(p_prep)["reason_text"],
        "已打开聊天页但未收到平台发送回执，为防重复未自动补发，请打开原页核实"
    );
    assert_eq!(find(p_filtered)["outcome_code"], "FILTERED_OUT");
    assert_eq!(find(p_sent)["outcome_code"], "SENT");

    // Explicit persisted outcomes for a newer run take precedence; never resend.
    let logs_before = state.db.list_delivery_logs(50).len();
    let run2 = state.db.insert_patrol_run(&json!({
        "run_date": today_date_str(),
        "profile_id": "Profile 1",
        "profiles": ["Profile 1"],
        "mode": "PATROL",
        "keywords": ["测试"],
        "summary": "new run",
        "started_at": boss_ai_router_lib::db::now_iso(),
        "finished_at": boss_ai_router_lib::db::now_iso()
    })).unwrap();
    let inserted = state.db.insert_patrol_outcomes(
        run2,
        "Profile 1",
        &[
            json!({
                "job_id": p_new,
                "outcome_code": "RECEIPT_UNKNOWN",
                "reason_text": "已尝试发送但未收到平台回执，为防重复未自动补发，请打开原页核实",
                "evidence": {"log_status": "UNKNOWN"}
            }),
            json!({
                "job_id": p_prep,
                "outcome_code": "DRAFT_FAILED",
                "reason_text": "生成招呼语失败（模拟失败），未发送"
            }),
        ],
    ).unwrap();
    assert_eq!(inserted, 2);
    let state_body2 = dispatch(state.clone(), "GET", "/api/state", "").await;
    let outcomes2 = state_body2.body["patrol_outcomes"].as_array().unwrap();
    assert_eq!(outcomes2.len(), 2);
    let by_id = |job_id: i64| {
        outcomes2
            .iter()
            .find(|o| o["job_id"].as_i64() == Some(job_id))
            .unwrap()
            .clone()
    };
    assert_eq!(by_id(p_new)["outcome_code"], "RECEIPT_UNKNOWN");
    assert_eq!(by_id(p_new)["evidence"]["log_status"], "UNKNOWN");
    assert_eq!(by_id(p_prep)["outcome_code"], "DRAFT_FAILED");
    assert_eq!(state.db.list_delivery_logs(50).len(), logs_before);

    // Profile 2 sees none of Profile 1's patrol outcomes.
    state.db.switch_profile("Profile 2").unwrap();
    let p2 = dispatch(state.clone(), "GET", "/api/state", "").await;
    assert_eq!(p2.body["patrol_outcomes"].as_array().unwrap().len(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn chat_merge_cursor_persistence_and_monitor_diagnostics() {
    let tmp = TempDir::new("chat");
    let state = open_state(tmp.path());
    let job_id = seed_job(&state.db, "Profile 1", "boss-thread-1", "虚构聊天公司", "测试工程师", "DELIVERED", "PASS");
    let old_msgs = json!([
        {"sender": "HR", "time": "09:00", "text": "旧消息一"},
        {"sender": "ME", "time": "10:00", "text": "旧消息二"}
    ]);
    let mut patch = Map::new();
    patch.insert("chat_messages".into(), old_msgs.clone());
    state.db.update_job_fields(job_id, &patch).unwrap();

    // Pure fingerprint merge: dedupe by sender + time + text and preserve old rows.
    let fp1 = chat_message_fingerprint(&json!({"sender": "HR", "time": "09:00", "text": "旧消息一"}));
    let fp2 = chat_message_fingerprint(&json!({"sender": "hr", "time": "09:00", "text": "旧消息一 "}));
    assert_eq!(fp1, fp2);
    let merged = merge_chat_messages(
        &old_msgs.as_array().unwrap().clone(),
        &[
            json!({"sender": "ME", "time": "10:00", "text": "旧消息二"}),
            json!({"sender": "HR", "time": "10:05", "text": "新消息"}),
        ],
    );
    assert_eq!(merged.len(), 3);
    assert_eq!(merged[0]["text"], "旧消息一");
    assert_eq!(merged[2]["text"], "新消息");

    // Reconcile a full-history snapshot: old history is merged, never replaced.
    let item = normalize_boss_chat_item(&json!({
        "external_id": "boss-thread-1",
        "company_name": "虚构聊天公司",
        "job_title": "测试工程师",
        "boss_stage": "CHATTING",
        "unread_count": 1,
        "hr_replied": true,
        "thread": {
            "contextComplete": true,
            "messages": [
                {"id": "m2", "sender": "ME", "time": "10:00", "text": "旧消息二"},
                {"id": "m3", "sender": "HR", "time": "10:05", "text": "新消息"}
            ]
        }
    }));
    reconcile_platform_items(&state.db, "boss", &[item], "Profile 1");
    let stored = state.db.get_job_by_id(job_id).unwrap();
    let chat = stored["chat_messages"].as_array().unwrap();
    assert_eq!(chat.len(), 3, "old messages must be preserved: {chat:?}");
    assert_eq!(chat[0]["text"], "旧消息一");
    assert_eq!(chat[1]["text"], "旧消息二");
    assert_eq!(chat[2]["text"], "新消息");

    // Cursor merge + profile-scoped persistence.
    let prev_cursor = json!({"cursor": "c1", "history_complete": false});
    let next_cursor = merge_cursor_state(
        &prev_cursor,
        &json!({"nextCursor": "c2", "page": 2, "historyComplete": true}),
    );
    assert_eq!(next_cursor["cursor"], "c2");
    assert_eq!(next_cursor["page"], 2);
    assert_eq!(next_cursor["history_complete"], true);
    assert_eq!(next_cursor["historyComplete"], true);
    assert_eq!(next_cursor["hasMore"], false);
    state.db.update_platform_sync_state("boss", &json!({"last_cursor": next_cursor.clone()})).unwrap();
    let p1_boss = state
        .db
        .get_platform_sync_states_for_profile("Profile 1")
        .into_iter()
        .find(|p| p["platform"] == "boss")
        .unwrap();
    assert_eq!(p1_boss["last_cursor"]["cursor"], "c2");
    assert_eq!(p1_boss["last_cursor"]["history_complete"], true);
    state.db.switch_profile("Profile 2").unwrap();
    let p2_boss = state
        .db
        .get_platform_sync_states_for_profile("Profile 2")
        .into_iter()
        .find(|p| p["platform"] == "boss")
        .unwrap();
    assert_eq!(p2_boss["last_cursor"], json!({}));
    state.db.switch_profile("Profile 1").unwrap();

    // Monitor diagnostics: paused reason + skipped breaker platform + hours.
    state.db.set_setting("monitor_paused", "true").unwrap();
    state.db.update_platform_sync_state("job51", &json!({
        "status": "AUTH_EXPIRED",
        "breaker_date": today_date_str(),
        "breaker_reason": "51job 登录失效"
    })).unwrap();
    let monitor = dispatch(state.clone(), "GET", "/api/monitor/status", "").await;
    assert_eq!(monitor.status, 200);
    assert_eq!(monitor.body["paused"], true);
    assert!(monitor.body["inactive_reason"].as_str().unwrap().contains("暂停"));
    let skipped = monitor.body["skipped_platforms"].as_array().unwrap();
    assert!(skipped.iter().any(|s| s["platform"] == "job51"
        && s["reason"].as_str().unwrap().contains("熔断")));

    state.db.set_setting("monitor_paused", "false").unwrap();
    state.db.set_setting("reply_sync_enabled", "true").unwrap();
    let now_local = chrono::Local::now();
    let start = now_local + chrono::Duration::hours(2);
    let hours = format!("{}-{}", start.format("%H:%M"), (start + chrono::Duration::minutes(1)).format("%H:%M"));
    state.db.set_setting("reply_sync_active_hours", &hours).unwrap();
    let monitor2 = dispatch(state.clone(), "GET", "/api/monitor/status", "").await;
    let reason = monitor2.body["inactive_reason"].as_str().unwrap();
    assert!(reason.contains("当前不在活跃时段"), "{reason}");
    assert!(reason.contains(&hours), "{reason}");

    // Single-chat deep sync route validation.
    let missing = dispatch(state.clone(), "POST", "/api/jobs/999999/sync-chat", "{}").await;
    assert_eq!(missing.status, 404);
    let (official_id, _) = state.db.upsert_job(&json!({
        "platform": "official",
        "company_name": "虚构官网公司",
        "job_title": "官网投递岗",
        "account_profile_id": "Profile 1"
    })).unwrap();
    let unsupported = dispatch(state.clone(), "POST", &format!("/api/jobs/{official_id}/sync-chat"), "{}").await;
    assert_eq!(unsupported.status, 400);
}

fn insert_delivery_fixture(db: &Database, job_id: i64, company: &str, profile: &str) {
    let conn = rusqlite::Connection::open(&db.db_path).unwrap();
    conn.execute(
        "INSERT INTO delivery_logs (job_id, company_name, normalized_company, track_key, profile_id, action, greeting_text, status, detail, job_title, text_sent, image_sent, image_status, platform, proof_json, created_at)
         VALUES (?1, ?2, '', 'A', ?3, 'FIRST_GREETING', '', 'SENT', '', '测试岗位', 1, 0, 'NONE', 'boss', '{}', '2026-12-24T03:00:00.000Z')",
        params![job_id, company, profile],
    )
    .unwrap();
}

fn init_email_engine(db: &Database) {
    let mut sender = |_s: &str, _b: &str| -> Result<(), String> { Ok(()) };
    tick_with_sender(db, at(2026, 12, 24, 8, 0), &[], &mut sender).unwrap();
}

#[test]
fn fictional_invitation_and_nightly_digest_render_without_smtp() {
    let tmp = TempDir::new("mail-parts");
    let db = Database::open_in_dir(tmp.path()).unwrap();
    let profile = "Profile 1 (林舟)";
    db.switch_profile(profile).unwrap();
    db.set_setting("email_notify_mode", "tiered").unwrap();
    init_email_engine(&db);
    db.upsert_job(&json!({"platform":"nowcoder","external_id":"nowcoder:message-center",
        "company_name":"牛客消息中心","job_title":"未关联岗位的站内消息","filter_status":"CHAT_ONLY"})).unwrap();
    for (company, status, summary) in [
        ("星河智造", "INTERVIEW", "明天下午三点方便参加视频面试吗？"),
        ("云帆科技", "REJECTED", "很遗憾，当前岗位暂不合适。"),
    ] {
        let id = seed_job(&db, profile, company, company, "测试开发工程师", status, "PASS");
        insert_delivery_fixture(&db, id, company, profile);
        add_event(&db, profile, "NEW_REPLY",
            &format!("【BOSS】{company} · 测试开发工程师 收到新回复：{summary}"),
            company, Some(id), "boss").unwrap();
    }
    let mut parts = Vec::new();
    for time in [at(2026, 12, 24, 10, 0), at(2026, 12, 24, 21, 31)] {
        tick_with_sender(&db, time, &[], &mut |subject, body| {
            parts.push(render_email_parts(profile, subject, body));
            Ok(())
        }).unwrap();
    }
    assert_eq!(parts.len(), 2);
    for ((subject, body, html), (token, company)) in parts.iter()
        .zip([(TOKEN_INVITE, "星河智造"), (TOKEN_DAILY, "云帆科技")]) {
        println!("{subject}\n{body}\n{html}");
        assert!(subject.contains(token) && subject.contains(profile));
        assert!(body.contains(company) && body.contains("陈女士"));
        if token == TOKEN_DAILY {
            assert!(body.contains("当前累计：岗位 2 个"));
        }
        assert!(html.contains("<h2 style=") && html.contains(subject));
        assert!(html.contains("<li ") && html.contains(company));
    }
}

#[test]
fn email_isolation_tiered_realtime_retry_and_html_render() {
    // 1) Tiered mode: rejection waits for nightly merged email with account label.
    {
        let tmp = TempDir::new("email-tiered");
        let db = Database::open_in_dir(tmp.path()).unwrap();
        init_email_engine(&db);
        db.set_setting("email_notify_mode", "tiered").unwrap();
        db.set_setting("email_smtp_to", "p1@example.invalid").unwrap();
        let job = seed_job(&db, "Profile 1", "mail-tiered", "虚构拒绝公司", "测试岗", "REPLIED", "PASS");
        insert_delivery_fixture(&db, job, "虚构拒绝公司", "Profile 1");
        add_event(&db, "Profile 1", "NEW_REPLY", "【BOSS】虚构拒绝公司 · 测试岗 收到新回复：很遗憾，暂不合适", "tiered-rej", Some(job), "boss");
        let mut sent: Vec<(String, String)> = Vec::new();
        {
            let mut sender = |s: &str, b: &str| {
                sent.push((s.to_string(), b.to_string()));
                Ok(())
            };
            tick_with_sender(&db, at(2026, 12, 24, 10, 0), &[], &mut sender).unwrap();
        }
        assert!(sent.is_empty(), "tiered rejection must wait for nightly summary");
        {
            let mut sender = |s: &str, b: &str| {
                sent.push((s.to_string(), b.to_string()));
                Ok(())
            };
            tick_with_sender(&db, at(2026, 12, 24, 21, 31), &[], &mut sender).unwrap();
        }
        assert_eq!(sent.len(), 1);
        assert!(sent[0].0.contains(TOKEN_DAILY));
        assert!(sent[0].0.contains("Profile 1"));
        assert!(sent[0].1.contains("虚构拒绝公司"));
        assert!(sent[0].1.contains("账号标识：Profile 1"));
    }

    // 2) Realtime mode: rejection is sent immediately (no stuck pending rows).
    {
        let tmp = TempDir::new("email-realtime");
        let db = Database::open_in_dir(tmp.path()).unwrap();
        init_email_engine(&db);
        db.set_setting("email_notify_mode", "realtime").unwrap();
        let job = seed_job(&db, "Profile 1", "mail-realtime", "虚构实时拒绝公司", "测试岗", "REPLIED", "PASS");
        add_event(&db, "Profile 1", "NEW_REPLY", "【BOSS】虚构实时拒绝公司 · 测试岗 收到新回复：很遗憾，暂不合适", "realtime-rej", Some(job), "boss");
        let mut sent: Vec<(String, String)> = Vec::new();
        {
            let mut sender = |s: &str, b: &str| {
                sent.push((s.to_string(), b.to_string()));
                Ok(())
            };
            tick_with_sender(&db, at(2026, 12, 24, 10, 0), &[], &mut sender).unwrap();
        }
        assert_eq!(sent.len(), 1, "realtime rejection must be dispatched");
        assert!(sent[0].0.contains(TOKEN_DAILY));
        assert!(sent[0].1.contains("虚构实时拒绝公司"));
        let status = read_state_status(&db);
        assert_eq!(status["pending_rejections"].as_i64(), Some(0));
    }

    // 3) Cross-account isolation + dedupe: events, pending queues, outbox and
    //    subjects never mix between Profile 1 and Profile 2.
    {
        let tmp = TempDir::new("email-cross");
        let db = Database::open_in_dir(tmp.path()).unwrap();
        init_email_engine(&db);
        db.set_setting("email_notify_mode", "tiered").unwrap();
        db.set_setting("email_smtp_to", "p1@example.invalid").unwrap();
        let p1_job = seed_job(&db, "Profile 1", "mail-p1", "虚构一号公司", "测试岗", "REPLIED", "PASS");
        let p1_evt = add_event(&db, "Profile 1", "NEW_REPLY", "【BOSS】虚构一号公司 · 测试岗 收到新回复：好的，稍后同步进度", "shared-mail-evt", Some(p1_job), "boss").unwrap();
        assert!(add_event(&db, "Profile 1", "NEW_REPLY", "【BOSS】虚构一号公司 · 测试岗 收到新回复：好的，稍后同步进度", "shared-mail-evt", Some(p1_job), "boss").is_none(), "same profile dedupe");
        let mut sent_p1: Vec<(String, String)> = Vec::new();
        {
            let mut sender = |s: &str, b: &str| {
                sent_p1.push((s.to_string(), b.to_string()));
                Ok(())
            };
            tick_with_sender(&db, at(2026, 12, 24, 10, 0), &[], &mut sender).unwrap();
        }
        assert!(sent_p1.is_empty(), "ordinary reply queued for 30-minute window");
        assert_eq!(read_state_status(&db)["pending_ordinary"].as_i64(), Some(1));

        db.switch_profile("Profile 2").unwrap();
        db.set_setting("email_smtp_to", "p2@example.invalid").unwrap();
        assert_eq!(read_state_status(&db)["pending_ordinary"].as_i64(), Some(0));
        // Initialize Profile 2's own baseline before its first event arrives.
        {
            let mut sender = |_s: &str, _b: &str| -> Result<(), String> { Ok(()) };
            tick_with_sender(&db, at(2026, 12, 24, 10, 1), &[], &mut sender).unwrap();
        }
        let p2_job = seed_job(&db, "Profile 2", "mail-p2", "虚构二号公司", "测试岗", "REPLIED", "PASS");
        assert!(add_event(&db, "Profile 2", "INTERVIEW_INVITE", "【BOSS】虚构二号公司 · 测试岗 收到面试/笔试进展（面试邀约）", "shared-mail-evt", Some(p2_job), "boss").is_some(), "cross-profile dedupe key must be independent");
        let mut sent_p2: Vec<(String, String)> = Vec::new();
        {
            let mut sender = |s: &str, b: &str| {
                sent_p2.push((s.to_string(), b.to_string()));
                Ok(())
            };
            tick_with_sender(&db, at(2026, 12, 24, 10, 5), &[], &mut sender).unwrap();
        }
        assert_eq!(sent_p2.len(), 1);
        assert!(sent_p2[0].0.contains(TOKEN_INVITE));
        assert!(sent_p2[0].0.contains("Profile 2"));
        assert!(!sent_p2[0].0.contains("Profile 1"));
        assert!(sent_p2[0].1.contains("虚构二号公司"));
        assert!(!sent_p2[0].1.contains("虚构一号公司"));
        // Same event id/dedup text under Profile 2 must be processed, not skipped.
        let p2_dedup = db.insert_sync_event_with_id(&json!({
            "platform": "boss", "profile_id": "Profile 2", "job_id": p2_job,
            "event_type": "NEW_REPLY", "dedup_key": "shared-mail-evt",
            "summary": "【BOSS】虚构二号公司 · 测试岗 收到新回复：好的，稍后同步进度",
            "payload": {}
        })).unwrap();
        assert!(p2_dedup.is_none(), "same profile duplicate dedupe key must be ignored");
        let _ = p1_evt;

        // Back to Profile 1: its pending ordinary reply is still isolated and due.
        db.switch_profile("Profile 1").unwrap();
        assert_eq!(read_state_status(&db)["pending_ordinary"].as_i64(), Some(1));
        let mut sent_p1_late: Vec<(String, String)> = Vec::new();
        {
            let mut sender = |s: &str, b: &str| {
                sent_p1_late.push((s.to_string(), b.to_string()));
                Ok(())
            };
            tick_with_sender(&db, at(2026, 12, 24, 10, 30), &[], &mut sender).unwrap();
        }
        assert_eq!(sent_p1_late.len(), 1);
        assert!(sent_p1_late[0].0.contains(TOKEN_REPLY));
        assert!(sent_p1_late[0].0.contains("Profile 1"));
        assert!(sent_p1_late[0].1.contains("虚构一号公司"));
        assert!(!sent_p1_late[0].1.contains("虚构二号公司"));
    }

    // 4) Failure retry with exponential backoff then DEAD_LETTER.
    {
        let tmp = TempDir::new("email-retry");
        let db = Database::open_in_dir(tmp.path()).unwrap();
        init_email_engine(&db);
        let job = seed_job(&db, "Profile 1", "mail-retry", "虚构重试公司", "测试岗", "REPLIED", "PASS");
        add_event(&db, "Profile 1", "INTERVIEW_INVITE", "【BOSS】虚构重试公司 · 测试岗 收到面试/笔试邀请", "retry-evt", Some(job), "boss");
        let attempts = AtomicUsize::new(0);
        let mut failing = |_s: &str, _b: &str| -> Result<(), String> {
            attempts.fetch_add(1, Ordering::SeqCst);
            Err("AUTH_FAILED".to_string())
        };
        tick_with_sender(&db, at(2026, 12, 24, 10, 0), &[], &mut failing).unwrap();
        assert_eq!(attempts.load(Ordering::SeqCst), 1);
        let st = read_state_status(&db);
        assert_eq!(st["recent"][0]["retry_count"].as_i64(), Some(1));
        assert_eq!(st["last_error"], "AUTH_FAILED");
        tick_with_sender(&db, at(2026, 12, 24, 10, 1), &[], &mut failing).unwrap();
        assert_eq!(attempts.load(Ordering::SeqCst), 1);
        tick_with_sender(&db, at(2026, 12, 24, 10, 2), &[], &mut failing).unwrap();
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
        tick_with_sender(&db, at(2026, 12, 24, 10, 12), &[], &mut failing).unwrap();
        assert_eq!(attempts.load(Ordering::SeqCst), 3);
        tick_with_sender(&db, at(2026, 12, 24, 10, 42), &[], &mut failing).unwrap();
        assert_eq!(attempts.load(Ordering::SeqCst), 4);
        assert_eq!(read_state_status(&db)["recent"][0]["status"], "DEAD_LETTER");
        let mut ok_sender = |_s: &str, _b: &str| -> Result<(), String> { Ok(()) };
        tick_with_sender(&db, at(2026, 12, 24, 11, 30), &[], &mut ok_sender).unwrap();
        assert_eq!(attempts.load(Ordering::SeqCst), 4);
        let _ = dispatch_outbox_at;
        let _ = tick_and_prepare;
    }

    // 5) Pure Rust email rendering: sanitized plain text + HTML alternative.
    let (subject, text, html) = render_email_parts(
        "Profile 1",
        "[OfferRouter][ORJobReply7Q92] 测试通知",
        "第一行 <script>alert(1)</script> 内容\n----\n1. 条目 <b>一</b>\n2. 条目二",
    );
    assert!(subject.starts_with("[OfferRouter][账号 Profile 1]"));
    assert!(subject.contains("ORJobReply7Q92"));
    assert!(text.starts_with("账号标识：Profile 1"));
    assert!(html.contains("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert!(!html.contains("<script>alert"));
    assert!(html.contains("<li"));
    assert!(html.contains("账号标识：Profile 1"));
    let (subject2, text2) = decorate_email("Profile 1", &subject, &text);
    assert_eq!(subject2, subject, "decorate must be idempotent");
    assert_eq!(text2, text);
    let html_only = render_email_html("Profile 1", &subject, &text);
    assert!(html_only.contains("Profile 1"));
}

#[test]
fn v2_migration_preserves_ids_children_and_rolls_back_late_failures() {
    for fault in ["", "read", "fk", "late"] {
        let tmp = TempDir::new("atomic-upgrade");
        create_legacy_db(tmp.path());
        let conn = rusqlite::Connection::open(tmp.path().join("router.db")).unwrap();
        conn.execute(
            "INSERT INTO platform_sync_state(platform,label,profile_id,last_cursor_json,updated_at)
            VALUES('email_163','mail','Profile 1',?1,'now')",
            [r#"{"cursor":"old-mail"}"#],
        )
        .unwrap();
        let ids = || {
            conn.prepare("SELECT id FROM jobs ORDER BY id")
                .unwrap()
                .query_map([], |r| r.get::<_, i64>(0))
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap()
        };
        let count = |t: &str| {
            conn.query_row(&format!("SELECT count(*) FROM {t}"), [], |r| r.get::<_, i64>(0))
                .unwrap()
        };
        let original = ids();
        let tables = [
            "account_tracks",
            "resumes",
            "jobs",
            "delivery_logs",
            "patrol_runs",
            "sync_events",
            "blacklist_companies",
        ];
        let counts = tables.map(count);
        let schema = || {
            conn.query_row(
                "SELECT group_concat(sql) FROM sqlite_master WHERE sql IS NOT NULL",
                [],
                |r| r.get::<_, String>(0),
            )
            .unwrap()
        };
        match fault {
            "read" => conn.execute_batch("UPDATE sync_events SET payload_json=X'FF'").unwrap(),
            "fk" => conn.execute_batch("PRAGMA foreign_keys=OFF; UPDATE sync_events SET job_id=999").unwrap(),
            "late" => conn.execute_batch("CREATE TRIGGER reject_backfill BEFORE UPDATE ON patrol_runs BEGIN SELECT RAISE(ABORT,'late migration failure'); END;").unwrap(),
            _ => (),
        }
        conn.execute("UPDATE sqlite_sequence SET seq=80 WHERE name='jobs'", [])
            .unwrap();
        let before = schema();
        let settings_before = count("settings");
        let migrated = Database::open_in_dir(tmp.path());
        assert_eq!(ids(), original);
        assert_eq!(
            conn.query_row("SELECT seq FROM sqlite_sequence WHERE name='jobs'", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            80
        );
        assert_eq!(tables.map(count), counts);
        if fault.is_empty() {
            let _db = migrated.unwrap();
            assert!(!conn
                .prepare("PRAGMA foreign_key_check")
                .unwrap()
                .exists([])
                .unwrap());
            assert_eq!(count("platform_sync_state"), 6);
            let mail = _db
                .get_platform_sync_states()
                .into_iter()
                .find(|p| p["platform"] == "email163")
                .unwrap();
            assert_eq!(mail["last_cursor"]["cursor"], "old-mail");
            assert!(count("profile_settings") > 0);
            assert_eq!(
                conn.query_row("SELECT job_id FROM sync_events", [], |r| r.get::<_, i64>(0))
                    .unwrap(),
                1
            );
        } else {
            assert!(migrated.is_err(), "fault {fault} committed");
            assert_eq!(schema(), before, "fault {fault} left partial schema");
            assert_eq!(count("settings"), settings_before);
        }
    }
}

#[tokio::test]
async fn assets_are_scoped_and_legacy_fallback_is_primary_only() {
    let tmp = TempDir::new("images");
    let state = open_state(tmp.path());
    let root = &state.db.resume_assets_dir;
    fs::write(root.join("resume-image.jpg"), b"legacy").unwrap();
    fs::write(
        root.join("meta.json"),
        json!({"source_name":"legacy.jpg","image_file":"resume-image.jpg"}).to_string(),
    )
    .unwrap();
    assert_eq!(state.db.get_resume_image_meta()["filename"], "legacy.jpg");
    state.db.switch_profile("Profile 2").unwrap();
    assert_eq!(state.db.get_resume_image_meta()["exists"], false);
    assert_ne!(state.db.get_resume_image_meta()["filename"], "legacy.jpg");
    state
        .db
        .set_setting(
            "resume_image_path",
            root.join("resume-image.jpg").to_str().unwrap(),
        )
        .unwrap();
    assert_eq!(
        dispatch(state.clone(), "GET", "/api/resume-image", "")
            .await
            .status,
        404
    );
    for (profile, dir, name, data) in [
        ("Profile 2", "Profile_2", "two.png", "dHdv"),
        ("Profile 1", "Profile_1", "one.png", "b25l"),
    ] {
        state.db.switch_profile(profile).unwrap();
        let result = dispatch(
            state.clone(),
            "POST",
            "/api/resume-assets/upload",
            &json!({"filename":name,"dataBase64":data}).to_string(),
        )
        .await;
        assert_eq!(result.status, 200);
        assert!(root.join(dir).join("meta.json").is_file());
        assert_eq!(state.db.get_resume_image_meta()["filename"], name);
    }
    assert_eq!(fs::read(root.join("Profile_1/resume-image.png")).unwrap(), b"one");
    assert_eq!(fs::read(root.join("Profile_2/resume-image.png")).unwrap(), b"two");
    assert_eq!(fs::read(root.join("resume-image.jpg")).unwrap(), b"legacy");
    state.db.switch_profile("Profile 2").unwrap();
    assert_eq!(
        dispatch(state.clone(), "GET", "/api/resume-image", "").await.body["dataUrl"],
        "data:image/png;base64,dHdv"
    );
    state.db.switch_profile("Profile_1").unwrap();
    assert_eq!(state.db.get_resume_image_meta()["exists"], false);
    state.db.switch_profile("Profile 1").unwrap();
    fs::remove_file(root.join("Profile_1/resume-image.png")).unwrap();
    assert_eq!(state.db.get_resume_image_meta()["exists"], false);
}

#[tokio::test]
async fn foreign_and_quarantined_jobs_are_denied_before_effects() {
    let tmp = TempDir::new("job-acl");
    create_legacy_db(tmp.path());
    let state = open_state(tmp.path());
    let db = &state.db;
    for id in [3, 4] {
        let before = db.get_job_by_id(id).unwrap();
        for (method, tail) in [
            ("GET", ""),
            ("PATCH", ""),
            ("DELETE", ""),
            ("POST", "commute"),
            ("POST", "override-filter"),
            ("POST", "intel"),
            ("POST", "ai-enrich"),
            ("POST", "evaluate"),
            ("POST", "open-chrome"),
            ("POST", "open"),
            ("POST", "pdf"),
            ("POST", "sync-chat"),
            ("POST", "chat/sync"),
            ("POST", "chat/suggest"),
            ("POST", "chat/send"),
            ("POST", "official-contact"),
            ("POST", "deliver"),
        ] {
            let path = format!("/api/jobs/{id}/{tail}");
            let res = dispatch(
                state.clone(),
                method,
                path.trim_end_matches('/'),
                r#"{"status":"REPLIED"}"#,
            )
            .await;
            assert!(
                matches!(res.status, 403 | 404),
                "{method} {path} returned {}",
                res.status
            );
        }
        for op in ["batch-favorite", "enrich-commute"] {
            let res = dispatch(
                state.clone(),
                "POST",
                &format!("/api/jobs/{op}"),
                &json!({"jobIds":[1,id],"is_favorite":true}).to_string(),
            )
            .await;
            assert!(matches!(res.status, 403 | 404));
        }
        assert!(db.batch_set_favorite(&[1, id], true).is_err());
        assert!(db.batch_override_filter(&[1, id], "FILTERED").is_err());
        assert!(!db.delete_job(id));
        assert_eq!(db.get_job_by_id(id).unwrap(), before);
        assert_ne!(db.get_job_by_id(1).unwrap()["is_favorite"], true);
    }
    assert_eq!(
        dispatch(
            state.clone(),
            "POST",
            "/api/jobs/1/chat/send",
            r#"{"profileId":"Profile 2"}"#
        )
        .await
        .status,
        403
    );
    assert_eq!(
        dispatch(
            state.clone(),
            "POST",
            "/api/jobs/import",
            r#"{"jobs":[{"account_profile_id":"Profile 2"}]}"#
        )
        .await
        .status,
        403
    );
}

#[tokio::test]
async fn binding_locks_and_breaker_recovery_are_account_local() {
    let tmp = TempDir::new("bindings");
    let state = open_state(tmp.path());
    let db = &state.db;
    for (route, key) in [
        ("profile/switch", "profileId"),
        ("settings", "active_profile_id"),
        ("profile/apply-preset", "profile_id"),
        ("tracks/A", "profile_id"),
    ] {
        for (profile, expected) in [
            ("", 400),
            ("  ", 400),
            (LEGACY_UNKNOWN_PROFILE, 400),
            ("Profile 2", 409),
        ] {
            state.patrol_running.store(expected == 409, Ordering::SeqCst);
            let res = dispatch(
                state.clone(),
                "POST",
                &format!("/api/{route}"),
                &json!({(key):profile}).to_string(),
            )
            .await;
            assert_eq!(res.status, expected, "{route} {profile}");
            assert_eq!(db.active_profile_id(), "Profile 1");
        }
    }
    state.patrol_running.store(false, Ordering::SeqCst);
    for profile in ["", LEGACY_UNKNOWN_PROFILE] {
        assert!(db.switch_profile(profile).is_err());
        assert!(db.set_setting("active_profile_id", profile).is_err());
        assert!(db
            .upsert_track(&json!({"track_key":"A","profile_id":profile}))
            .is_err());
    }
    assert_eq!(
        dispatch(
            state.clone(),
            "POST",
            "/api/settings",
            r#"{"primary_profile_id":"Profile 2"}"#
        )
        .await
        .status,
        400
    );
    db.set_track_breaker("Profile 1", "one");
    db.switch_profile("Profile 2").unwrap();
    db.set_track_breaker("Profile 2", "two");
    assert_eq!(
        dispatch(state.clone(), "POST", "/api/tracks/absent/clear-breaker", "")
            .await
            .status,
        404
    );
    assert_eq!(db.get_tracks()[0]["breaker_active"], true);
    assert_eq!(
        dispatch(state.clone(), "POST", "/api/tracks/A/clear-breaker", "")
            .await
            .status,
        200
    );
    assert_eq!(db.get_tracks()[0]["breaker_active"], false);
    db.switch_profile("Profile 1").unwrap();
    assert_eq!(db.get_tracks()[0]["breaker_active"], true);
}

#[tokio::test]
async fn sync_results_stay_with_request_owner_across_switch() {
    let tmp = TempDir::new("async-owner");
    let state = open_state(tmp.path());
    let db = &state.db;
    db.set_setting(
        "ego_browser_path",
        std::env::current_exe().unwrap().to_str().unwrap(),
    )
    .unwrap();
    db.update_platform_sync_state("job51", &json!({"last_cursor":{"cursor":{"offset":1}}}))
        .unwrap();
    let task = state.for_profile("Profile 1").unwrap();
    for route in [
        "resumes/A/sync",
        "deliveries/sync-boss",
        "deliveries/sync-platforms",
    ] {
        db.switch_profile("Profile 1").unwrap();
        let path = format!("/api/{route}");
        let (res, ()) = tokio::join!(biased;
            dispatch(state.clone(),"POST",&path,r#"{"platforms":["job51"]}"#),
            async { db.switch_profile("Profile 2").unwrap(); }
        );
        assert_eq!(res.status, 200, "{route} {}", res.body["error"]);
    }
    assert_eq!(task.db.get_resume("A").unwrap()["raw_text"], "fixture-one");
    assert_ne!(db.get_resume("A").unwrap()["raw_text"], "fixture-one");
    assert!(!task.db.get_setting("last_reply_sync_summary").unwrap().is_empty());
    assert_eq!(db.get_setting("last_reply_sync_summary").unwrap(), "");
    assert!(!task.db.get_jobs_for_state().is_empty());
    assert!(db.get_jobs_for_state().is_empty());
    for platform in ["boss", "job51"] {
        let status = |d: &Database| {
            d.get_platform_sync_states()
                .into_iter()
                .find(|s| s["platform"] == platform)
                .unwrap()["status"]
                .clone()
        };
        assert_eq!(status(&task.db), "OK");
        assert_eq!(status(db), "IDLE");
    }
    task.db
        .save_reply_summary("fixture-date", "scheduled-one")
        .unwrap();
    assert_eq!(
        task.db.get_setting("last_reply_sync_summary").unwrap(),
        "scheduled-one"
    );
    assert_eq!(db.get_setting("last_reply_sync_summary").unwrap(), "");
}

#[test]
fn daily_settings_survive_switch_and_reopen() {
    let tmp = TempDir::new("daily");
    let values = [
        ("daily_check_enabled", "false"),
        ("daily_check_time", "08:15"),
        ("last_daily_check_date", "2026-12-27"),
        ("last_daily_check_summary", "done-one"),
    ];
    create_legacy_db(tmp.path());
    let conn = rusqlite::Connection::open(tmp.path().join("router.db")).unwrap();
    for (k, v) in values {
        conn.execute(
            "INSERT OR REPLACE INTO settings VALUES (?1,?2,'now')",
            params![k, v],
        )
        .unwrap();
    }
    drop(conn);
    let db = Database::open_in_dir(tmp.path()).unwrap();
    db.switch_profile("Profile 2").unwrap();
    drop(db);
    let db = Database::open_in_dir(tmp.path()).unwrap();
    for (k, v) in values {
        assert_ne!(db.get_setting(k).as_deref(), Some(v));
        db.set_setting(k, "two").unwrap();
    }
    db.switch_profile("Profile 1").unwrap();
    for (k, v) in values {
        assert_eq!(db.get_setting(k).as_deref(), Some(v));
    }
}

// Use a child test process so even parallel runs never change other tests'
// LocalAppData, SMTP environment or gate script selection.
fn isolated_process(test: &str) -> bool {
    if std::env::var("V2_ISOLATION_CHILD").as_deref() == Ok(test) {
        return true;
    }
    let tmp = TempDir::new(test);
    let mut cmd = std::process::Command::new(std::env::current_exe().unwrap());
    cmd.args(["--exact", test, "--nocapture"])
        .env("V2_ISOLATION_CHILD", test)
        .env("LOCALAPPDATA", tmp.path())
        .env(
            "OFFERROUTER_GATE_SCRIPT",
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/offer-gate.mjs"),
        );
    for key in ["HOST", "TO", "FROM", "USER", "PASS"] {
        cmd.env_remove(format!("OFFERROUTER_SMTP_{key}"));
    }
    assert!(cmd.status().unwrap().success());
    false
}

#[tokio::test]
async fn rust_gate_checks_the_bound_profile_in_real_ledger() {
    if !isolated_process("rust_gate_checks_the_bound_profile_in_real_ledger") {
        return;
    }
    let dir = PathBuf::from(std::env::var_os("LOCALAPPDATA").unwrap()).join("OfferRouter/data/offer-gate");
    fs::create_dir_all(&dir).unwrap();
    fs::write(
        dir.join("ledger.json"),
        json!({
            "halted":false,"dedupe":{},"reservations":{"demo":{"profileId":"Profile 2","status":"pending"}}
        })
        .to_string(),
    )
    .unwrap();
    assert_eq!(
        boss_ai_router_lib::gate_status("Profile 1").await.unwrap()["ok"],
        true
    );
    assert_eq!(
        boss_ai_router_lib::gate_status("Profile 2").await.unwrap()["code"],
        "PENDING"
    );
    assert!(boss_ai_router_lib::gate_status(LEGACY_UNKNOWN_PROFILE)
        .await
        .is_err());
}

#[cfg(windows)]
#[test]
fn outbox_dispatch_uses_row_owner_and_separate_dpapi_files() {
    use boss_ai_router_lib::email_summary::{
        mail_config::*, notifier::dispatch_configured_outbox_at, save_secret_desktop,
    };
    if !isolated_process("outbox_dispatch_uses_row_owner_and_separate_dpapi_files") {
        return;
    }
    let tmp = TempDir::new("outbox-owner");
    let db = Database::open_in_dir(tmp.path()).unwrap();
    init_email_engine(&db);
    let queue = rusqlite::Connection::open(tmp.path().join("email_notify_state.db")).unwrap();
    let legacy = default_credential_path().unwrap();
    save_secret_to_path(&legacy, "fixture-legacy").unwrap();
    for n in [1, 2] {
        let profile = format!("Profile {n}");
        db.switch_profile(&profile).unwrap();
        db.set_settings_map(
            json!({
                "email_notify_enabled":true,
                "email_smtp_user":format!("sender{n}@example.invalid"),
                "email_smtp_to":format!("recipient{n}@example.invalid"),
            })
            .as_object()
            .unwrap(),
        )
        .unwrap();
        if n == 1 {
            assert!(resolve_runtime_config(&db).unwrap().secret == "fixture-legacy");
        } else {
            assert!(!public_config(&db).credential_saved);
            assert!(resolve_runtime_config(&db).is_err());
        }
        save_secret_desktop(&db, &format!("fixture-account-{n}")).unwrap();
        assert!(profile_credential_path(&profile).unwrap().is_file());
        assert!(load_secret_from_path(&legacy).unwrap() == "fixture-legacy");
        queue.execute("INSERT INTO outbox(batch_id,profile_id,category,subject_token,subject,body,created_at,updated_at)
            VALUES(?1,?2,'TEST','test',?1,'fixture','now','now')",params![n.to_string(),profile]).unwrap();
    }
    assert_ne!(
        profile_credential_path("Profile 1").unwrap(),
        profile_credential_path("Profile 2").unwrap()
    );
    drop(db);
    let db = Database::open_in_dir(tmp.path()).unwrap();
    assert_eq!(db.active_profile_id(), "Profile 2");
    for invalid in ["", LEGACY_UNKNOWN_PROFILE] {
        queue.execute("INSERT INTO outbox(batch_id,profile_id,category,subject_token,subject,body,created_at,updated_at)
            VALUES(?1,?1,'TEST','test','unowned','fixture','now','now')",[invalid]).unwrap();
    }
    let mut seen = Vec::new();
    let report = dispatch_configured_outbox_at(&db, at(2026, 12, 24, 11, 0), &mut |cfg, subject, _| {
        assert_eq!(cfg.user, format!("sender{subject}@example.invalid"));
        assert_eq!(cfg.to, format!("recipient{subject}@example.invalid"));
        assert!(cfg.secret == format!("fixture-account-{subject}"));
        seen.push(subject.to_string());
        db.switch_profile("Profile 1").unwrap();
        Ok(())
    })
    .unwrap();
    assert_eq!(seen, ["1", "2"]);
    assert_eq!(report.sent, 2);
    assert_eq!(report.failed, 0);
}

#[tokio::test]
async fn quickstart_rail_setting_persists_per_profile_across_reopen() {
    let tmp = TempDir::new("quickstart-pref");
    {
        let state = open_state(tmp.path());
        let initial = dispatch(state.clone(), "GET", "/api/state", "").await;
        assert_eq!(initial.body["settings"]["show_quickstart_rail"], "true");

        let hide = dispatch(
            state.clone(),
            "POST",
            "/api/settings",
            r#"{"show_quickstart_rail":"false"}"#,
        )
        .await;
        assert_eq!(hide.status, 200);
        assert_eq!(hide.body["state"]["settings"]["show_quickstart_rail"], "false");

        // Profile 2 keeps independent default "true"
        let sw = dispatch(
            state.clone(),
            "POST",
            "/api/profile/switch",
            r#"{"profileId":"Profile 2"}"#,
        )
        .await;
        assert_eq!(sw.status, 200);
        let p2_state = dispatch(state.clone(), "GET", "/api/state", "").await;
        assert_eq!(p2_state.body["settings"]["show_quickstart_rail"], "true");

        // Switch back to Profile 1 and verify still hidden
        let sw_back = dispatch(
            state.clone(),
            "POST",
            "/api/profile/switch",
            r#"{"profileId":"Profile 1"}"#,
        )
        .await;
        assert_eq!(sw_back.status, 200);
    }

    // Reopen DB (simulated app restart): Profile 1 remains hidden, can restore to true
    let reopened = open_state(tmp.path());
    let after_restart = dispatch(reopened.clone(), "GET", "/api/state", "").await;
    assert_eq!(after_restart.body["settings"]["show_quickstart_rail"], "false");

    let restore = dispatch(
        reopened.clone(),
        "POST",
        "/api/settings",
        r#"{"show_quickstart_rail":"true"}"#,
    )
    .await;
    assert_eq!(restore.status, 200);
    assert_eq!(restore.body["state"]["settings"]["show_quickstart_rail"], "true");
}
