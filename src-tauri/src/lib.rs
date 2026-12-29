#![recursion_limit = "256"]

pub mod api;
pub mod auto_candidate;
mod auto_greet;
pub use auto_greet::gate_status;
pub mod chat_time;
pub mod commute;
pub mod db;
pub mod history_guard;
pub mod email_summary;
pub mod instance;
mod job_sections;
pub mod ego;
pub mod locale;
pub mod monitor;
pub mod tray;
pub mod tray_policy;
pub mod llm;
pub mod matcher;
pub mod platform_sync;
pub mod platform_probe;
pub mod profiles;
pub mod reply_advisor;
pub mod scoring;
pub mod unread_followup;
pub mod updater;

#[cfg(test)]
mod tests;

use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use chrono::{NaiveTime, Timelike};
use rand::Rng;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};

use crate::api::{
    dispatch, find_chrome_executable, run_daily_patrol, AppState, EventSink,
    NoopEventSink,
};
use crate::db::{today_date_str, Database};
use crate::ego::resolve_ego_browser_binary;

struct TauriEventSink(AppHandle);

impl EventSink for TauriEventSink {
    fn emit(&self, event_name: &str, payload: Value) {
        let _ = self.0.emit(
            "offerrouter-event",
            json!({
                "kind": event_name,
                "payload": payload,
            }),
        );
    }

    fn request_exit(&self) {
        let handle = self.0.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(700)).await;
            handle.exit(0);
        });
    }
}

#[tauri::command]
async fn api_dispatch(
    state: tauri::State<'_, Arc<AppState>>,
    method: String,
    path: String,
    body: Option<String>,
) -> Result<Value, String> {
    let resp = api::dispatch_desktop(state.inner().clone(), &method, &path, &body.unwrap_or_default()).await;
    Ok(json!({
        "status": resp.status,
        "ok": resp.status < 400,
        "data": resp.body,
    }))
}

/// Inner window size that always fits the monitor: a fixed 1440x920 overflows the work
/// area on 768p/1080p displays at 125% scaling and hides the sidebar footer behind the taskbar.
fn fit_window_size(work_width: f64, work_height: f64) -> (f64, f64) {
    // Leave room for the window frame and title bar, and never exceed the designed size.
    (
        (work_width - 16.0).min(1440.0),
        (work_height - 48.0).min(920.0),
    )
}

fn create_main_window(app: &AppHandle, custom_data_dir: Option<PathBuf>) -> tauri::Result<()> {
    let (width, height) = match app.primary_monitor() {
        Ok(Some(monitor)) => {
            let scale = monitor.scale_factor().max(1.0);
            // Prefer the OS work area (taskbar excluded) so the sidebar footer stays reachable.
            let size = monitor.work_area().size.to_logical::<f64>(scale);
            fit_window_size(size.width, size.height)
        }
        _ => (1440.0, 920.0),
    };

    let mut builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("OfferRouter · 全岗位智能选岗与投递协同助手")
        .inner_size(width, height)
        .min_inner_size(960.0, 560.0)
        .center()
        .visible(true);

    if let Some(dir) = custom_data_dir {
        builder = builder.data_directory(dir);
    }
    let _win = builder.build()?;
    Ok(())
}

fn spawn_daily_patrol_scheduler(state: Arc<AppState>) {
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(60));
        loop {
            interval.tick().await;
            if !crate::monitor::automatic_checks_allowed() {
                continue;
            }
            let Ok(state) = state.for_profile(&state.db.active_profile_id()) else { continue };
            let settings = state.db.get_settings();
            if settings.get("daily_check_enabled").map(|s| s.as_str()) != Some("true") {
                continue;
            }
            let today = today_date_str();
            if settings.get("last_daily_check_date").map(|s| s.as_str()) == Some(today.as_str()) {
                continue;
            }
            let target_time = settings
                .get("daily_check_time")
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .unwrap_or("09:30");
            let now_hhmm = chrono::Local::now().format("%H:%M").to_string();
            if now_hhmm.as_str() < target_time {
                continue;
            }
            if state.slots.get_active_summary().get("busy").and_then(|v| v.as_bool()).unwrap_or(false) {
                continue;
            }
            let watch = crate::profiles::parse_keyword_list(
                settings.get("watchlist_keywords").map(|s| s.as_str()).unwrap_or("[]"),
            );
            if watch.is_empty() {
                continue;
            }
            if !crate::monitor::automatic_checks_allowed() {
                continue;
            }
            state.log_event(&format!("⏰ 触发每日自动巡检 ({now_hhmm})"), "info");
            if let Ok(res) = run_daily_patrol(&state, &json!({})).await {
                let summary = format!(
                    "自动巡检完成: 扫描 {} / 精选 {}",
                    res.get("scanned").and_then(|v| v.as_u64()).unwrap_or(0),
                    res.get("kept").and_then(|v| v.as_u64()).unwrap_or(0)
                );
                if let Err(e) = state.db.set_settings_map(json!({
                    "last_daily_check_date": today, "last_daily_check_summary": summary
                }).as_object().unwrap()) {
                    state.log_event(&format!("巡检结果保存失败 {e}"), "warn");
                }
            }
        }
    });
}

pub fn parse_hhmm(value: &str) -> Option<NaiveTime> {
    chrono::NaiveTime::parse_from_str(value.trim(), "%H:%M").ok()
}

pub fn is_within_reply_active_hours(range: &str, now: NaiveTime) -> bool {
    let Some((start_raw, end_raw)) = range.split_once('-') else {
        return false;
    };
    let (Some(start), Some(end)) = (parse_hhmm(start_raw), parse_hhmm(end_raw)) else {
        return false;
    };
    let now = NaiveTime::from_hms_opt(now.hour(),now.minute(),0).unwrap();
    if start <= end {
        now >= start && now <= end
    } else {
        now >= start || now <= end
    }
}

pub fn reply_sync_interval_minutes(raw: &str) -> i64 {
    raw.trim().parse::<i64>().unwrap_or(5).clamp(2,60)
}

pub fn reply_sync_due(settings: &std::collections::HashMap<String, String>, now: chrono::DateTime<chrono::Utc>, jitter: f64) -> bool {
    let interval = reply_sync_interval_minutes(
        settings
            .get("reply_sync_interval_min")
            .map(|s| s.as_str())
            .unwrap_or("5"),
    );
    let last = settings
        .get("last_reply_sync_at")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());
    let Some(last) = last else {
        return true;
    };
    let Ok(last_at) = chrono::DateTime::parse_from_rfc3339(last) else {
        return true;
    };
    let due_secs = (interval as f64 * 60.0 * jitter.clamp(0.85, 1.15)).round() as i64;
    now.signed_duration_since(last_at.with_timezone(&chrono::Utc))
        .num_seconds()
        >= due_secs
}

fn slot_is_idle(summary: &Value) -> bool {
    summary.is_null() || summary.get("busy").and_then(|v| v.as_bool()) == Some(false)
}

pub fn reply_sync_targets(db: &Database) -> Vec<String> {
    let selected = db
        .get_setting("reply_sync_platforms")
        .and_then(|s| serde_json::from_str::<Vec<String>>(&s).ok())
        .unwrap_or_default();
    let states = db.get_platform_sync_states();
    let mut targets = Vec::new();
    for platform in selected {
        if targets.contains(&platform) || !db::PLATFORM_DEFS.iter().any(|p| p.platform == platform) {
            continue;
        }
        if states.iter().any(|s| {
            s["platform"] == platform
                && s["enabled"] == true
                && s["breaker_active"] == false
                && !(platform == "boss"
                    && db
                        .get_tracks()
                        .iter()
                        .any(|t| t["profile_id"] == s["profile_id"] && t["breaker_active"] == true))
        }) {
            targets.push(platform);
        }
    }
    targets
}

pub fn reply_sync_overdue(
    settings: &std::collections::HashMap<String, String>,
    now: chrono::DateTime<chrono::Utc>,
) -> bool {
    let interval = reply_sync_interval_minutes(
        settings
            .get("reply_sync_interval_min")
            .map(String::as_str)
            .unwrap_or(""),
    );
    settings
        .get("last_reply_sync_at")
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .is_some_and(|last| now.signed_duration_since(last).num_seconds() > interval * 90)
}

pub fn spawn_reply_sync_scheduler(state: Arc<AppState>) {
    tauri::async_runtime::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_secs(10));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut jitter = rand::thread_rng().gen_range(0.85_f64..=1.15_f64);
        loop {
            ticker.tick().await;
            let paused = state.db.get_setting("monitor_paused").as_deref() == Some("true");
            if paused != crate::monitor::is_paused() {
                crate::monitor::set_paused(paused);
                state.emit_event("monitor-state", json!({"paused":paused}));
            }
            if !crate::monitor::automatic_checks_allowed() {
                continue;
            }
            let target_profile_id = state.db.active_profile_id();
            let Ok(state) = state.for_profile(&target_profile_id) else { continue };
            let settings = state.db.get_settings();
            if settings.get("reply_sync_enabled").map(|s| s.as_str()) != Some("true") {
                continue;
            }
            let active_hours = settings
                .get("reply_sync_active_hours")
                .map(|s| s.as_str())
                .unwrap_or("09:00-21:30");
            let now_local = chrono::Local::now();
            let now_time = NaiveTime::from_hms_opt(now_local.hour(), now_local.minute(), now_local.second())
                .unwrap_or_else(|| NaiveTime::from_hms_opt(0, 0, 0).unwrap());
            if !is_within_reply_active_hours(active_hours, now_time) {
                continue;
            }
            if !slot_is_idle(&state.slots.get_active_summary()) {
                continue;
            }
            let catch_up = reply_sync_overdue(&settings, chrono::Utc::now());
            if !catch_up && !reply_sync_due(&settings, chrono::Utc::now(), jitter) {
                continue;
            }
            if state.patrol_running.load(std::sync::atomic::Ordering::Relaxed)
                || auto_greet::status()["running"] == true
            {
                continue;
            }
            let mut summaries = Vec::new();
            for platform in reply_sync_targets(&state.db) {
                if !monitor::automatic_checks_allowed()
                    || state.db.get_setting("monitor_paused").as_deref() == Some("true")
                    || state.db.get_setting("reply_sync_enabled").as_deref() != Some("true")
                    || !is_within_reply_active_hours(active_hours, chrono::Local::now().time())
                    || !slot_is_idle(&state.slots.get_active_summary())
                {
                    break;
                }
                // One scope per call so verification, slow pages and mail hooks stay independent.
                let result = platform_sync::sync_platforms(
                    &state.db,
                    &state.slots,
                    std::slice::from_ref(&platform),
                    "scheduled",
                    Some(&target_profile_id),
                    true,
                    |s| state.log_event(s, "info"),
                )
                .await;
                if let Some(events) = result["new_events"].as_array() {
                    email_summary::trigger_after_sync(state.db.clone(), events);
                }
                let item = &result["platform_results"][&platform];
                let code = item["status"].as_str().unwrap_or("ERROR");
                if matches!(code, "AUTH_EXPIRED" | "VERIFICATION_REQUIRED") {
                    state.emit_event("verify-required", json!({"platform":platform,"status":code}));
                }
                summaries.push(format!(
                    "{platform} {code} (+{})",
                    item["new_events"].as_u64().unwrap_or(0)
                ));
            }
            if summaries.is_empty() {
                continue;
            }
            jitter = rand::thread_rng().gen_range(0.85_f64..=1.15_f64);
            let summary = summaries.join(" · ");
            if let Err(e) = state.db.save_reply_summary(&db::now_iso(), &summary) {
                state.log_event(&format!("同步时间保存失败 {e}"), "warn");
            }
            state.emit_event("state-updated",json!({"reason":"reply-sync-scheduler","summary":summary,"mode":"incremental","catch_up":catch_up}));
            state.log_event(&summary, "info");
        }
    });
}

pub fn run_self_test() -> Result<(), String> {
    println!("============================================================");
    println!(
        "OfferRouter v{} Pure-Rust Headless Self-Test ({} / {})",
        env!("CARGO_PKG_VERSION"),
        std::env::consts::OS,
        std::env::consts::ARCH
    );
    println!("============================================================");

    let temp_dir = std::env::temp_dir().join(format!(
        "offerrouter_selftest_{}_{}",
        std::process::id(),
        chrono::Utc::now().timestamp_millis()
    ));
    fs::create_dir_all(&temp_dir).map_err(|e| format!("create temp dir failed: {e}"))?;

    let result = (|| -> Result<(), String> {
        let db = Arc::new(Database::open_in_dir(&temp_dir)?);
        let state = Arc::new(AppState::new(db, Arc::new(NoopEventSink)));

        let rt = tokio::runtime::Runtime::new()
            .map_err(|e| format!("tokio runtime init failed: {e}"))?;

        rt.block_on(async {
            // 1. Health & universal defaults
            let health = dispatch(state.clone(), "GET", "/api/health", "").await;
            if health.status != 200 || health.body.get("ok").and_then(|v| v.as_bool()) != Some(true) {
                return Err(format!("GET /api/health failed: {:?}", health.body));
            }
            println!("[PASS] GET /api/health -> runtime={}", health.body["runtime"]);
            let status = dispatch(state.clone(), "GET", "/api/auto-greet/status", "").await;
            if status.status != 200 || status.body["running"] != false {
                return Err("Automatic greeting must start idle".into());
            }
            // A deliberately nonexistent path tests the boundary without opening a browser.
            let denied = dispatch(state.clone(), "POST", "/api/self-test-only",
                r#"{"autoGreet":true}"#).await;
            if denied.status != 403 {
                return Err("Non-desktop authorization was accepted".into());
            }
            println!("[PASS] Automatic greeting idle, non-desktop authorization denied");

            let init_state = dispatch(state.clone(), "GET", "/api/state", "").await;
            if init_state.status != 200 {
                return Err("GET /api/state failed".into());
            }
            let preset = init_state.body.pointer("/settings/job_profile_preset").and_then(|v| v.as_str()).unwrap_or("");
            let onboarded = init_state.body.pointer("/settings/onboarding_completed").and_then(|v| v.as_str()).unwrap_or("");
            if preset != "general" || onboarded != "false" {
                return Err(format!("Unexpected default preset/onboarding: {preset} / {onboarded}"));
            }
            println!("[PASS] GET /api/state -> universal defaults verified (preset={preset}, onboarding={onboarded})");

            // 2. Preflight & binary probes
            let preflight = dispatch(state.clone(), "GET", "/api/preflight", "").await;
            let ego_res = resolve_ego_browser_binary("");
            let chrome_found = find_chrome_executable().is_some();
            if preflight.status != 200 {
                return Err("GET /api/preflight failed".into());
            }
            println!(
                "[PASS] GET /api/preflight -> ego_installed={} ({}), chrome_detected={}",
                ego_res.exists, ego_res.bin, chrome_found
            );

            // 3. Apply preset (backend -> import jobs -> evaluate -> favorite -> blacklist -> export)
            let apply_res = dispatch(
                state.clone(),
                "POST",
                "/api/profile/apply-preset",
                &json!({
                    "job_profile_preset": "backend",
                    "company_risk_mode": "balanced",
                    "watchlist_keywords": ["Rust后端", "Go开发"],
                    "expected_cities": ["深圳", "上海"],
                    "filter_min_salary_k": 15,
                    "resume_summary": "3年后端微服务研发经验，精通 Rust/Go/PostgreSQL/Redis",
                    "resume_skills": ["Rust", "Go", "PostgreSQL", "Redis", "Docker"]
                })
                .to_string(),
            )
            .await;
            if apply_res.status != 200 {
                return Err(format!("POST /api/profile/apply-preset failed: {:?}", apply_res.body));
            }
            println!("[PASS] POST /api/profile/apply-preset (backend)");

            // 4. Import sample jobs
            let import_res = dispatch(
                state.clone(),
                "POST",
                "/api/jobs/import",
                &json!({
                    "runWebSearch": false,
                    "jobs": [
                        {
                            "external_id": "selftest-job-1",
                            "job_title": "Rust / Go 服务端开发工程师",
                            "company_name": "腾讯科技(深圳)有限公司",
                            "city": "深圳",
                            "salary_range": "20-35K·15薪",
                            "experience_req": "1-3年",
                            "scale": "10000人以上",
                            "financing": "已上市",
                            "jd_text": "负责高并发后端微服务研发，熟悉 Rust、Go、PostgreSQL、Redis、Docker。"
                        },
                        {
                            "external_id": "selftest-job-2",
                            "job_title": "电话销售专员",
                            "company_name": "某营销公司",
                            "city": "北京",
                            "salary_range": "4-6K",
                            "experience_req": "经验不限",
                            "jd_text": "负责每日电话外呼销售。"
                        }
                    ]
                })
                .to_string(),
            )
            .await;
            if import_res.status != 200 {
                return Err(format!("POST /api/jobs/import failed: {:?}", import_res.body));
            }
            let imported = import_res.body.get("jobs").and_then(|v| v.as_array()).ok_or("missing imported jobs")?;
            if imported.len() != 2 {
                return Err(format!("Expected 2 imported jobs, got {}", imported.len()));
            }
            let job1_id = imported[0]["id"].as_i64().unwrap_or(0);
            let job2_filter = imported[1]["filter_status"].as_str().unwrap_or("");
            if imported[0]["filter_status"].as_str() != Some("PASS") || job2_filter != "FILTERED" {
                return Err(format!("Unexpected eligibility filtering: j1={}, j2={job2_filter}", imported[0]["filter_status"]));
            }
            println!(
                "[PASS] POST /api/jobs/import -> scoring & eligibility parity OK (job1 score={}, job2={job2_filter})",
                imported[0]["match_score"]
            );

            // 5. Evaluate + Favorite toggle + Batch Favorite + Blacklist + Export
            let eval_res = dispatch(state.clone(), "POST", &format!("/api/jobs/{job1_id}/evaluate"), r#"{"useLlm":false}"#).await;
            if eval_res.status != 200 {
                return Err(format!("POST /api/jobs/{job1_id}/evaluate failed"));
            }

            let fav_res = dispatch(state.clone(), "PATCH", &format!("/api/jobs/{job1_id}"), r#"{"is_favorite":true,"lightweight":true}"#).await;
            if fav_res.status != 200 || fav_res.body.pointer("/job/is_favorite").and_then(|v| v.as_bool()) != Some(true) {
                return Err("PATCH favorite failed".into());
            }

            let bl_res = dispatch(state.clone(), "POST", "/api/blacklist", r#"{"company_name":"黑盒外包测试","reason":"自检"}"#).await;
            if bl_res.status != 200 {
                return Err("POST /api/blacklist failed".into());
            }

            let export_res = dispatch(state.clone(), "GET", "/api/export", "").await;
            if export_res.status != 200 || export_res.body.get("jobs").and_then(|v| v.as_array()).map(|a| a.len()) != Some(2) {
                return Err("GET /api/export failed".into());
            }

            let del_res = dispatch(state.clone(), "DELETE", &format!("/api/jobs/{job1_id}"), "").await;
            if del_res.status != 200 {
                return Err("DELETE /api/jobs/:id failed".into());
            }

            println!("[PASS] Evaluate / Favorite / Blacklist / Export / Delete CRUD verified");
            Ok::<(), String>(())
        })
    })();

    let _ = fs::remove_dir_all(&temp_dir);
    if result.is_ok() {
        println!("============================================================");
        println!("ALL HEADLESS SELF-TESTS PASSED (0 HTTP PORTS / 0 NODE RUNTIME)");
        println!("============================================================");
    }
    result
}

pub fn run_verify_db_smoke() -> Result<(), String> {
    let db = Arc::new(Database::open_default()?);
    let state = Arc::new(AppState::new(db, Arc::new(NoopEventSink)));
    let rt = tokio::runtime::Runtime::new().map_err(|e| e.to_string())?;
    rt.block_on(async {
        let st = dispatch(state.clone(), "GET", "/api/state", "").await;
        if st.status != 200 {
            return Err(format!("GET /api/state returned status {}", st.status));
        }
        if !st.body["activeLock"].is_null() {
            return Err("activeLock should be null when idle".into());
        }
        let jobs = st.body["jobs"].as_array().ok_or("jobs is not array")?;
        let logs = st.body["logs"].as_array().ok_or("logs is not array")?;
        let delivered = st.body["funnel"]["A"]["delivered"].as_u64().unwrap_or(0);
        if let Some(first) = jobs.first() {
            let jid = first["id"].as_i64().unwrap_or(0);
            let det = dispatch(state.clone(), "GET", &format!("/api/jobs/{jid}"), "").await;
            if det.status != 200 || det.body["id"].as_i64() != Some(jid) {
                return Err(format!("GET /api/jobs/{jid} flat check failed (status {})", det.status));
            }
        }
        println!(
            "PASS legacy DB compat: jobs={}, logs={}, funnel_A_delivered={}, activeLock_is_null=true",
            jobs.len(),
            logs.len(),
            delivered
        );
        Ok(())
    })
}

/// Pure-Rust headless CLI mode (zero HTTP ports / zero Node runtime) for local automation & scripting.
///
/// Supported subcommands:
/// - `--cli health [--out <file>]`
/// - `--cli precheck [--platforms boss,zhaopin,job51,nowcoder,email163] [--no-skip-broken] [--out <file>]`
///   Exit code: 0 when new/unnotified events exist (or error), 10 when healthy & unchanged.
/// - `--cli dispatch <METHOD> <PATH> [JSON_BODY] [--out <file>]`
pub fn run_cli(cli_args: &[String]) -> i32 {
    let mut out_file: Option<String> = None;
    let mut positional: Vec<String> = Vec::new();
    let mut platforms_arg: Option<String> = None;
    let mut skip_broken = true;

    let mut i = 0;
    while i < cli_args.len() {
        let a = &cli_args[i];
        if a == "--out" && i + 1 < cli_args.len() {
            out_file = Some(cli_args[i + 1].clone());
            i += 2;
        } else if let Some(val) = a.strip_prefix("--out=") {
            out_file = Some(val.to_string());
            i += 1;
        } else if a == "--platforms" && i + 1 < cli_args.len() {
            platforms_arg = Some(cli_args[i + 1].clone());
            i += 2;
        } else if let Some(val) = a.strip_prefix("--platforms=") {
            platforms_arg = Some(val.to_string());
            i += 1;
        } else if a == "--no-skip-broken" {
            skip_broken = false;
            i += 1;
        } else if a == "--json" {
            i += 1;
        } else {
            positional.push(a.clone());
            i += 1;
        }
    }

    let emit_out = |payload: &Value, code: i32| -> i32 {
        let text = serde_json::to_string(payload).unwrap_or_else(|_| "{}".to_string());
        if let Some(ref fp) = out_file {
            let _ = fs::write(fp, &text);
        }
        println!("{text}");
        code
    };

    let subcmd = positional.first().map(|s| s.as_str()).unwrap_or("health");
    let db = match Database::open_default() {
        Ok(d) => Arc::new(d),
        Err(e) => return emit_out(&json!({ "ok": false, "error": e }), 1),
    };
    let state = Arc::new(AppState::new(db, Arc::new(NoopEventSink)));
    let rt = match tokio::runtime::Runtime::new() {
        Ok(r) => r,
        Err(e) => return emit_out(&json!({ "ok": false, "error": format!("tokio init failed: {e}") }), 1),
    };

    rt.block_on(async {
        match subcmd {
            "health" => {
                let res = dispatch(state.clone(), "GET", "/api/health", "").await;
                emit_out(&res.body, if res.status < 400 { 0 } else { 1 })
            }
            "precheck" => {
                let platforms: Vec<String> = platforms_arg
                    .unwrap_or_else(|| "boss,zhaopin,job51,nowcoder,email163".to_string())
                    .split(',')
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect();
                let sync_body = json!({
                    "platforms": platforms,
                    "mode": "scheduled",
                    "skipBroken": skip_broken,
                    "lightweight": true,
                });
                let sync_res = dispatch(
                    state.clone(),
                    "POST",
                    "/api/deliveries/sync-platforms",
                    &sync_body.to_string(),
                )
                .await;
                if sync_res.status >= 400 {
                    return emit_out(
                        &json!({
                            "ok": false,
                            "changed": true,
                            "reason": "SYNC_ERROR",
                            "status": sync_res.status,
                            "error": sync_res.body.get("error").cloned().unwrap_or(sync_res.body),
                        }),
                        0,
                    );
                }
                let new_events = sync_res
                    .body
                    .get("new_events")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                let mut changed = sync_res
                    .body
                    .get("changed")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false)
                    || !new_events.is_empty();
                let mut merged = new_events.clone();
                if !changed {
                    let pending = state.db.list_sync_events_filtered(true, None, 50);
                    if !pending.is_empty() {
                        changed = true;
                        for p in pending {
                            let pid = p.get("id").and_then(|v| v.as_i64());
                            if !merged.iter().any(|e| e.get("id").and_then(|v| v.as_i64()) == pid) {
                                merged.push(p);
                            }
                        }
                    }
                }
                let payload = json!({
                    "ok": true,
                    "runtime": "rust-tauri-native",
                    "changed": changed,
                    "reason": if !new_events.is_empty() { "NEW_EVENTS" } else if changed { "UNNOTIFIED_EVENTS" } else { "NO_CHANGE" },
                    "checked_platforms": platforms,
                    "skipped_broken": sync_res.body.get("skipped_broken").cloned().unwrap_or_else(|| json!([])),
                    "new_events_count": merged.len(),
                    "new_events": merged,
                    "platform_results": sync_res.body.get("platform_results").cloned().unwrap_or_else(|| json!({})),
                });
                emit_out(&payload, if changed { 0 } else { 10 })
            }
            "dispatch" => {
                let method = positional.get(1).map(|s| s.as_str()).unwrap_or("GET");
                let path = positional.get(2).map(|s| s.as_str()).unwrap_or("/api/health");
                let body = positional.get(3).map(|s| s.as_str()).unwrap_or("");
                let res = dispatch(state.clone(), method, path, body).await;
                emit_out(
                    &json!({
                        "status": res.status,
                        "ok": res.status < 400,
                        "data": res.body,
                    }),
                    if res.status < 400 { 0 } else { 1 },
                )
            }
            other => emit_out(
                &json!({
                    "ok": false,
                    "error": format!("Unknown --cli subcommand: {other}. Expected: health | precheck | dispatch"),
                }),
                2,
            ),
        }
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
fn app_context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}

pub fn run() {
    let instance = match crate::instance::acquire_or_signal() {
        crate::instance::Acquired::AlreadyRunning => return,
        crate::instance::Acquired::Primary(instance) => instance,
    };
    crate::monitor::set_paused(false);
    let db = Arc::new(Database::open_default().expect("failed to initialize OfferRouter SQLite DB"));
    crate::monitor::set_paused(db.get_setting("monitor_paused").as_deref()==Some("true"));
    let tray_session = Arc::new(crate::tray::TraySession::new());
    let tray_session_window = tray_session.clone();
    let tray_session_setup = tray_session.clone();
    let tray_session_run = tray_session.clone();

    let builder = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![api_dispatch])
        .on_window_event(move |window, event| {
            crate::tray::handle_window_event(window, event, &tray_session_window);
        })
        .setup(move |app| {
            let handle = app.handle().clone();
            let sink: Arc<dyn EventSink> = Arc::new(TauriEventSink(handle.clone()));
            let state = Arc::new(AppState::new(db.clone(), sink));
            state.mark_desktop_mode();
            // A previous desktop process may have ended before dropping its Run.
            // This does not touch delivery reservations or uncertain outcomes.
            let _=fs::write(db.data_dir.join("auto-greet-status.json"),auto_greet::status().to_string());
            app.manage(state.clone());

            crate::email_summary::on_settings_changed(&db);
            spawn_daily_patrol_scheduler(state.clone());
            spawn_reply_sync_scheduler(state.clone());
            {
                let gc_state = state.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(20)).await;
                    if gc_state.slots.active_count() == 0 {
                        let settings = gc_state.db.get_settings();
                        let custom_bin = settings.get("ego_browser_path").map(|s| s.as_str()).unwrap_or("");
                        let _ = crate::ego::reap_idle_offerrouter_spaces(
                            &gc_state.slots,
                            custom_bin,
                            false,
                            false,
                        )
                        .await;
                    }
                });
            }

            if create_main_window(&handle, None).is_err() {
                let fallback_dir = db.data_dir.join(format!("webview2-fallback-{}", std::process::id()));
                let _ = fs::create_dir_all(&fallback_dir);
                let _ = create_main_window(&handle, Some(fallback_dir));
            }
            match crate::tray::attach_tray(&handle, &tray_session_setup) {
                Ok(()) => {}
                Err(err) => {
                    tray_session_setup.set_tray_ready(false);
                    let message = format!("系统托盘创建失败，关闭窗口将正常退出：{err}");
                    state.log_event(&message, "warn");
                    eprintln!("[tray] {message}");
                }
            }
            Ok(())
        });

    let app = builder
        .build(app_context())
        .expect("error while building OfferRouter Tauri application");

    let show_handle = app.handle().clone();
    crate::instance::spawn_show_listener(&instance, move || {
        let handle = show_handle.clone();
        let _ = show_handle.run_on_main_thread(move || {
            crate::tray::show_main_window(&handle);
        });
    });

    app.run(move |app_handle, event| match event {
        RunEvent::ExitRequested { .. } => {
            tray_session_run.mark_quitting();
        }
        RunEvent::Exit => {
            crate::tray::cleanup_for_exit(app_handle, &tray_session_run);
            if let Some(state) = app_handle.try_state::<Arc<AppState>>() {
                state.slots.abort_all();
            }
        }
        _ => {}
    });
}

#[derive(Default, serde::Serialize)]
struct TraySmokeFacts {
    scenario: String,
    tray_ready_at_setup: bool,
    tray_error: Option<String>,
    initial_visible: Option<bool>,
    hidden_after_close: Option<bool>,
    window_still_exists_after_close: Option<bool>,
    visible_after_left_double_click: Option<bool>,
    focus_after_left_double_click: Option<bool>,
    hidden_again: Option<bool>,
    hidden_after_right_click: Option<bool>,
    focused_after_right_click: Option<bool>,
    paused_after_menu: Option<bool>,
    automatic_checks_blocked: Option<bool>,
    menu_text_after_pause: Option<String>,
    resumed_after_menu: Option<bool>,
    automatic_checks_allowed: Option<bool>,
    menu_text_after_resume: Option<String>,
    hidden_before_menu_show: Option<bool>,
    visible_after_menu_show: Option<bool>,
    focus_after_menu_show: Option<bool>,
    quitting_seen_before_quit: Option<bool>,
    close_blocked_expected: Option<bool>,
    exit_requested_seen: bool,
    exit_code: Option<i32>,
    exit_seen: bool,
    cleanup_called: bool,
    errors: Vec<String>,
}

fn smoke_set(facts: &Arc<std::sync::Mutex<TraySmokeFacts>>, f: impl FnOnce(&mut TraySmokeFacts)) {
    if let Ok(mut guard) = facts.lock() {
        f(&mut guard);
    }
}

fn smoke_report_value(facts: &TraySmokeFacts, fail_tray: bool, timed_out: bool) -> Value {
    let mut checks: Vec<(&'static str, bool)> = Vec::new();
    if fail_tray {
        checks.push(("tray_ready_at_setup_false", !facts.tray_ready_at_setup));
        checks.push(("tray_error_recorded", facts.tray_error.is_some()));
        checks.push(("close_not_intercepted", facts.close_blocked_expected == Some(false)));
        checks.push(("exit_requested_on_window_close", facts.exit_requested_seen));
        checks.push(("exit_code_none_for_normal_window_close", facts.exit_code.is_none()));
        checks.push(("exit_event_observed", facts.exit_seen));
        checks.push(("cleanup_called", facts.cleanup_called));
    } else {
        checks.push(("tray_ready_at_setup", facts.tray_ready_at_setup));
        checks.push(("initial_visible", facts.initial_visible == Some(true)));
        checks.push(("hidden_after_close", facts.hidden_after_close == Some(true)));
        checks.push(("window_still_exists_after_close", facts.window_still_exists_after_close == Some(true)));
        checks.push(("visible_after_left_double_click", facts.visible_after_left_double_click == Some(true)));
        checks.push(("hidden_again", facts.hidden_again == Some(true)));
        checks.push(("right_click_keeps_window_hidden", facts.hidden_after_right_click == Some(true)));
        checks.push(("right_click_does_not_focus_window", facts.focused_after_right_click == Some(false)));
        checks.push(("paused_after_menu", facts.paused_after_menu == Some(true)));
        checks.push(("automatic_checks_blocked", facts.automatic_checks_blocked == Some(true)));
        checks.push(("menu_text_after_pause", facts.menu_text_after_pause.as_deref() == Some(crate::tray::MENU_TEXT_RESUME)));
        checks.push(("resumed_after_menu", facts.resumed_after_menu == Some(true)));
        checks.push(("automatic_checks_allowed", facts.automatic_checks_allowed == Some(true)));
        checks.push(("menu_text_after_resume", facts.menu_text_after_resume.as_deref() == Some(crate::tray::MENU_TEXT_PAUSE)));
        checks.push(("hidden_before_menu_show", facts.hidden_before_menu_show == Some(true)));
        checks.push(("visible_after_menu_show", facts.visible_after_menu_show == Some(true)));
        checks.push(("quit_started_from_menu", facts.quitting_seen_before_quit == Some(false)));
        checks.push(("exit_requested_seen", facts.exit_requested_seen));
        checks.push(("exit_code_zero", facts.exit_code == Some(0)));
        checks.push(("exit_event_observed", facts.exit_seen));
        checks.push(("cleanup_called", facts.cleanup_called));
    }
    checks.push(("no_driver_errors", facts.errors.is_empty()));
    checks.push(("not_timed_out", !timed_out));
    let mut checks_json = serde_json::Map::new();
    let mut failed = Vec::new();
    for (name, ok) in &checks {
        checks_json.insert((*name).to_string(), json!(ok));
        if !ok {
            failed.push(*name);
        }
    }
    json!({
        "mode": "tray-smoke",
        "scenario": if fail_tray { "tray_failure" } else { "normal" },
        "passed": failed.is_empty(),
        "failed_checks": failed,
        "checks": Value::Object(checks_json),
        "facts": facts,
        "isolation": {
            "db_opened": false,
            "network_used": false,
            "production_schedulers_started": false,
            "single_instance_guard_used": false,
        },
    })
}

fn write_smoke_report(path: &std::path::Path, value: &Value) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
    }
    let text = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    fs::write(path, text).map_err(|e| e.to_string())
}

fn smoke_driver(
    handle: AppHandle<tauri::Wry>,
    session: Arc<crate::tray::TraySession>,
    facts: Arc<std::sync::Mutex<TraySmokeFacts>>,
    fail_tray: bool,
) {
    std::thread::sleep(Duration::from_millis(900));
    let Some(window) = handle.get_webview_window(crate::tray::MAIN_WINDOW_LABEL) else {
        smoke_set(&facts, |f| f.errors.push("main smoke window not found".to_string()));
        handle.exit(3);
        return;
    };
    smoke_set(&facts, |f| {
        f.initial_visible = window.is_visible().ok();
    });
    if fail_tray {
        smoke_set(&facts, |f| {
            f.close_blocked_expected = Some(crate::tray::should_hide_on_close(&session));
        });
        let _ = window.close();
        return;
    }

    // 1) Simulate the title-bar X button: close request must hide, not destroy.
    let _ = window.close();
    std::thread::sleep(Duration::from_millis(500));
    smoke_set(&facts, |f| {
        f.hidden_after_close = Some(!window.is_visible().unwrap_or(true));
        f.window_still_exists_after_close =
            Some(handle.get_webview_window(crate::tray::MAIN_WINDOW_LABEL).is_some());
    });

    // 2) Left double click restores and requests focus.
    crate::tray::handle_tray_gesture(&handle, &session, crate::tray::TrayGesture::LeftDoubleClick);
    std::thread::sleep(Duration::from_millis(400));
    smoke_set(&facts, |f| {
        f.visible_after_left_double_click = window.is_visible().ok();
        f.focus_after_left_double_click = window.is_focused().ok();
    });

    // 3) Hide again, then right click must keep the window hidden and must not
    // steal focus (it only opens the native context menu).
    let _ = window.close();
    std::thread::sleep(Duration::from_millis(500));
    smoke_set(&facts, |f| {
        f.hidden_again = Some(!window.is_visible().unwrap_or(true));
    });
    crate::tray::handle_tray_gesture(&handle, &session, crate::tray::TrayGesture::RightClick);
    std::thread::sleep(Duration::from_millis(300));
    smoke_set(&facts, |f| {
        f.hidden_after_right_click = Some(!window.is_visible().unwrap_or(true));
        f.focused_after_right_click = window.is_focused().ok();
    });

    // 4) Right-click menu pause: state, native menu text and production gate sync.
    crate::tray::handle_menu_id(&handle, &session, crate::tray::MENU_TOGGLE_MONITOR_ID);
    std::thread::sleep(Duration::from_millis(180));
    smoke_set(&facts, |f| {
        f.paused_after_menu = Some(crate::monitor::is_paused());
        f.automatic_checks_blocked = Some(!crate::monitor::automatic_checks_allowed());
        f.menu_text_after_pause = session.toggle_text();
    });

    // 5) Menu resume: state, native menu text and production gate sync back.
    crate::tray::handle_menu_id(&handle, &session, crate::tray::MENU_TOGGLE_MONITOR_ID);
    std::thread::sleep(Duration::from_millis(180));
    smoke_set(&facts, |f| {
        f.resumed_after_menu = Some(!crate::monitor::is_paused());
        f.automatic_checks_allowed = Some(crate::monitor::automatic_checks_allowed());
        f.menu_text_after_resume = session.toggle_text();
    });

    // 6) Still hidden after right click/pause/resume; "显示主窗口" menu item
    // restores and requests focus.
    smoke_set(&facts, |f| {
        f.hidden_before_menu_show = Some(!window.is_visible().unwrap_or(true));
    });
    crate::tray::handle_menu_id(&handle, &session, crate::tray::MENU_SHOW_ID);
    std::thread::sleep(Duration::from_millis(400));
    smoke_set(&facts, |f| {
        f.visible_after_menu_show = window.is_visible().ok();
        f.focus_after_menu_show = window.is_focused().ok();
    });

    // 7) Menu quit: marks quitting and exits through app.exit(0) with cleanup.
    smoke_set(&facts, |f| {
        f.quitting_seen_before_quit = Some(session.is_quitting());
    });
    crate::tray::handle_menu_id(&handle, &session, crate::tray::MENU_QUIT_ID);
    std::thread::sleep(Duration::from_millis(150));
}

/// Fully isolated tray smoke mode: no SQLite, no network, no production
/// schedulers, no single-instance mutex/signaling and no interaction with a
/// running OfferRouter instance. Uses the real Tauri tray/menu/window paths.
pub fn run_tray_smoke(args: &[String]) -> i32 {
    let out_path = args
        .iter()
        .position(|a| a == "--tray-smoke-out")
        .and_then(|i| args.get(i + 1))
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            std::env::temp_dir().join(format!("offerrouter-tray-smoke-{}.json", std::process::id()))
        });
    let fail_tray = args.iter().any(|a| a == "--tray-smoke-fail-tray");
    crate::monitor::set_paused(false);
    let session = Arc::new(crate::tray::TraySession::new());
    let facts = Arc::new(std::sync::Mutex::new(TraySmokeFacts {
        scenario: if fail_tray { "tray_failure" } else { "normal" }.to_string(),
        ..Default::default()
    }));

    // Watchdog so the smoke process can never hang forever.
    {
        let facts_watchdog = facts.clone();
        let out_watchdog = out_path.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(20));
            let value = match facts_watchdog.lock() {
                Ok(guard) => smoke_report_value(&guard, fail_tray, true),
                Err(_) => json!({ "mode": "tray-smoke", "passed": false, "error": "facts lock poisoned" }),
            };
            let _ = write_smoke_report(&out_watchdog, &value);
            eprintln!("[tray-smoke] timed out");
            std::process::exit(2);
        });
    }

    let window_session = session.clone();
    let setup_session = session.clone();
    let setup_facts = facts.clone();
    let builder = tauri::Builder::default()
        .on_window_event(move |window, event| {
            crate::tray::handle_window_event(window, event, &window_session);
        })
        .setup(move |app| {
            let handle = app.handle().clone();
            let title = format!("OfferRouter Tray Smoke {}", std::process::id());
            WebviewWindowBuilder::new(
                &handle,
                crate::tray::MAIN_WINDOW_LABEL,
                WebviewUrl::App("tray-smoke.html".into()),
            )
            .title(title)
            .inner_size(380.0, 220.0)
            .visible(true)
            .build()?;
            let tray_result = if fail_tray {
                Err("SIMULATED_TRAY_CREATION_FAILURE".to_string())
            } else {
                crate::tray::attach_tray(&handle, &setup_session).map_err(|e| e.to_string())
            };
            smoke_set(&setup_facts, |f| match &tray_result {
                Ok(()) => {
                    f.tray_ready_at_setup = setup_session.tray_ready();
                }
                Err(err) => {
                    f.tray_error = Some(err.clone());
                    setup_session.set_tray_ready(false);
                }
            });
            let driver_handle = handle.clone();
            let driver_session = setup_session.clone();
            let driver_facts = setup_facts.clone();
            std::thread::Builder::new()
                .name("offerrouter-tray-smoke-driver".to_string())
                .spawn(move || {
                    smoke_driver(driver_handle, driver_session, driver_facts, fail_tray);
                })
                .map_err(|e| e.to_string())?;
            Ok(())
        });

    let app = match builder.build(app_context()) {
        Ok(app) => app,
        Err(err) => {
            smoke_set(&facts, |f| f.errors.push(format!("tauri build failed: {err}")));
            let value = match facts.lock() {
                Ok(guard) => smoke_report_value(&guard, fail_tray, false),
                Err(_) => json!({ "mode": "tray-smoke", "passed": false, "error": "build failed" }),
            };
            let _ = write_smoke_report(&out_path, &value);
            eprintln!("[tray-smoke] build failed: {err}");
            return 1;
        }
    };

    let run_facts = facts.clone();
    let run_session = session.clone();
    // run_return (not run) so the isolated smoke process can write its report
    // after the event loop exits.
    let _loop_exit_code = app.run_return(move |app_handle, event| match event {
        RunEvent::ExitRequested { code, .. } => {
            run_session.mark_quitting();
            smoke_set(&run_facts, |f| {
                f.exit_requested_seen = true;
                f.exit_code = code;
            });
        }
        RunEvent::Exit => {
            crate::tray::cleanup_for_exit(app_handle, &run_session);
            smoke_set(&run_facts, |f| {
                f.exit_seen = true;
                f.cleanup_called = true;
            });
        }
        _ => {}
    });

    let value = match facts.lock() {
        Ok(guard) => smoke_report_value(&guard, fail_tray, false),
        Err(_) => json!({ "mode": "tray-smoke", "passed": false, "error": "facts lock poisoned" }),
    };
    let passed = value.get("passed").and_then(Value::as_bool).unwrap_or(false);
    write_smoke_report(&out_path, &value).ok();
    println!(
        "[tray-smoke] scenario={} passed={} report={}",
        if fail_tray { "tray_failure" } else { "normal" },
        passed,
        out_path.display()
    );
    if passed { 0 } else { 1 }
}
