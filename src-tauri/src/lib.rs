#![recursion_limit = "256"]

pub mod api;
mod auto_candidate;
mod auto_greet;
pub mod commute;
pub mod db;
mod job_sections;
pub mod ego;
pub mod locale;
pub mod llm;
pub mod matcher;
pub mod platform_sync;
pub mod profiles;
pub mod reply_advisor;
pub mod scoring;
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
    dispatch, find_chrome_executable, run_daily_patrol, sync_boss_chats_once, AppState, EventSink,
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
            state.log_event(&format!("⏰ 触发每日自动巡检 ({now_hhmm})"), "info");
            if let Ok(res) = run_daily_patrol(&state, &json!({})).await {
                let summary = format!(
                    "自动巡检完成: 扫描 {} / 精选 {}",
                    res.get("scanned").and_then(|v| v.as_u64()).unwrap_or(0),
                    res.get("kept").and_then(|v| v.as_u64()).unwrap_or(0)
                );
                let _ = state.db.set_setting("last_daily_check_date", &today);
                let _ = state.db.set_setting("last_daily_check_summary", &summary);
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
    if start <= end {
        now >= start && now <= end
    } else {
        now >= start || now <= end
    }
}

pub fn reply_sync_interval_minutes(raw: &str) -> i64 {
    raw.trim().parse::<i64>().unwrap_or(15).max(5)
}

pub fn reply_sync_due(settings: &std::collections::HashMap<String, String>, now: chrono::DateTime<chrono::Utc>, jitter: f64) -> bool {
    let interval = reply_sync_interval_minutes(
        settings
            .get("reply_sync_interval_min")
            .map(|s| s.as_str())
            .unwrap_or("15"),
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

pub fn spawn_reply_sync_scheduler(state: Arc<AppState>) {
    tauri::async_runtime::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_secs(60));
        loop {
            ticker.tick().await;
            let settings = state.db.get_settings();
            if settings.get("reply_sync_enabled").map(|s| s.as_str()) != Some("true") {
                continue;
            }
            let active_hours = settings
                .get("reply_sync_active_hours")
                .map(|s| s.as_str())
                .unwrap_or("09:00-21:30");
            let now_local = chrono::Local::now();
            let now_time = NaiveTime::from_hms_opt(
                now_local.hour(),
                now_local.minute(),
                now_local.second(),
            )
            .unwrap_or_else(|| NaiveTime::from_hms_opt(0, 0, 0).unwrap());
            if !is_within_reply_active_hours(active_hours, now_time) {
                continue;
            }
            if !slot_is_idle(&state.slots.get_active_summary()) {
                continue;
            }
            let jitter = rand::thread_rng().gen_range(0.85_f64..=1.15_f64);
            if !reply_sync_due(&settings, chrono::Utc::now(), jitter) {
                continue;
            }
            let mode = settings
                .get("reply_sync_mode")
                .map(|s| s.as_str())
                .unwrap_or("incremental");
            let mode = if mode == "full" { "full" } else { "incremental" };
            let pid = state
                .db
                .get_setting("active_profile_id")
                .filter(|s| !s.trim().is_empty())
                .or_else(|| {
                    state
                        .db
                        .get_tracks()
                        .first()
                        .and_then(|t| t.get("profile_id"))
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .map(String::from)
                })
                .unwrap_or_else(|| db::DEFAULT_PROFILE_ID.to_string());
            state.log_event(
                &format!(
                    "⏰ 自动同步岗位回复（{}，账号 {}）",
                    if mode == "full" { "全量" } else { "增量" },
                    pid
                ),
                "info",
            );
            let now = db::now_iso();
            match sync_boss_chats_once(&state, &pid, mode).await {
                Ok(result) if result.get("status").and_then(|v| v.as_str()) == Some("VERIFICATION_REQUIRED") => {
                    let summary = "自动同步触发 Boss 安全验证，已暂停等待人工处理";
                    let _ = state.db.set_setting("last_reply_sync_at", &now);
                    let _ = state.db.set_setting("last_reply_sync_summary", summary);
                    state.emit_event("verify-required", result);
                    state.log_event(summary, "warn");
                }
                Ok(result) => {
                    let summary = format!(
                        "{}：抓取 {} 个会话，新增匹配 {}，更新 {}，新回复事件 {}",
                        if mode == "full" { "全量同步" } else { "增量同步" },
                        result.get("fetchedCount").and_then(|v| v.as_u64()).unwrap_or(0),
                        result.get("syncedCount").and_then(|v| v.as_u64()).unwrap_or(0),
                        result.get("updatedCount").and_then(|v| v.as_u64()).unwrap_or(0),
                        result.get("newEventsCount").and_then(|v| v.as_u64()).unwrap_or(0),
                    );
                    let _ = state.db.set_setting("last_reply_sync_at", &now);
                    let _ = state.db.set_setting("last_reply_sync_summary", &summary);
                    state.emit_event(
                        "state-updated",
                        json!({ "reason": "reply-sync-scheduler", "summary": summary, "mode": mode }),
                    );
                    state.log_event(&summary, "info");
                }
                Err(e) => {
                    let summary = format!("自动同步岗位回复失败：{e}");
                    let _ = state.db.set_setting("last_reply_sync_at", &now);
                    let _ = state.db.set_setting("last_reply_sync_summary", &summary);
                    state.log_event(&summary, "warn");
                }
            }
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
pub fn run() {
    let db = Arc::new(Database::open_default().expect("failed to initialize OfferRouter SQLite DB"));

    let builder = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![api_dispatch])
        .setup(move |app| {
            let handle = app.handle().clone();
            let sink: Arc<dyn EventSink> = Arc::new(TauriEventSink(handle.clone()));
            let state = Arc::new(AppState::new(db.clone(), sink));
            app.manage(state.clone());

            spawn_daily_patrol_scheduler(state.clone());
            spawn_reply_sync_scheduler(state);

            if create_main_window(&handle, None).is_err() {
                let fallback_dir = db.data_dir.join(format!("webview2-fallback-{}", std::process::id()));
                let _ = fs::create_dir_all(&fallback_dir);
                let _ = create_main_window(&handle, Some(fallback_dir));
            }
            Ok(())
        });

    let app = builder
        .build(tauri::generate_context!())
        .expect("error while building OfferRouter Tauri application");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            if let Some(state) = app_handle.try_state::<Arc<AppState>>() {
                state.slots.abort_all();
            }
        }
    });
}
