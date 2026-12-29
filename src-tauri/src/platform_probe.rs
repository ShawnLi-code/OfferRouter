//! Per-platform proactive login probe with single-flight coalescing, 90s
//! cooldown cache and breaker auto-recovery. No browser is launched while a
//! fresh cached result exists or while the same (profile, platform) is running.

use chrono::{DateTime, Utc};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::api::AppState;
use crate::db::{now_iso, Database};

pub const PROBE_PLATFORMS: [&str; 6] = [
    "boss", "zhaopin", "job51", "nowcoder", "liepin", "email163",
];
pub const DEFAULT_COOLDOWN_SECS: u64 = 90;
pub const RECENT_PROBE_SECS: i64 = 900;

pub const STATUS_LOGGED_IN: &str = "LOGGED_IN";
pub const STATUS_NOT_LOGGED_IN: &str = "NOT_LOGGED_IN";
pub const STATUS_VERIFICATION_REQUIRED: &str = "VERIFICATION_REQUIRED";
pub const STATUS_BREAKER_ACTIVE: &str = "BREAKER_ACTIVE";
pub const STATUS_UNKNOWN: &str = "UNKNOWN";

type MockExecutor = Arc<dyn Fn(&str, &[String]) -> Value + Send + Sync>;

#[derive(Debug, Clone)]
struct CacheEntry {
    status: String,
    reason: String,
    url: String,
    checked_at: DateTime<Utc>,
    checked_at_iso: String,
    elapsed_ms: u64,
    batch_elapsed_ms: u64,
    breaker_cleared: bool,
}

struct ProbeState {
    cache: HashMap<(String, String), CacheEntry>,
    inflight: HashMap<(String, String), tokio::sync::watch::Sender<Option<CacheEntry>>>,
    cooldown_override: Option<u64>,
    mock_executor: Option<MockExecutor>,
}

fn probe_state() -> &'static Mutex<ProbeState> {
    static STATE: OnceLock<Mutex<ProbeState>> = OnceLock::new();
    STATE.get_or_init(|| {
        Mutex::new(ProbeState {
            cache: HashMap::new(),
            inflight: HashMap::new(),
            cooldown_override: None,
            mock_executor: None,
        })
    })
}

/// Test hook: inject a synchronous mock executor returning either
/// `{ results: [...] }`, a raw results array, or `{ "<platform>": { status, reason } }`.
pub fn set_mock_executor(executor: Option<MockExecutor>) {
    if let Ok(mut st) = probe_state().lock() {
        st.mock_executor = executor;
    }
}

/// Test hook: override cooldown seconds (0 disables cache hits).
pub fn set_cooldown_secs(secs: Option<u64>) {
    if let Ok(mut st) = probe_state().lock() {
        st.cooldown_override = secs;
    }
}

/// Clear cache and in-flight entries only.
pub fn clear_cache() {
    if let Ok(mut st) = probe_state().lock() {
        st.cache.clear();
        st.inflight.clear();
    }
}

/// Reset cache, in-flight entries, cooldown override and mock executor.
pub fn reset_for_tests() {
    if let Ok(mut st) = probe_state().lock() {
        st.cache.clear();
        st.inflight.clear();
        st.cooldown_override = None;
        st.mock_executor = None;
    }
}

pub fn current_cooldown_secs() -> u64 {
    if let Ok(st) = probe_state().lock() {
        if let Some(secs) = st.cooldown_override {
            return secs;
        }
    }
    for key in [
        "OFFERROUTER_PROBE_COOLDOWN_SECS",
        "OFFERROUTER_PLATFORM_PROBE_COOLDOWN_SECS",
    ] {
        if let Ok(raw) = std::env::var(key) {
            if let Ok(secs) = raw.trim().parse::<u64>() {
                return secs;
            }
        }
    }
    DEFAULT_COOLDOWN_SECS
}

pub fn normalize_probe_status(raw: &str) -> String {
    match raw.trim().to_ascii_uppercase().as_str() {
        "LOGGED_IN" | "OK" | "AUTH_OK" | "LOGIN_OK" => STATUS_LOGGED_IN.to_string(),
        "NOT_LOGGED_IN" | "AUTH_EXPIRED" | "LOGIN_REQUIRED" | "UNAUTHENTICATED" => {
            STATUS_NOT_LOGGED_IN.to_string()
        }
        "VERIFICATION_REQUIRED" | "CAPTCHA" | "RISK" | "SECURITY_VERIFICATION" => {
            STATUS_VERIFICATION_REQUIRED.to_string()
        }
        "BREAKER_ACTIVE" | "BREAKER" => STATUS_BREAKER_ACTIVE.to_string(),
        _ => STATUS_UNKNOWN.to_string(),
    }
}

fn platform_breaker_state(db: &Database, profile: &str, platform: &str) -> (bool, String) {
    let states = db.get_platform_sync_states_for_profile(profile);
    states
        .iter()
        .find(|s| s.get("platform").and_then(Value::as_str) == Some(platform))
        .map(|s| {
            (
                s.get("breaker_active").and_then(Value::as_bool).unwrap_or(false),
                s.get("breaker_reason")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
            )
        })
        .unwrap_or((false, String::new()))
}

fn cooldown_remaining(entry: &CacheEntry, cooldown: u64) -> u64 {
    if cooldown == 0 {
        return 0;
    }
    let elapsed_ms = Utc::now()
        .signed_duration_since(entry.checked_at)
        .num_milliseconds();
    if elapsed_ms <= 0 {
        return cooldown;
    }
    let total_ms = (cooldown as i64).saturating_mul(1000);
    if elapsed_ms >= total_ms {
        0
    } else {
        (((total_ms - elapsed_ms) as f64) / 1000.0).ceil() as u64
    }
}

fn cached_hit(entry: &CacheEntry, cooldown: u64) -> bool {
    if cooldown == 0 {
        return false;
    }
    let elapsed_ms = Utc::now()
        .signed_duration_since(entry.checked_at)
        .num_milliseconds();
    elapsed_ms >= 0 && elapsed_ms < (cooldown as i64).saturating_mul(1000)
}

fn result_from_cache(entry: &CacheEntry, platform: &str, cached: bool, coalesced: bool, cooldown: u64) -> Value {
    json!({
        "platform": platform,
        "status": entry.status,
        "reason": entry.reason,
        "url": entry.url,
        "checkedAt": entry.checked_at_iso,
        "elapsedMs": entry.elapsed_ms,
        "cached": cached,
        "coalesced": coalesced,
        "cooldownRemainingSec": cooldown_remaining(entry, cooldown),
        "breakerCleared": !cached && entry.breaker_cleared,
    })
}

fn extract_rows(value: &Value, platforms: &[String]) -> Vec<Value> {
    if let Some(arr) = value.as_array() {
        return arr.clone();
    }
    if let Some(arr) = value.get("results").and_then(Value::as_array) {
        return arr.clone();
    }
    if let Some(arr) = value.get("platforms").and_then(Value::as_array) {
        if arr.iter().any(|v| v.is_object() && v.get("platform").is_some()) {
            return arr.clone();
        }
    }
    if let Some(obj) = value.as_object() {
        let mut rows = Vec::new();
        for (k, v) in obj {
            if !platforms.iter().any(|p| p == k) {
                continue;
            }
            if let Some(status) = v.as_str() {
                rows.push(json!({ "platform": k, "status": status, "reason": "" }));
            } else if v.is_object() {
                let mut row = v.clone();
                row["platform"] = json!(k);
                rows.push(row);
            }
        }
        return rows;
    }
    Vec::new()
}

fn resolve_probe_script() -> Result<String, String> {
    if let Ok(explicit) = std::env::var("OFFERROUTER_PROBE_SCRIPT") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            let path = PathBuf::from(trimmed);
            return std::fs::read_to_string(&path).map_err(|e| {
                format!("OFFERROUTER_PROBE_SCRIPT 读取失败（{}）：{e}", path.display())
            });
        }
    }
    Ok(include_str!("../ego_scripts/probe_platforms.js").to_owned())
}

fn env_mock_payload() -> Option<Value> {
    for key in [
        "OFFERROUTER_PROBE_MOCK_JSON",
        "OFFERROUTER_PROBE_MOCK",
        "OFFERROUTER_PLATFORM_PROBE_MOCK",
        "OFFERROUTER_PROBE_MOCK_RESULTS",
    ] {
        if let Ok(raw) = std::env::var(key) {
            if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                return Some(v);
            }
        }
    }
    for key in ["OFFERROUTER_PROBE_MOCK_FILE", "OFFERROUTER_PROBE_MOCK_JSON_FILE"] {
        if let Ok(path) = std::env::var(key) {
            if let Ok(raw) = std::fs::read_to_string(path.trim()) {
                if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                    return Some(v);
                }
            }
        }
    }
    None
}

async fn execute_probe(state: &AppState, profile: &str, platforms: &[String]) -> Result<Value, String> {
    let mock_exec = probe_state()
        .lock()
        .ok()
        .and_then(|st| st.mock_executor.clone());
    if let Some(exec) = mock_exec {
        if let Ok(delay) = std::env::var("OFFERROUTER_PROBE_MOCK_DELAY_MS") {
            if let Ok(ms) = delay.trim().parse::<u64>() {
                if ms > 0 {
                    tokio::time::sleep(Duration::from_millis(ms.min(5000))).await;
                }
            }
        }
        return Ok(exec(profile, platforms));
    }
    if let Some(payload) = env_mock_payload() {
        if let Ok(delay) = std::env::var("OFFERROUTER_PROBE_MOCK_DELAY_MS") {
            if let Ok(ms) = delay.trim().parse::<u64>() {
                if ms > 0 {
                    tokio::time::sleep(Duration::from_millis(ms.min(5000))).await;
                }
            }
        }
        return Ok(payload);
    }

    let script = resolve_probe_script()?;
    let settings = state.db.get_settings();
    let custom_bin = settings
        .get("ego_browser_path")
        .map(|s| s.as_str())
        .unwrap_or("");
    let (combined, timed_out, aborted) = crate::ego::run_ego_script_in_slot(
        &state.slots,
        &format!("probe:{profile}"),
        &format!("逐平台登录探测 ({profile})"),
        "INTERACTIVE",
        custom_bin,
        &script,
        json!({
            "profileId": profile,
            "platforms": platforms,
        }),
        90,
        |_| {},
    )
    .await?;
    if timed_out {
        return Err("登录探测超时".to_string());
    }
    if aborted {
        return Err("登录探测已取消".to_string());
    }
    let parsed = crate::ego::parse_marked_json(&combined)?;
    if parsed["profileId"].as_str().is_some_and(|id| id != profile) {
        return Err("登录探测返回账号与请求不一致".into());
    }
    if parsed.get("ok").and_then(Value::as_bool) == Some(false) {
        return Err(parsed
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("登录探测返回失败")
            .to_string());
    }
    Ok(parsed)
}

fn finalize_one(
    db: &Database,
    profile: &str,
    platform: &str,
    row: Option<&Value>,
    exec_error: Option<&str>,
    batch_elapsed_ms: u64,
) -> CacheEntry {
    let checked_at = Utc::now();
    let checked_iso = row
        .and_then(|r| r.get("checkedAt"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(now_iso);
    let (breaker_active, breaker_reason) = platform_breaker_state(db, profile, platform);
    let (mut status, mut reason, url) = match row {
        Some(r) => (
            normalize_probe_status(r.get("status").and_then(Value::as_str).unwrap_or("")),
            r.get("reason").and_then(Value::as_str).unwrap_or("").trim().to_string(),
            r.get("url").and_then(Value::as_str).unwrap_or("").trim().to_string(),
        ),
        None => {
            if breaker_active {
                (
                    STATUS_BREAKER_ACTIVE.to_string(),
                    if breaker_reason.is_empty() {
                        exec_error
                            .map(str::to_string)
                            .unwrap_or_else(|| "平台当日防封熔断生效中".to_string())
                    } else {
                        breaker_reason.clone()
                    },
                    String::new(),
                )
            } else if let Some(err) = exec_error {
                (STATUS_UNKNOWN.to_string(), err.to_string(), String::new())
            } else {
                (STATUS_UNKNOWN.to_string(), "探测脚本未返回该平台结果".to_string(), String::new())
            }
        }
    };
    if status == STATUS_UNKNOWN && reason.is_empty() && exec_error.is_none() {
        reason = "探测结果不明确".to_string();
    }
    if status == STATUS_BREAKER_ACTIVE && reason.is_empty() {
        reason = if breaker_reason.is_empty() {
            "平台当日防封熔断生效中".to_string()
        } else {
            breaker_reason.clone()
        };
    }

    let mut breaker_cleared = false;
    if status == STATUS_LOGGED_IN {
        // Only a real-time LOGGED_IN result clears the breaker.
        let cleared = db.update_platform_sync_state_for(
            profile,
            platform,
            &json!({
                "status": "OK",
                "breaker_date": "",
                "breaker_reason": "",
                "last_ok_at": now_iso(),
            }),
        );
        breaker_cleared = breaker_active && cleared.is_ok();
        if platform == "boss" {
            breaker_cleared |= db.get_tracks().iter().any(|t| {
                t["profile_id"] == profile && t["breaker_active"] == true
            });
            db.clear_track_breaker(Some(profile));
        }
        if reason.is_empty() {
            reason = "登录态有效".to_string();
        }
    } else if breaker_active && reason.is_empty() {
        reason = breaker_reason;
    }
    // Keep the original script status/reason for non-LOGGED_IN outcomes.
    if status != STATUS_LOGGED_IN && status != STATUS_BREAKER_ACTIVE {
        let _ = &mut status;
    }
    CacheEntry {
        status,
        reason,
        url,
        checked_at,
        checked_at_iso: checked_iso,
        elapsed_ms: row.and_then(|r| r["elapsedMs"].as_u64()).unwrap_or(0),
        batch_elapsed_ms,
        breaker_cleared,
    }
}

/// Probe requested platforms for one profile. Cache hits return immediately;
/// concurrent probes of the same (profile, platform) share one execution.
pub async fn probe_platforms(
    state: &AppState,
    profile_id: &str,
    platforms: &[String],
    _force: bool,
) -> Value {
    let profile = if profile_id.trim().is_empty() {
        state.db.active_profile_id()
    } else {
        profile_id.trim().to_string()
    };
    let cooldown = current_cooldown_secs();
    let mut results: HashMap<String, Value> = HashMap::new();
    let mut waiters = Vec::new();
    let mut need: Vec<String> = Vec::new();
    let mut senders = HashMap::new();
    let mut cached_elapsed_ms = 0;
    let mut live_elapsed_ms = None;

    {
        let mut st = match probe_state().lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        for p in platforms {
            let key = (profile.clone(), p.clone());
            if let Some(entry) = st.cache.get(&key) {
                if cached_hit(entry, cooldown) {
                    cached_elapsed_ms = cached_elapsed_ms.max(entry.batch_elapsed_ms);
                    results.insert(p.clone(), result_from_cache(entry, p, true, false, cooldown));
                    continue;
                }
            }
            if let Some(tx) = st.inflight.get(&key) {
                waiters.push((p.clone(), tx.subscribe()));
                continue;
            }
            need.push(p.clone());
        }
        for p in &need {
            let key = (profile.clone(), p.clone());
            let (tx, _rx) = tokio::sync::watch::channel(None);
            st.inflight.insert(key, tx.clone());
            senders.insert(p.clone(), tx);
        }
    }

    let waiter_futs = waiters.into_iter().map(|(p, mut rx)| async move {
        loop {
            if rx.borrow().clone().is_some() {
                break;
            }
            if rx.changed().await.is_err() {
                break;
            }
        }
        let val = rx.borrow().clone();
        (p, val)
    });

    let leader_fut = async {
        if need.is_empty() {
            return;
        }
        let started = Instant::now();
        let (payload, err) = match execute_probe(state, &profile, &need).await {
            Ok(payload) => (payload, None),
            Err(e) => (Value::Null, Some(e)),
        };
        let rows = extract_rows(&payload, &need);
        let batch_elapsed_ms = payload.get("elapsedMs").and_then(Value::as_u64)
            .unwrap_or_else(|| started.elapsed().as_millis() as u64);
        live_elapsed_ms = Some(batch_elapsed_ms);
        for p in &need {
            let row = rows.iter().find(|r| {
                r.get("platform")
                    .and_then(Value::as_str)
                    .is_some_and(|v| v.eq_ignore_ascii_case(p))
            });
            let entry = finalize_one(&state.db, &profile, p, row, err.as_deref(), batch_elapsed_ms);
            let cooldown_now = current_cooldown_secs();
            let result_json = result_from_cache(&entry, p, false, false, cooldown_now);
            if let Ok(mut st) = probe_state().lock() {
                if let Some(tx) = senders.remove(p) {
                    let _ = tx.send(Some(entry.clone()));
                }
                st.cache.insert((profile.clone(), p.clone()), entry);
                st.inflight.remove(&(profile.clone(), p.clone()));
            }
            results.insert(p.clone(), result_json);
        }
        // If need was empty no inflight cleanup required.
        if let Ok(mut st) = probe_state().lock() {
            for p in &need {
                st.inflight.remove(&(profile.clone(), p.clone()));
            }
        }
    };

    let waiters_fut = futures_util::future::join_all(waiter_futs);
    let ((), waiter_results) = futures_util::future::join(leader_fut, waiters_fut).await;
    for (p, val) in waiter_results {
        let item = if let Some(entry) = val {
            live_elapsed_ms = live_elapsed_ms.max(Some(entry.batch_elapsed_ms));
            result_from_cache(&entry, &p, false, true, current_cooldown_secs())
        } else {
            json!({
                "platform": p,
                "status": STATUS_UNKNOWN,
                "reason": "等待并发探测结果超时",
                "url": "",
                "checkedAt": now_iso(),
                "elapsedMs": 0,
                "cached": false,
                "coalesced": true,
                "cooldownRemainingSec": 0,
                "breakerCleared": false,
            })
        };
        results.insert(p, item);
    }

    let ordered: Vec<Value> = platforms
        .iter()
        .filter_map(|p| results.remove(p))
        .collect();
    let all_cached = !ordered.is_empty()
        && ordered
            .iter()
            .all(|r| r.get("cached").and_then(Value::as_bool) == Some(true));
    let any_coalesced = ordered
        .iter()
        .any(|r| r.get("coalesced").and_then(Value::as_bool) == Some(true));
    let any_cleared = ordered
        .iter()
        .any(|r| r.get("breakerCleared").and_then(Value::as_bool) == Some(true));
    let max_remaining = ordered
        .iter()
        .filter_map(|r| r.get("cooldownRemainingSec").and_then(Value::as_u64))
        .max()
        .unwrap_or(0);
    json!({
        "ok": true,
        "profileId": profile,
        "results": ordered,
        "parallel": true,
        // Preserve script timings, including on replay. Never sum concurrent batches.
        "elapsedMs": live_elapsed_ms.unwrap_or(cached_elapsed_ms),
        "cached": all_cached,
        "coalesced": any_coalesced,
        "cooldownRemainingSec": max_remaining,
        "breakerCleared": any_cleared,
    })
}

fn recent_cache_entry(profile: &str, platform: &str) -> Option<CacheEntry> {
    let st = probe_state().lock().ok()?;
    let entry = st.cache.get(&(profile.to_string(), platform.to_string()))?;
    let age = Utc::now()
        .signed_duration_since(entry.checked_at)
        .num_seconds();
    if age >= 0 && age <= RECENT_PROBE_SECS {
        Some(entry.clone())
    } else {
        None
    }
}

/// Add login_status / last_probe_at / probe_cooldown_remaining_sec / probe_reason
/// to a platform status row for GET /api/onboarding/status.
pub fn decorate_platform_status(row: &mut Value) {
    let platform = row.get("platform").and_then(Value::as_str).unwrap_or("").to_string();
    let profile = row
        .get("profile_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("")
        .to_string();
    let profile = if profile.is_empty() {
        row.get("profile_id").and_then(Value::as_str).unwrap_or("").to_string()
    } else {
        profile
    };
    let breaker_active = row.get("breaker_active").and_then(Value::as_bool).unwrap_or(false);
    let breaker_reason = row
        .get("breaker_reason")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let status_raw = row.get("status").and_then(Value::as_str).unwrap_or("");
    if let Some(entry) = recent_cache_entry(&profile, &platform) {
        let cooldown = current_cooldown_secs();
        row["login_status"] = json!(entry.status);
        row["last_probe_at"] = json!(entry.checked_at_iso);
        row["probe_cooldown_remaining_sec"] = json!(cooldown_remaining(&entry, cooldown));
        row["probe_reason"] = json!(entry.reason);
        return;
    }
    let (login_status, reason) = if breaker_active {
        (
            STATUS_BREAKER_ACTIVE,
            if breaker_reason.is_empty() {
                "平台当日防封熔断生效中".to_string()
            } else {
                breaker_reason
            },
        )
    } else if status_raw.eq_ignore_ascii_case("OK") {
        (STATUS_LOGGED_IN, String::new())
    } else {
        (
            STATUS_UNKNOWN,
            if status_raw.is_empty() || status_raw.eq_ignore_ascii_case("IDLE") {
                "尚未进行登录探测".to_string()
            } else {
                format!("平台状态：{status_raw}")
            },
        )
    };
    row["login_status"] = json!(login_status);
    row["last_probe_at"] = json!("");
    row["probe_cooldown_remaining_sec"] = json!(0);
    row["probe_reason"] = json!(reason);
}

/// Parse optional request body platforms list; defaults to all 6 channels.
pub fn normalize_requested_platforms(raw: Option<&Value>) -> Vec<String> {
    let mut out = Vec::new();
    let names: Vec<&str> = match raw {
        Some(Value::Array(items)) => items.iter().filter_map(Value::as_str).collect(),
        Some(Value::String(s)) => s.split(|c: char| c.is_whitespace() || ",，;；".contains(c)).collect(),
        _ => Vec::new(),
    };
    for name in names {
        let name = name.trim().to_lowercase();
        let norm = crate::platform_sync::normalize_platform(&name);
        // normalize_platform historically defaults unknown identifiers to Boss.
        if norm == "boss" && !matches!(name.as_str(), "boss" | "boss直聘" | "zhipin") {
            continue;
        }
        if PROBE_PLATFORMS.contains(&norm.as_str()) && !out.contains(&norm) {
            out.push(norm);
        }
    }
    if out.is_empty() {
        out = PROBE_PLATFORMS.iter().map(|s| s.to_string()).collect();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::process::{Command, Stdio};

    #[test]
    fn embedded_probe_runs_against_offline_page_and_returns_six_marked_rows() {
        assert_eq!(normalize_requested_platforms(Some(&json!("mail163, 51；163mail"))),
            ["email163", "job51"]);
        let names = normalize_requested_platforms(None);
        let args = json!({"profileId":"虚构账号", "platforms":names});
        let wrapped = crate::ego::wrap_ego_script(include_str!("../ego_scripts/probe_platforms.js"), &args);
        let mut node = Command::new("node").arg("-").stdin(Stdio::piped())
            .stdout(Stdio::piped()).spawn().unwrap();
        let mut input = node.stdin.take().unwrap();
        input.write_all(r#"
            async function taskSpace(_, {profileId}) {
              if (profileId !== "虚构账号") throw Error("profileId");
              const newPage = async () => {
                let url;
                return { goto:async target=>{url=target}, evaluate:async(_, platform)=>({
                  url, signals:{workspace:platform !== "email163", loginForm:platform === "email163"}
                }) };
              };
              return { pages:async()=>[await newPage()], newPage, finish:async()=>{} };
            }
        "#.as_bytes()).unwrap();
        input.write_all(wrapped.as_bytes()).unwrap();
        drop(input);
        let output = node.wait_with_output().unwrap();
        assert!(output.status.success());
        let result = crate::ego::parse_marked_json(&String::from_utf8(output.stdout).unwrap()).unwrap();
        assert_eq!(result["profileId"], args["profileId"]);
        assert_eq!(result["parallel"], true);
        assert!(result["elapsedMs"].is_u64());
        let rows = extract_rows(&result, &names);
        assert_eq!(rows.len(), 6);
        for (row, name) in rows.iter().zip(PROBE_PLATFORMS) {
            assert_eq!(row["platform"], name);
            assert!(row["elapsedMs"].is_u64());
            assert_eq!(row["status"], if name == "email163" { "NOT_LOGGED_IN" } else { "LOGGED_IN" }, "{name}: {row}");
        }
    }
}
