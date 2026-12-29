#![allow(dead_code, unused_imports)]

use boss_ai_router_lib::api::{dispatch, AppState, NoopEventSink};
use boss_ai_router_lib::db::Database;
use boss_ai_router_lib::email_summary::mail_config::{
    credential_path_in, default_credential_path, is_active, load_secret_from_path, public_config,
    resolve_runtime_config, save_default_secret, save_secret_to_path, PublicMailConfig,
    SMTP_PORT,
};
use boss_ai_router_lib::email_summary::notifier::{
    cancel_pending_and_advance, dispatch_outbox, on_settings_changed, read_state_status,
    scheduler_tick_with_sender, send_test_email_with_sender, tick_and_prepare, tick_with_sender,
    TOKEN_DAILY, TOKEN_INVITE, TOKEN_REPLY,
};
use chrono::{DateTime, FixedOffset, TimeZone};
use rusqlite::params;
use serde_json::{json, Map, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex, MutexGuard};

static ENV_LOCK: Mutex<()> = Mutex::new(());

struct TempDir(PathBuf);

impl TempDir {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "offerrouter-mail249-{tag}-{}-{}",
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

struct IsolatedEnv {
    _guard: MutexGuard<'static, ()>,
    tmp: TempDir,
    local_app_data: PathBuf,
}

impl IsolatedEnv {
    fn new(tag: &str) -> Self {
        let guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = TempDir::new(tag);
        let local_app_data = tmp.path().join("LocalAppData");
        fs::create_dir_all(&local_app_data).unwrap();
        set_env("LOCALAPPDATA", local_app_data.to_str().unwrap());
        for key in [
            "OFFERROUTER_SMTP_USER",
            "OFFERROUTER_SMTP_TO",
            "OFFERROUTER_SMTP_FROM",
            "OFFERROUTER_SMTP_PASS",
            "OFFERROUTER_SMTP_HOST",
            "OFFERROUTER_PYTHON",
        ] {
            set_env(key, "");
        }
        Self {
            _guard: guard,
            tmp,
            local_app_data,
        }
    }
}

fn set_env(key: &str, value: &str) {
    // The integration test binary is run with --test-threads=1 and all env
    // mutations are serialized by ENV_LOCK. Only fake values are written.
    #[allow(unused_unsafe)]
    unsafe {
        std::env::set_var(key, value);
    }
}

fn at(y: i32, m: u32, d: u32, h: u32, min: u32) -> DateTime<FixedOffset> {
    FixedOffset::east_opt(8 * 3600)
        .unwrap()
        .with_ymd_and_hms(y, m, d, h, min, 0)
        .single()
        .unwrap()
}

fn init_engine(db: &Database) {
    let mut sender = |_s: &str, _b: &str| -> Result<(), String> { Ok(()) };
    tick_with_sender(db, at(2026, 12, 24, 8, 0), &[], &mut sender).unwrap();
}

fn seed_job(db: &Database, ext: &str, company: &str, title: &str, recruiter: &str) -> i64 {
    let (id, _) = db
        .upsert_job(&json!({
            "external_id": ext,
            "platform": "boss",
            "job_title": title,
            "company_name": company,
            "normalized_company": company,
            "city": "深圳",
            "salary_range": "10-12K",
            "job_url": format!("https://www.zhipin.com/job_detail/{ext}.html"),
            "source_profile_id": "Profile 1",
            "assigned_profile_id": "Profile 1",
            "filter_status": "PASS",
            "risk_score": 10,
            "zone": "GREEN",
            "match_score": 80,
            "apply_advice": "DIRECT_APPLY",
            "status": "REPLIED",
            "recruiter_name": recruiter
        }))
        .unwrap();
    let mut patch = Map::new();
    patch.insert("status".into(), json!("REPLIED"));
    patch.insert("recruiter_name".into(), json!(recruiter));
    patch.insert("platform".into(), json!("boss"));
    patch.insert(
        "chat_messages".into(),
        json!([
            {"id": format!("me-{ext}"), "peer": "p", "sender": "ME", "text": "您好"},
            {"id": format!("hr-{ext}"), "peer": "p", "sender": "HR", "text": "收到"}
        ]),
    );
    db.update_job_fields(id, &patch).unwrap();
    id
}

fn add_event(
    db: &Database,
    event_type: &str,
    summary: &str,
    dedup: &str,
    job_id: Option<i64>,
) -> i64 {
    let evt = json!({
        "platform": "boss",
        "job_id": job_id,
        "event_type": event_type,
        "dedup_key": dedup,
        "company_name": "",
        "job_title": "",
        "summary": summary,
        "payload": {"platform": "boss", "platform_label": "BOSS", "status": "REPLIED", "unread_count": 1}
    });
    db.insert_sync_event_with_id(&evt).unwrap().unwrap()
}

fn insert_delivery_log_fixture(
    db: &Database,
    job_id: i64,
    company: &str,
    action: &str,
    status: &str,
    platform: &str,
    text_sent: bool,
    created_at: &str,
) {
    let conn = rusqlite::Connection::open(&db.db_path).expect("open router db fixture conn");
    conn.execute(
        "INSERT INTO delivery_logs
         (job_id, company_name, normalized_company, track_key, profile_id, action, greeting_text, status, detail, job_title, text_sent, image_sent, image_status, platform, proof_json, created_at)
         VALUES (?1, ?2, '', 'A', 'Profile 1', ?3, '', ?4, '', '虚构岗位', ?5, 0, 'NONE', ?6, '{}', ?7)",
        params![
            job_id,
            company,
            action,
            status,
            if text_sent { 1 } else { 0 },
            platform,
            created_at
        ],
    )
    .unwrap();
}

fn set_mail_settings(
    db: &Database,
    user: &str,
    to: &str,
    enabled: &str,
    interval: &str,
    daily: &str,
) {
    let mut patch = Map::new();
    patch.insert("email_notify_enabled".into(), json!(enabled));
    patch.insert("email_smtp_user".into(), json!(user));
    patch.insert("email_smtp_to".into(), json!(to));
    patch.insert("email_ordinary_interval_min".into(), json!(interval));
    patch.insert("email_daily_time".into(), json!(daily));
    db.set_settings_map(&patch).unwrap();
}

#[cfg(windows)]
fn run_powershell(script: &str, envs: &[(&str, &str)]) -> bool {
    let mut cmd = Command::new("powershell.exe");
    cmd.args(["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script]);
    for (k, v) in envs {
        cmd.env(k, v);
    }
    match cmd.output() {
        Ok(out) => out.status.success(),
        Err(_) => false,
    }
}

#[cfg(windows)]
#[test]
fn dpapi_storage_is_compatible_with_private_mail_powershell_helper() {
    let env = IsolatedEnv::new("dpapi");
    let fake_secret_a = "fakeAuthCompatA9471";
    let fake_secret_b = "fakeAuthCompatB9471";

    let path = credential_path_in(&env.local_app_data);
    assert_eq!(
        path,
        env.local_app_data
            .join("OfferRouterMail")
            .join("smtp_pass.dpapi")
    );
    assert_eq!(default_credential_path().unwrap(), path);

    save_secret_to_path(&path, fake_secret_a).unwrap();
    let raw = fs::read(&path).unwrap();
    let raw_lossy = String::from_utf8_lossy(&raw);
    assert!(!raw_lossy.contains(fake_secret_a), "plaintext must not be stored");
    assert_eq!(load_secret_from_path(&path).unwrap(), fake_secret_a);

    // Replace existing credential atomically (settings page "保存/更换").
    save_secret_to_path(&path, fake_secret_b).unwrap();
    let raw_b = fs::read(&path).unwrap();
    assert!(!String::from_utf8_lossy(&raw_b).contains(fake_secret_b));
    assert_eq!(load_secret_from_path(&path).unwrap(), fake_secret_b);

    // 1) PowerShell helper (same entropy/CurrentUser DPAPI) can decrypt Rust output.
    let path_ps = path.to_str().unwrap();
    let decrypt_ps = r#"
Add-Type -AssemblyName System.Security | Out-Null
$entropy = [Text.Encoding]::UTF8.GetBytes('OfferRouterMail.dpapi.v1')
$bytes = [IO.File]::ReadAllBytes($env:MAIL_TEST_PATH)
$plain = [Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($bytes, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser))
if ($plain -ceq $env:MAIL_TEST_EXPECTED) { exit 0 } else { exit 7 }
"#;
    assert!(
        run_powershell(
            decrypt_ps,
            &[
                ("MAIL_TEST_PATH", path_ps),
                ("MAIL_TEST_EXPECTED", fake_secret_b),
            ]
        ),
        "PowerShell DPAPI must decrypt Rust-written credential"
    );

    // 2) Rust backend can decrypt credential written by PowerShell helper format.
    let ps_path = env.tmp.path().join("ps-produced.dpapi");
    let protect_ps = r#"
Add-Type -AssemblyName System.Security | Out-Null
$entropy = [Text.Encoding]::UTF8.GetBytes('OfferRouterMail.dpapi.v1')
$bytes = [Text.Encoding]::UTF8.GetBytes($env:MAIL_TEST_SECRET)
$protected = [Security.Cryptography.ProtectedData]::Protect($bytes, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)
[IO.File]::WriteAllBytes($env:MAIL_TEST_PATH, $protected)
"#;
    assert!(
        run_powershell(
            protect_ps,
            &[
                ("MAIL_TEST_PATH", ps_path.to_str().unwrap()),
                ("MAIL_TEST_SECRET", fake_secret_a),
            ]
        ),
        "PowerShell DPAPI protect must succeed"
    );
    let ps_raw = fs::read(&ps_path).unwrap();
    assert!(!String::from_utf8_lossy(&ps_raw).contains(fake_secret_a));
    assert_eq!(load_secret_from_path(&ps_path).unwrap(), fake_secret_a);

    // Corrupt/plain data must fail closed.
    let bad = env.tmp.path().join("bad.dpapi");
    fs::write(&bad, b"not-a-dpapi-blob").unwrap();
    assert!(load_secret_from_path(&bad).is_err());
}

#[cfg(windows)]
#[test]
fn config_defaults_from_env_are_enabled_only_after_configured_and_use_legacy_host() {
    let env = IsolatedEnv::new("config");
    let db = Database::open_in_dir(env.tmp.path()).unwrap();
    set_env("OFFERROUTER_SMTP_USER", "fake-sender@example.invalid");
    set_env("OFFERROUTER_SMTP_TO", "fake-recipient@example.invalid");
    set_env("OFFERROUTER_SMTP_FROM", "fake-sender@example.invalid");
    set_env("OFFERROUTER_SMTP_HOST", "smtp.qq.com");

    let before: PublicMailConfig = public_config(&db);
    assert_eq!(before.user, "fake-sender@example.invalid");
    assert_eq!(before.to, "fake-recipient@example.invalid");
    assert_eq!(before.host, "smtp.qq.com");
    assert_eq!(before.port, SMTP_PORT);
    assert!(before.ssl);
    assert_eq!(before.ordinary_interval_min, 30);
    assert_eq!(before.daily_time, "21:30");
    assert!(!before.configured);
    assert!(!before.enabled, "unconfigured must default off");
    assert!(!before.active);
    assert!(!is_active(&db));

    save_default_secret("fake-auth-code-ENV-1").unwrap();
    let after = public_config(&db);
    assert!(after.credential_saved);
    assert!(after.configured);
    assert!(after.enabled, "already configured defaults on");
    assert!(after.active);
    assert_eq!(after.host, "smtp.qq.com");
    let public_json = serde_json::to_string(&boss_ai_router_lib::email_summary::mail_config::format_public_status(&after)).unwrap();
    assert!(!public_json.contains("fake-auth-code-ENV-1"));

    let runtime = resolve_runtime_config(&db).unwrap();
    assert_eq!(runtime.host, "smtp.qq.com");
    assert_eq!(runtime.port, 465);
    assert_eq!(runtime.secret, "fake-auth-code-ENV-1");

    db.set_setting("email_notify_enabled", "false").unwrap();
    let disabled = public_config(&db);
    assert!(disabled.configured);
    assert!(!disabled.enabled);
    assert!(!disabled.active);
}

#[test]
fn settings_patch_validation_rejects_reserved_host_and_plaintext_secret() {
    let _env = IsolatedEnv::new("patch");
    let mut patch = Map::new();
    patch.insert("email_smtp_host".into(), json!("evil.example.invalid"));
    assert!(boss_ai_router_lib::email_summary::mail_config::normalize_settings_patch(&mut patch).is_err());

    let mut patch = Map::new();
    patch.insert("email_smtp_pass".into(), json!("fake-plain-secret"));
    assert!(boss_ai_router_lib::email_summary::mail_config::normalize_settings_patch(&mut patch).is_err());

    let mut patch = Map::new();
    patch.insert("email_smtp_user".into(), json!("not-an-email"));
    assert!(boss_ai_router_lib::email_summary::mail_config::normalize_settings_patch(&mut patch).is_err());

    let mut patch = Map::new();
    patch.insert("email_ordinary_interval_min".into(), json!("0"));
    assert!(boss_ai_router_lib::email_summary::mail_config::normalize_settings_patch(&mut patch).is_err());

    let mut patch = Map::new();
    patch.insert("email_daily_time".into(), json!("25:99"));
    assert!(boss_ai_router_lib::email_summary::mail_config::normalize_settings_patch(&mut patch).is_err());

    let mut patch = Map::new();
    patch.insert("email_notify_enabled".into(), json!("true"));
    patch.insert("email_smtp_user".into(), json!("fake-a@example.invalid"));
    patch.insert("email_smtp_to".into(), json!("fake-b@example.invalid, fake-c@example.invalid"));
    patch.insert("email_ordinary_interval_min".into(), json!(7));
    patch.insert("email_daily_time".into(), json!("22:15"));
    boss_ai_router_lib::email_summary::mail_config::normalize_settings_patch(&mut patch).unwrap();
    assert_eq!(patch["email_notify_enabled"], json!("true"));
    assert_eq!(patch["email_ordinary_interval_min"], json!("7"));
    assert_eq!(patch["email_daily_time"], json!("22:15"));
}

#[cfg(windows)]
#[test]
fn api_security_settings_and_secret_storage_integration() {
    let env = IsolatedEnv::new("api");
    let db = Arc::new(Database::open_in_dir(env.tmp.path()).unwrap());
    let state = Arc::new(AppState::new(db, Arc::new(NoopEventSink)));
    let fixture_auth = ["fakeAuth", "Api9471"].concat();
    let rt = tokio::runtime::Runtime::new().unwrap();

    rt.block_on(async {
        // Non-desktop / CLI-style calls must be rejected.
        let r = dispatch(
            state.clone(),
            "POST",
            "/api/settings/email/secret",
            &json!({"secret": &fixture_auth}).to_string(),
        )
        .await;
        assert_eq!(r.status, 403);
        assert!(!credential_path_in(&env.local_app_data).exists());

        let r = dispatch(state.clone(), "POST", "/api/settings/email/test", r#"{"confirm":true}"#).await;
        assert_eq!(r.status, 403);
        let r = dispatch(
            state.clone(),
            "POST",
            "/api/settings",
            &json!({"email_notify_enabled": "false"}).to_string(),
        )
        .await;
        assert_eq!(r.status, 403);

        state.mark_desktop_mode();

        // Reserved host / plaintext secret injection attempts are rejected.
        for bad in [
            json!({"email_smtp_host": "evil.example.invalid"}),
            json!({"email_smtp_pass": &fixture_auth}),
            json!({"email_ordinary_interval_min": "0"}),
            json!({"email_daily_time": "25:99"}),
            json!({"email_smtp_user": "not-an-email"}),
        ] {
            let r = dispatch(state.clone(), "POST", "/api/settings", &bad.to_string()).await;
            assert_eq!(r.status, 400, "bad patch should be rejected: {bad}");
        }
        let settings_map = state.db.get_settings();
        assert!(!settings_map.keys().any(|k| k.contains("smtp_pass") || k.contains("secret")));

        // Test email requires explicit confirmation and complete config (no network here).
        let r = dispatch(state.clone(), "POST", "/api/settings/email/test", r#"{"confirm":false}"#).await;
        assert_eq!(r.status, 400);
        let r = dispatch(state.clone(), "POST", "/api/settings/email/test", r#"{"confirm":true}"#).await;
        assert_eq!(r.status, 400);
        assert!(!serde_json::to_string(&r.body).unwrap().contains(&fixture_auth));
        let r = dispatch(
            state.clone(),
            "POST",
            "/api/settings/email/test",
            &json!({"confirm": true, "host": "evil.example.invalid"}).to_string(),
        )
        .await;
        assert_eq!(r.status, 400);

        // Empty secret rejected; valid secret encrypted to LocalAppData DPAPI file only.
        let r = dispatch(
            state.clone(),
            "POST",
            "/api/settings/email/secret",
            r#"{"secret":"   "}"#,
        )
        .await;
        assert_eq!(r.status, 400);
        let r = dispatch(
            state.clone(),
            "POST",
            "/api/settings/email/secret",
            &json!({"secret": &fixture_auth}).to_string(),
        )
        .await;
        assert_eq!(r.status, 200);
        let resp_text = serde_json::to_string(&r.body).unwrap();
        assert!(!resp_text.contains(&fixture_auth), "secret must never be echoed");
        assert!(!credential_path_in(&env.local_app_data).exists());
        let path = boss_ai_router_lib::email_summary::mail_config::profile_credential_path("Profile 1").unwrap();
        assert!(path.is_file());
        assert_eq!(load_secret_from_path(&path).unwrap(), fixture_auth);

        // Save email config with switch off (prevents spawning real background scheduler).
        let patch = json!({
            "email_notify_enabled": "false",
            "email_smtp_user": "fake-sender@example.invalid",
            "email_smtp_to": "fake-recipient@example.invalid",
            "email_ordinary_interval_min": 11,
            "email_daily_time": "22:40"
        });
        let r = dispatch(state.clone(), "POST", "/api/settings", &patch.to_string()).await;
        assert_eq!(r.status, 200);
        let state_text = serde_json::to_string(&r.body).unwrap();
        assert!(!state_text.contains(&fixture_auth));
        let cfg = &r.body.pointer("/state/email_summary/config").unwrap();
        assert_eq!(cfg["host"], json!("smtp.163.com"));
        assert_eq!(cfg["port"], json!(465));
        assert_eq!(cfg["credential_saved"], json!(true));
        assert_eq!(cfg["configured"], json!(true));
        assert_eq!(cfg["enabled"], json!(false));
        assert_eq!(cfg["active"], json!(false));
        assert_eq!(cfg["ordinary_interval_min"], json!(11));
        assert_eq!(cfg["daily_time"], json!("22:40"));
        assert_eq!(cfg["user"], json!("fake-sender@example.invalid"));
        assert_eq!(cfg["to"], json!("fake-recipient@example.invalid"));

        // Status endpoint never returns secret.
        let r = dispatch(state.clone(), "GET", "/api/email-summary/status", "").await;
        assert_eq!(r.status, 200);
        assert!(!serde_json::to_string(&r.body).unwrap().contains(&fixture_auth));
        let settings_map = state.db.get_settings();
        assert!(!settings_map.values().any(|v| v.contains(&fixture_auth)));
        assert!(!state.recent_logs.lock().unwrap().iter().any(|l| {
            l.get("message").and_then(Value::as_str).unwrap_or("").contains(&fixture_auth)
        }));
    });
}

#[cfg(windows)]
#[test]
fn disabling_stops_scheduler_cancels_pending_and_prevents_history_blast() {
    let env = IsolatedEnv::new("disabled");
    let db = Database::open_in_dir(env.tmp.path()).unwrap();
    init_engine(&db);
    save_default_secret("fake-auth-code-GATE-1").unwrap();
    set_mail_settings(&db, "fake-sender@example.invalid", "fake-recipient@example.invalid", "true", "30", "21:30");
    assert!(is_active(&db));

    let job1 = seed_job(&db, "gate-1", "虚构公司甲", "测试岗位", "甲HR");
    add_event(
        &db,
        "INTERVIEW_INVITE",
        "【BOSS】虚构公司甲 · 测试岗位 收到面试/笔试进展（面试邀约）",
        "gate-invite-1",
        Some(job1),
    );
    let mut sent: Vec<(String, String)> = Vec::new();
    {
        let mut sender = |s: &str, b: &str| -> Result<(), String> {
            sent.push((s.to_string(), b.to_string()));
            Ok(())
        };
        scheduler_tick_with_sender(&db, at(2026, 12, 24, 10, 0), &mut sender).unwrap();
    }
    assert_eq!(sent.len(), 1);
    assert!(sent[0].0.contains(TOKEN_INVITE));

    // Queue an ordinary reply (pending) and a new immediate outbox (not sent yet).
    let job2 = seed_job(&db, "gate-2", "虚构公司乙", "测试岗位", "乙HR");
    add_event(
        &db,
        "NEW_REPLY",
        "【BOSS】虚构公司乙 · 测试岗位 收到新回复：稍后同步进度",
        "gate-ordinary-1",
        Some(job2),
    );
    let mut sender = |_s: &str, _b: &str| -> Result<(), String> { Ok(()) };
    scheduler_tick_with_sender(&db, at(2026, 12, 24, 10, 5), &mut sender).unwrap();
    let status = read_state_status(&db);
    assert_eq!(status["pending_ordinary"].as_i64(), Some(1));

    add_event(
        &db,
        "INTERVIEW_INVITE",
        "【BOSS】虚构公司乙 · 测试岗位 收到面试/笔试进展（面试邀约）",
        "gate-invite-pending-outbox",
        Some(job2),
    );
    let prep = tick_and_prepare(&db, at(2026, 12, 24, 10, 6), &[]).unwrap();
    assert!(prep.outbox_created >= 1);
    let prepared_status = read_state_status(&db);
    assert_eq!(prepared_status["last_status"].as_str(), Some("PENDING"));

    // Turn the master switch off: scheduler gate must stop, pending work cancelled.
    db.set_setting("email_notify_enabled", "false").unwrap();
    on_settings_changed(&db);
    assert!(!is_active(&db));
    let after_off = read_state_status(&db);
    assert_eq!(after_off["pending_ordinary"].as_i64(), Some(0));
    let recent_after_off = after_off["recent"].as_array().cloned().unwrap_or_default();
    assert!(recent_after_off
        .iter()
        .any(|r| r["status"].as_str() == Some("CANCELLED")));

    let mut cancelled_send_count = 0usize;
    {
        let mut sender = |_s: &str, _b: &str| -> Result<(), String> {
            cancelled_send_count += 1;
            Ok(())
        };
        dispatch_outbox(&db, &mut sender).unwrap();
        let report = scheduler_tick_with_sender(&db, at(2026, 12, 24, 10, 40), &mut sender).unwrap();
        assert_eq!(report.sent, 0);
    }
    assert_eq!(cancelled_send_count, 0, "cancelled outbox must not be sent");

    // Events received while disabled are skipped at watermark advancement.
    let job3 = seed_job(&db, "gate-3", "虚构公司丙", "测试岗位", "丙HR");
    add_event(
        &db,
        "INTERVIEW_INVITE",
        "【BOSS】虚构公司丙 · 测试岗位 收到面试/笔试进展（面试邀约）",
        "gate-disabled-period-invite",
        Some(job3),
    );
    {
        let mut sender = |_s: &str, _b: &str| -> Result<(), String> {
            cancelled_send_count += 1;
            Ok(())
        };
        scheduler_tick_with_sender(&db, at(2026, 12, 24, 11, 0), &mut sender).unwrap();
    }
    assert_eq!(cancelled_send_count, 0);

    // Re-enable: must NOT email the event from the disabled period; only new event sends.
    db.set_setting("email_notify_enabled", "true").unwrap();
    let mut sent_after: Vec<(String, String)> = Vec::new();
    {
        let mut sender = |s: &str, b: &str| -> Result<(), String> {
            sent_after.push((s.to_string(), b.to_string()));
            Ok(())
        };
        scheduler_tick_with_sender(&db, at(2026, 12, 24, 11, 5), &mut sender).unwrap();
    }
    assert!(sent_after.is_empty(), "no history blast when re-enabled");
    let job4 = seed_job(&db, "gate-4", "虚构公司丁", "测试岗位", "丁HR");
    add_event(
        &db,
        "INTERVIEW_INVITE",
        "【BOSS】虚构公司丁 · 测试岗位 收到面试/笔试进展（面试邀约）",
        "gate-after-reenable-invite",
        Some(job4),
    );
    {
        let mut sender = |s: &str, b: &str| -> Result<(), String> {
            sent_after.push((s.to_string(), b.to_string()));
            Ok(())
        };
        scheduler_tick_with_sender(&db, at(2026, 12, 24, 11, 10), &mut sender).unwrap();
    }
    assert_eq!(sent_after.len(), 1);
    assert!(sent_after[0].1.contains("虚构公司丁"));
    assert!(!sent_after[0].1.contains("虚构公司丙"));
    // Direct cancellation is idempotent.
    cancel_pending_and_advance(&db).unwrap();
}

#[test]
fn custom_interval_and_daily_time_are_applied_without_changing_tokens() {
    let env = IsolatedEnv::new("custom");
    let db = Database::open_in_dir(env.tmp.path()).unwrap();
    init_engine(&db);
    let mut patch = Map::new();
    patch.insert("email_ordinary_interval_min".into(), json!("5"));
    patch.insert("email_daily_time".into(), json!("22:15"));
    db.set_settings_map(&patch).unwrap();

    let job1 = seed_job(&db, "custom-1", "虚构公司戊", "测试岗位", "戊HR");
    add_event(
        &db,
        "NEW_REPLY",
        "【BOSS】虚构公司戊 · 测试岗位 收到新回复：好的，稍后同步",
        "custom-ordinary-1",
        Some(job1),
    );
    let mut sent: Vec<(String, String)> = Vec::new();
    {
        let mut sender = |s: &str, b: &str| -> Result<(), String> {
            sent.push((s.to_string(), b.to_string()));
            Ok(())
        };
        tick_with_sender(&db, at(2026, 12, 24, 10, 0), &[], &mut sender).unwrap();
    }
    assert!(sent.is_empty());
    {
        let mut sender = |s: &str, b: &str| -> Result<(), String> {
            sent.push((s.to_string(), b.to_string()));
            Ok(())
        };
        tick_with_sender(&db, at(2026, 12, 24, 10, 4), &[], &mut sender).unwrap();
    }
    assert!(sent.is_empty(), "4 minutes must not trigger a 5-minute queue");
    {
        let mut sender = |s: &str, b: &str| -> Result<(), String> {
            sent.push((s.to_string(), b.to_string()));
            Ok(())
        };
        tick_with_sender(&db, at(2026, 12, 24, 10, 5), &[], &mut sender).unwrap();
    }
    assert_eq!(sent.len(), 1);
    assert!(sent[0].0.contains(TOKEN_REPLY));

    let job2 = seed_job(&db, "custom-2", "虚构公司己", "测试岗位", "己HR");
    add_event(
        &db,
        "NEW_REPLY",
        "【BOSS】虚构公司己 · 测试岗位 收到新回复：很遗憾，暂不合适",
        "custom-reject-1",
        Some(job2),
    );
    insert_delivery_log_fixture(
        &db,
        job1,
        "虚构公司戊",
        "FIRST_GREETING",
        "SENT",
        "boss",
        true,
        "2026-12-24T03:00:00.000Z",
    );
    let mut sent_daily: Vec<(String, String)> = Vec::new();
    {
        let mut sender = |s: &str, b: &str| -> Result<(), String> {
            sent_daily.push((s.to_string(), b.to_string()));
            Ok(())
        };
        tick_with_sender(&db, at(2026, 12, 24, 21, 31), &[], &mut sender).unwrap();
    }
    assert!(sent_daily.is_empty(), "21:31 must wait for configured 22:15");
    {
        let mut sender = |s: &str, b: &str| -> Result<(), String> {
            sent_daily.push((s.to_string(), b.to_string()));
            Ok(())
        };
        tick_with_sender(&db, at(2026, 12, 24, 22, 15), &[], &mut sender).unwrap();
    }
    assert_eq!(sent_daily.len(), 1);
    assert!(sent_daily[0].0.contains(TOKEN_DAILY));
    assert!(sent_daily[0].1.contains("虚构公司己"));
}

#[test]
fn manual_test_email_is_safe_recorded_and_requires_config() {
    let env = IsolatedEnv::new("manualtest");
    let db = Database::open_in_dir(env.tmp.path()).unwrap();
    let mut sent: Vec<(String, String)> = Vec::new();
    {
        let mut sender = |s: &str, b: &str| -> Result<(), String> {
            sent.push((s.to_string(), b.to_string()));
            Ok(())
        };
        let result = send_test_email_with_sender(&db, &mut sender).unwrap();
        assert_eq!(result["status"], json!("SENT"));
        assert_eq!(result["subject_token"], json!(TOKEN_REPLY));
    }
    assert_eq!(sent.len(), 1);
    assert!(sent[0].0.contains("ORJobReply7Q92"));
    assert!(sent[0].1.contains("手动确认"));
    assert!(!sent[0].1.contains("fake-auth"));
    let status = read_state_status(&db);
    assert_eq!(status["last_status"].as_str(), Some("SENT"));
    assert_eq!(status["recent"][0]["category"].as_str(), Some("TEST"));

    // Production wrapper without config/secret must fail before any network send.
    let err = boss_ai_router_lib::email_summary::send_test_email(&db).unwrap_err();
    assert!(!err.is_empty());
    assert!(!err.contains("fake-auth"));

    // Failed send is recorded without plaintext/secret output.
    let mut failing = |_s: &str, _b: &str| -> Result<(), String> { Err("AUTH_FAILED".into()) };
    let failed = send_test_email_with_sender(&db, &mut failing).unwrap();
    assert_eq!(failed["status"], json!("FAILED"));
    assert_eq!(failed["error"], json!("AUTH_FAILED"));
    let status = read_state_status(&db);
    assert_eq!(status["last_status"].as_str(), Some("FAILED"));
    assert_eq!(status["last_error"].as_str(), Some("AUTH_FAILED"));
}


#[test]
fn v2_providers_tls_and_reserved_addresses() {
    use boss_ai_router_lib::email_summary::mail_config::*;
    let env = IsolatedEnv::new("smtp-v2");
    let db = Database::open_in_dir(env.tmp.path()).unwrap();
    for (provider, host, port, security) in [
        ("163", "smtp.163.com", 465, "ssl"),
        ("qq", "smtp.qq.com", 465, "ssl"),
        ("gmail", "smtp.gmail.com", 465, "ssl"),
        ("outlook", "smtp.office365.com", 587, "starttls"),
        ("custom", "mail.demo-company.com", 587, "starttls"),
    ] {
        let mut patch = json!({"email_smtp_provider":provider});
        if provider == "custom" {
            patch["email_smtp_host"] = json!(host);
            patch["email_smtp_port"] = json!(587);
        }
        let map = patch.as_object_mut().unwrap();
        normalize_settings_patch(map).unwrap();
        validate_endpoint_patch(&db, map).unwrap();
        db.set_settings_map(map).unwrap();
        let cfg = public_config(&db);
        assert_eq!(
            (cfg.host.as_str(), cfg.port, cfg.security.as_str()),
            (host, port, security)
        );
    }
    for host in [
        "localhost",
        "127.0.0.1",
        "8.8.8.8",
        "::1",
        "[::1]",
        "mail.internal",
        "a.local",
        "a.lan",
        "bad..com",
        "x.example.org\r\nBcc: hidden",
        "abc.com\n",
        "2130706433",
        "foo:bar@smtp.example.com",
    ] {
        assert!(!valid_smtp_host(host));
    }
    for mut patch in [
        json!({"email_smtp_port":25}),
        json!({"email_smtp_security":"none"}),
        json!({"email_smtp_port":465,"email_smtp_security":"starttls"}),
        json!({"email_smtp_password":"dummy"}),
        json!({"email_notify_mode":"fast"}),
    ] {
        assert!(normalize_settings_patch(patch.as_object_mut().unwrap()).is_err());
    }
}

#[test]
fn v2_realtime_first_immediate_then_merge_same_hr_across_ticks() {
    let env = IsolatedEnv::new("realtime");
    let db = Database::open_in_dir(env.tmp.path()).unwrap();
    db.set_setting("email_notify_mode", "realtime").unwrap();
    init_engine(&db);
    let one = seed_job(&db, "first", "虚构雨点", "产品专员", "甲顾问");
    let two = seed_job(&db, "second", "虚构松树", "产品专员", "乙顾问");
    let mut sent = Vec::new();
    for (minute, id, msg, expected) in [
        (0, one, "收到，后续有消息联系", 1),
        (1, one, "补充一些内容", 1),
        (1, one, "最后一条补充", 1),
        (1, two, "乙顾问发来消息", 2),
        (2, one, "", 3),
        (3, one, "", 3),
    ] {
        if !msg.is_empty() {
            add_event(&db, "NEW_REPLY", &format!("收到新回复：{msg}"), msg, Some(id));
        }
        tick_with_sender(&db, at(2026, 12, 24, 10, minute), &[], &mut |s, b| {
            sent.push(format!("{s}\n{b}"));
            Ok(())
        })
        .unwrap();
        assert_eq!(sent.len(), expected);
    }
    assert!(sent[2].contains("最后一条补充"));
}
