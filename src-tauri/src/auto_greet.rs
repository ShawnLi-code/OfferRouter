//! 桌面端本轮自动首招呼编排。
//!
//! 规则：
//! - 全进程单实例（RAII，`Run` drop 释放）。
//! - 只处理本轮新插入的 DB 岗位行；按已绑定账号串行。
//! - 与手动 deliver 共用跨 await 发送锁，并按岗位/公司/HR 哈希做占用与历史防重。
//! - probe -> gate manualCheck -> draft -> 重读 DB 核历史/状态 -> manualReserve -> PENDING 记录 -> send -> receipt。
//! - 仅脚本核实 SENT 后事务写入岗位已沟通与 delivery_logs 真实原文/时间；未确认回执写 UNKNOWN 锁停，不伪造送达。
//! - 任何异常停止；不发送附件、不回退、不重发。
//! - gate 脚本通过环境变量/程序目录/仓库相对路径动态解析，不再硬编码旧目录。

use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::AtomicUsize;
use std::sync::{Mutex, OnceLock};

use serde_json::{json, Value};
use tokio::io::AsyncWriteExt;

use crate::api::AppState;
#[path="auto_apply.rs"]
mod auto_apply;

const NODE_EXE: &str = "node";
pub(crate) const AUTO_GREET_JS: &str = include_str!("../ego_scripts/auto_greet.js");
#[cfg(test)]
const PROFILE_ID: &str = crate::db::DEFAULT_PROFILE_ID;
const EGO_KIND: &str = "INTERACTIVE";

const PROBE_TIMEOUT_SECS: u64 = 90;
const SEND_TIMEOUT_SECS: u64 = 90;
const MAX_COOLDOWN_SECS: u64 = 180;
const MAX_COOLDOWN_BUDGET_SECS: u64 = 200;
const MAX_LOGS: usize = 500;
const MAX_CONSECUTIVE_DRAFT_FAILURES: usize = 2;
const MAX_CONSECUTIVE_PROBE_FAILURES: usize = 2;

fn script_explicit_env(name: &str) -> Option<&'static str> {
    match name {
        "offer-gate.mjs" => Some("OFFERROUTER_GATE_SCRIPT"),
        "offer-copy.mjs" => Some("OFFERROUTER_OFFER_COPY_SCRIPT"),
        _ => None,
    }
}

fn add_candidate(list: &mut Vec<PathBuf>, candidate: PathBuf) {
    if !candidate.as_os_str().is_empty() && !list.contains(&candidate) {
        list.push(candidate);
    }
}

fn resolve_script_path_from(
    name: &str,
    explicit: Option<&str>,
    script_dir: Option<&str>,
    repo_root: Option<&str>,
    current_exe: Option<&Path>,
    current_dir: Option<&Path>,
    manifest_dir: &Path,
) -> Result<PathBuf, String> {
    if name.is_empty() || name.contains('/') || name.contains('\\') || name.contains("..") {
        return Err("脚本名不合法".to_string());
    }
    if let Some(raw) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        let path = PathBuf::from(raw);
        if path.is_file() {
            return Ok(path);
        }
        let env_name = script_explicit_env(name).unwrap_or("OFFERROUTER_SCRIPT_DIR");
        return Err(format!(
            "{env_name} 指向的脚本不存在：{}",
            path.display()
        ));
    }
    let mut tried: Vec<PathBuf> = Vec::new();
    if let Some(dir) = script_dir.map(str::trim).filter(|s| !s.is_empty()) {
        add_candidate(&mut tried, PathBuf::from(dir).join(name));
    }
    if let Some(root) = repo_root.map(str::trim).filter(|s| !s.is_empty()) {
        let root = PathBuf::from(root);
        add_candidate(&mut tried, root.join("scripts").join(name));
        add_candidate(&mut tried, root.join("resources").join("scripts").join(name));
    }
    if let Some(exe) = current_exe {
        if let Some(dir) = exe.parent() {
            for ancestor in dir.ancestors().take(6) {
                add_candidate(&mut tried, ancestor.join("scripts").join(name));
                add_candidate(&mut tried, ancestor.join("resources").join("scripts").join(name));
                add_candidate(&mut tried, ancestor.join("Resources").join("scripts").join(name));
                add_candidate(&mut tried, ancestor.join("resources").join(name));
                add_candidate(&mut tried, ancestor.join("Resources").join(name));
                add_candidate(&mut tried, ancestor.join(name));
            }
        }
    }
    if let Some(dir) = current_dir {
        for ancestor in dir.ancestors().take(6) {
            add_candidate(&mut tried, ancestor.join("scripts").join(name));
            add_candidate(&mut tried, ancestor.join("resources").join("scripts").join(name));
            add_candidate(&mut tried, ancestor.join("Resources").join("scripts").join(name));
            add_candidate(&mut tried, ancestor.join(name));
        }
    }
    if let Some(root) = manifest_dir.parent() {
        add_candidate(&mut tried, root.join("scripts").join(name));
        add_candidate(&mut tried, root.join("resources").join("scripts").join(name));
    }
    add_candidate(&mut tried, manifest_dir.join("scripts").join(name));
    add_candidate(&mut tried, manifest_dir.join("resources").join("scripts").join(name));

    if let Some(found) = tried.iter().find(|candidate| candidate.is_file()) {
        return Ok(found.clone());
    }
    let env_name = script_explicit_env(name).unwrap_or("OFFERROUTER_SCRIPT_DIR");
    let checked = tried
        .iter()
        .take(12)
        .map(|p| p.display().to_string())
        .collect::<Vec<_>>()
        .join("; ");
    Err(format!(
        "未找到 {name}。请设置 {env_name} / OFFERROUTER_SCRIPT_DIR / OFFERROUTER_REPO_ROOT，或确保 scripts/{name} 位于程序目录或仓库根目录。已检查：{checked}"
    ))
}

fn resolve_script_path(name: &str) -> Result<PathBuf, String> {
    let explicit = script_explicit_env(name).and_then(|key| std::env::var(key).ok());
    let script_dir = std::env::var("OFFERROUTER_SCRIPT_DIR").ok();
    let repo_root = std::env::var("OFFERROUTER_REPO_ROOT").ok();
    let current_exe = std::env::current_exe().ok();
    let current_dir = std::env::current_dir().ok();
    resolve_script_path_from(
        name,
        explicit.as_deref(),
        script_dir.as_deref(),
        repo_root.as_deref(),
        current_exe.as_deref(),
        current_dir.as_deref(),
        Path::new(env!("CARGO_MANIFEST_DIR")),
    )
}
const WORK_FIELDS: [&str; 8] = [
    "url",
    "jobId",
    "accountId",
    "company",
    "title",
    "city",
    "jd",
    "salary",
];

struct GlobalState {
    results: Value,
    running: bool,
    stopped: bool,
    logs: Vec<String>,
    run_id: String,
    stop_file: PathBuf,
    sent_count: usize,
    zero_reason: String,
    max_sends: Option<usize>,
    outcomes: Vec<Value>,
}

impl Default for GlobalState {
    fn default() -> Self {
        Self {
            results:json!({}),
            running: false,
            stopped: false,
            logs: Vec::new(),
            run_id: String::new(),
            stop_file: PathBuf::new(),
            sent_count: 0,
            zero_reason: String::new(),
            max_sends: None,
            outcomes: Vec::new(),
        }
    }
}

fn global() -> &'static Mutex<GlobalState> {
    static GLOBAL: OnceLock<Mutex<GlobalState>> = OnceLock::new();
    GLOBAL.get_or_init(|| Mutex::new(GlobalState::default()))
}

/// 手动 deliver 与自动首招呼共用的跨 await 发送锁。
static DELIVERY_ASYNC_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// 获取共享发送锁；必须跨完整发送与回写流程持有，避免手动/自动并发。
pub async fn acquire_delivery_lock() -> tokio::sync::MutexGuard<'static, ()> {
    DELIVERY_ASYNC_LOCK.lock().await
}

#[derive(Clone)]
struct ClaimEntry {
    token: u64,
    job_id: i64,
    company_key: String,
    hr_key: String,
    mode: &'static str,
}

struct ClaimRegistry {
    next_token: u64,
    entries: Vec<ClaimEntry>,
}

fn claims() -> &'static Mutex<ClaimRegistry> {
    static CLAIMS: OnceLock<Mutex<ClaimRegistry>> = OnceLock::new();
    CLAIMS.get_or_init(|| {
        Mutex::new(ClaimRegistry {
            next_token: 0,
            entries: Vec::new(),
        })
    })
}

fn company_key(company: &str) -> String {
    let norm = crate::db::normalize_company_name(company);
    if norm.is_empty() {
        company.trim().to_lowercase()
    } else {
        norm
    }
}

/// HR 标识只以 SHA-256 哈希进入占用表、去重查询与日志证明字段。
pub fn hr_key_hash(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(trimmed.as_bytes());
    hasher.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

fn claim_conflict_message(mode: &str, scope: &str) -> String {
    let holder = if mode == "auto" {
        "自动首招呼流程"
    } else {
        "手动发送流程"
    };
    match scope {
        "job" => format!("本岗正由{holder}占用，已阻止重复发送"),
        "hr" => format!("该 HR 正由{holder}占用，已阻止重复发送"),
        _ => format!("该公司正由{holder}占用，已阻止重复发送"),
    }
}

/// 进程内按岗位/公司/HR 哈希占位；drop 自动释放。
#[derive(Debug)]
pub struct DeliveryClaim {
    token: u64,
}

impl DeliveryClaim {
    pub fn bind_hr_key(&mut self, hr_key: &str) -> Result<(), String> {
        let hr = hr_key.trim();
        if hr.is_empty() {
            return Ok(());
        }
        let mut reg = claims()
            .lock()
            .map_err(|_| "首招呼占用锁异常".to_string())?;
        if let Some(other) = reg.entries.iter().find(|c| {
            c.token != self.token && !c.hr_key.is_empty() && c.hr_key == hr
        }) {
            return Err(claim_conflict_message(other.mode, "hr"));
        }
        let Some(me) = reg.entries.iter_mut().find(|c| c.token == self.token) else {
            return Err("首招呼占用已释放".into());
        };
        me.hr_key = hr.to_string();
        Ok(())
    }
}

impl Drop for DeliveryClaim {
    fn drop(&mut self) {
        if let Ok(mut reg) = claims().lock() {
            reg.entries.retain(|c| c.token != self.token);
        }
    }
}

/// 尝试占用岗位/公司/HR；相同对象已有手动或自动发送在进行时立即拒绝。
pub fn try_claim_delivery(
    job_id: i64,
    company: &str,
    hr_key: &str,
    mode: &'static str,
) -> Result<DeliveryClaim, String> {
    let ck = company_key(company);
    let hr = hr_key.trim().to_string();
    let mut reg = claims()
        .lock()
        .map_err(|_| "首招呼占用锁异常".to_string())?;
    if let Some(other) = reg.entries.iter().find(|c| {
        (job_id > 0 && c.job_id == job_id)
            || (!ck.is_empty() && c.company_key == ck)
            || (!hr.is_empty() && !c.hr_key.is_empty() && c.hr_key == hr)
    }) {
        let scope = if job_id > 0 && other.job_id == job_id {
            "job"
        } else if !ck.is_empty() && other.company_key == ck {
            "company"
        } else {
            "hr"
        };
        return Err(claim_conflict_message(other.mode, scope));
    }
    reg.next_token = reg.next_token.wrapping_add(1).max(1);
    let token = reg.next_token;
    reg.entries.push(ClaimEntry {
        token,
        job_id,
        company_key: ck,
        hr_key: hr,
        mode,
    });
    Ok(DeliveryClaim { token })
}

fn now_iso_ms() -> String {
    use chrono::SecondsFormat;
    chrono::Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn write_stop_file(path: &Path, reason: &str) {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = std::fs::write(path, reason);
}

/// 本轮启动时绑定的当前上传图片简历内容及其私有临时快照。
#[derive(Clone)]
struct RunImageBinding {
    bytes: Vec<u8>,
    digest: String,
    ext: &'static str,
    snapshot_path: PathBuf,
    snapshot_dir: PathBuf,
}

/// 桌面本轮首招呼运行句柄；drop 释放单实例。
pub struct Run {
    profile_id: String,
    shared:Option<PathBuf>,
    run_id: String,
    search_at: String,
    stop_file: PathBuf,
    ticket: Mutex<Option<String>>,
    one_attempt_spent: std::sync::atomic::AtomicBool,
    consecutive_draft_failures: AtomicUsize,
    consecutive_probe_failures: AtomicUsize,
    max_sends: Option<usize>,
    image_first: bool,
    image: Option<RunImageBinding>,
    patrol_run_id: Mutex<Option<i64>>,
}

pub(crate) fn shared_status(state: &AppState, cancel: bool) -> Value {
    if state.is_desktop_mode() || status()["running"] == true {
        return if cancel { stop() } else { status() };
    }
    let path = state.db.data_dir.join("auto-greet-status.json");
    let mut result = fs::read(path)
        .ok()
        .and_then(|s| serde_json::from_slice::<Value>(&s).ok())
        .unwrap_or_else(status);
    if cancel && result["running"] == true {
        let id = result["runId"].as_str().unwrap_or("");
        if !id.is_empty() && id.len() < 50 && id.bytes().all(|b| b.is_ascii_digit() || b == b'-') {
            let flag = std::env::temp_dir().join(format!("offerrouter-auto-greet-stop-{id}.flag"));
            write_stop_file(&flag, "stopped");
            result["stopped"] = json!(flag.exists());
        }
    }
    result
}

pub(crate) fn trip_platform(state: &AppState, platform: &str, code: &str) {
    let today = crate::db::today_date_str();
    let _ = state.db.update_platform_sync_state(
        platform,
        &json!({"breaker_date":today,
        "breaker_reason":format!("{platform} {code}，请在外部浏览器核实后解除熔断"),"status":code}),
    );
    let mut event = json!({"platform":platform,"event_type":"BREAKER_TRIPPED","dedup_key":format!("breaker:{platform}:{today}:{code}"),
        "summary":format!("{platform} {code}，请人工检查登录和验证"),"payload":{"status":code}});
    if let Ok(Some(id)) = state.db.insert_sync_event_with_id(&event) {
        event["id"] = json!(id);
        if state.is_desktop_mode() {
            crate::email_summary::trigger_after_sync(state.db.clone(), &[event]);
        }
    }
}

impl Run {
    pub(crate) fn set_patrol_run_id(&self, run_id: i64) {
        if let Ok(mut slot) = self.patrol_run_id.lock() {
            *slot = Some(run_id);
        }
    }

    fn patrol_run_id(&self) -> Option<i64> {
        self.patrol_run_id.lock().ok().and_then(|v| *v)
    }

    pub(crate) fn record_outcome(&self, job_id: i64, code: &str, reason: &str) {
        if job_id <= 0 {
            return;
        }
        if let Ok(mut g) = global().lock() {
            if g.run_id == self.run_id {
                let entry = json!({
                    "job_id": job_id,
                    "outcome_code": code,
                    "reason_text": reason.trim(),
                    "evidence": { "source": "auto_greet" },
                });
                if let Some(existing) = g
                    .outcomes
                    .iter_mut()
                    .find(|v| v.get("job_id").and_then(Value::as_i64) == Some(job_id))
                {
                    *existing = entry;
                } else {
                    g.outcomes.push(entry);
                }
            }
        }
    }

    fn has_outcome(&self, job_id: i64) -> bool {
        global()
            .lock()
            .ok()
            .filter(|g| g.run_id == self.run_id)
            .is_some_and(|g| {
                g.outcomes
                    .iter()
                    .any(|v| v.get("job_id").and_then(Value::as_i64) == Some(job_id))
            })
    }

    pub(crate) fn outcomes(&self) -> Vec<Value> {
        global()
            .lock()
            .ok()
            .filter(|g| g.run_id == self.run_id)
            .map(|g| g.outcomes.clone())
            .unwrap_or_default()
    }

    fn publish(&self) {
        if let Some(path) = &self.shared {
            let mut snapshot = status();
            snapshot.as_object_mut().unwrap().remove("logs");
            snapshot["runId"] = json!(self.run_id);
            let tmp = path.with_extension("tmp");
            if fs::write(&tmp, snapshot.to_string()).is_ok() {
                let _ = fs::rename(tmp, path);
            }
        }
    }

    pub(crate) fn record(&self, platform: &str, code: &str, id: i64, space: &str) {
        if let Ok(mut g) = global().lock() {
            let stats = &mut g.results[platform];
            if stats.is_null() {
                *stats = json!({"counts":{},"receipts":[]});
            }
            let recovery = match code {
                "VERIFICATION_REQUIRED" | "AUTH_EXPIRED" | "LIMIT" | "SKIPPED_BREAKER" => {
                    json!({"action":"open_external",
                    "url":crate::platform_sync::platform_native_meta().as_array().unwrap().iter().find(|p|p["platform"]==platform).map(|p|&p["login_url"]),
                    "message":"使用外部浏览器核实登录或验证，确认安全后手动解除该平台熔断"})
                }
                "PREPARED_HANDOFF" => {
                    json!({"action":"handoff","taskSpaceId":space,"message":"接管页面人工核实后，在台账确认结果"})
                }
                "UNKNOWN" => json!({"action":"verify_history","message":"禁止重试，先人工核实平台记录"}),
                _ => Value::Null,
            };
            // A later skip must not hide the original reason a channel tripped.
            if code != "SKIPPED_BREAKER" || !matches!(stats["status"].as_str(),
                Some("VERIFICATION_REQUIRED" | "AUTH_EXPIRED" | "LIMIT")) {
                stats["status"] = json!(code);
                stats["recovery"] = recovery.clone();
            }
            if id > 0 {
                stats["counts"][code] = json!(stats["counts"][code].as_u64().unwrap_or(0) + 1);
                stats["receipts"].as_array_mut().unwrap().push(json!({
                    "jobId":id,"status":code,"taskSpaceId":space,"recovery":recovery
                }));
            }
        }
        self.publish();
    }

    fn verify_image_binding(&self, state: &AppState) -> Result<(), String> {
        let binding = self
            .image
            .as_ref()
            .ok_or_else(|| "先图片再文字授权缺少图片内容绑定".to_string())?;
        let (bytes, ext) = read_current_resume_image(state)?;
        if ext != binding.ext || sha256_hex(&bytes) != binding.digest || bytes != binding.bytes {
            return Err("当前上传图片简历在本轮已变化，停止发送".into());
        }
        let snapshot = fs::read(&binding.snapshot_path)
            .map_err(|_| "图片临时快照不可用，停止发送".to_string())?;
        if snapshot != binding.bytes {
            return Err("图片临时快照已变化，停止发送".into());
        }
        Ok(())
    }

    /// 追加一行日志到状态面板。
    pub fn log(&self, line: &str) {
        let text = line.trim_end_matches(['\r', '\n']);
        if text.is_empty() {
            return;
        }
        if let Ok(mut g) = global().lock() {
            if g.run_id == self.run_id {
                let entry = text.to_string();
                let terminal = entry.starts_with("停止:")
                    || entry.starts_with("搜索失败")
                    || entry.starts_with("跳过")
                    || entry.contains("已停止，不再处理后续岗位")
                    || entry.contains("本轮没有新插入岗位")
                    || entry.contains("未确认发送")
                    || entry.contains("停发")
                    || entry.contains("风控信号")
                    || entry.contains("已锁停")
                    || entry.contains("回写失败")
                    || entry.contains("未发送");
                g.logs.push(entry.clone());
                if g.logs.len() > MAX_LOGS {
                    let drain = g.logs.len() - MAX_LOGS;
                    g.logs.drain(0..drain);
                }
                if terminal {
                    g.zero_reason = entry;
                }
            }
        }
    }

    /// 仅在脚本确认 SENT 且事务落库后累计实际招呼数。
    pub fn note_sent(&self) {
        if let Ok(mut g) = global().lock() {
            if g.run_id == self.run_id {
                g.sent_count += 1;
            }
        }
    }

    fn sent_count(&self) -> usize {
        global()
            .lock()
            .ok()
            .filter(|g| g.run_id == self.run_id)
            .map(|g| g.sent_count)
            .unwrap_or(0)
    }

    fn reached_max_sends(&self) -> bool {
        self.max_sends
            .is_some_and(|limit| limit > 0 && self.sent_count() >= limit)
    }

    /// 明确记录零发送终态原因（仅在尚未发送时保留）。
    pub fn set_zero_reason(&self, reason: &str) {
        let trimmed = reason.trim();
        if trimmed.is_empty() {
            return;
        }
        if let Ok(mut g) = global().lock() {
            if g.run_id == self.run_id && g.sent_count == 0 {
                g.zero_reason = trimmed.to_string();
            }
        }
    }

    /// 写入 gate 风控锁停（risk），并锁停当前运行。
    pub fn risk(&self) {
        self.request_stop("risk");
        self.log("检测到风控信号，写入 gate risk 并锁停");
        let ticket = self.ticket.lock().ok().and_then(|t| t.clone());
        let mut payload = json!({
            "action": "risk",
            "profileId": self.profile_id,
            "reason": "auto-greet RISK",
        });
        if let Some(t) = ticket {
            if !t.trim().is_empty() {
                payload["ticket"] = json!(t);
            }
        }
        match run_gate_sync(&payload) {
            Ok(v) if v.get("ok").and_then(|x| x.as_bool()) == Some(true) => {
                self.log("gate risk 已写入");
            }
            Ok(_) => {
                self.log("gate risk 返回异常");
            }
            Err(e) => {
                self.log(&format!("gate risk 执行失败: {e}"));
            }
        }
    }

    fn is_stopped(&self) -> bool {
        if self.stop_file.exists() {
            return true;
        }
        match global().lock() {
            Ok(g) => g.stopped && g.run_id == self.run_id,
            Err(_) => true,
        }
    }

    fn request_stop(&self, reason: &str) {
        if let Ok(mut g) = global().lock() {
            if g.run_id == self.run_id {
                g.stopped = true;
            }
        }
        write_stop_file(&self.stop_file, reason);
    }

    fn note_probe_healthy(&self) {
        self.consecutive_probe_failures
            .store(0, std::sync::atomic::Ordering::SeqCst);
    }

    fn note_probe_failure(&self, job_id: i64, reason: &str) -> Result<(), String> {
        let count = self
            .consecutive_probe_failures
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1;
        self.log(&format!(
            "跳过岗位 {job_id}：{reason}，未发送"
        ));
        if count >= MAX_CONSECUTIVE_PROBE_FAILURES {
            return Err(format!(
                "连续 {count} 个岗位首招呼预检失败，已暂停外发"
            ));
        }
        Ok(())
    }

    fn note_draft_healthy(&self) {
        self.consecutive_draft_failures
            .store(0, std::sync::atomic::Ordering::SeqCst);
    }

    fn note_draft_failure(&self, job_id: i64, raw_error: &str) -> Result<(), String> {
        let count = self
            .consecutive_draft_failures
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1;
        let detail = if raw_error.contains("无法确认免费组") {
            "未核实免费模型回执".to_string()
        } else {
            safe_draft_error(raw_error)
        };
        self.log(&format!(
            "跳过岗位 {job_id}：生成招呼语失败（{detail}），未发送"
        ));
        if count >= MAX_CONSECUTIVE_DRAFT_FAILURES {
            return Err(format!(
                "连续 {count} 个岗位生成招呼语失败，已暂停外发"
            ));
        }
        Ok(())
    }
}

impl Drop for Run {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.stop_file);
        if let Some(image) = self.image.take() {
            let _ = std::fs::remove_file(&image.snapshot_path);
            let _ = std::fs::remove_dir_all(&image.snapshot_dir);
        }
        if let Ok(mut g) = global().lock() {
            if g.run_id == self.run_id {
                g.running = false;
                // Terminal state: clear the stop flag so it cannot bleed into the next round.
                g.stopped = false;
                g.stop_file = PathBuf::new();
                g.run_id.clear();
            }
        }
        self.publish();
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hasher.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

fn allowed_resume_image_ext(name: &str) -> Option<&'static str> {
    if name == "resume-image.png" {
        Some("png")
    } else if name == "resume-image.jpg" || name == "resume-image.jpeg" {
        Some("jpg")
    } else {
        None
    }
}

/// 只读取当前上传的 resume_image 文件；拒绝请求传入路径、目录外文件与非 PNG/JPEG 内容。
fn read_current_resume_image(state: &AppState) -> Result<(Vec<u8>, &'static str), String> {
    let meta = state.db.get_resume_image_meta();
    if meta.get("exists").and_then(|v| v.as_bool()) != Some(true) {
        return Err("尚未配置可用的当前上传图片简历".into());
    }
    let raw_path = meta
        .get("filePath")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "当前上传图片简历路径不可用".to_string())?;
    let canonical = fs::canonicalize(PathBuf::from(raw_path))
        .map_err(|_| "读取当前上传图片简历失败".to_string())?;
    let assets_dir = fs::canonicalize(state.db.resume_dir(false)?)
        .map_err(|_| "图片简历目录不可用".to_string())?;
    if canonical.parent() != Some(assets_dir.as_path()) {
        return Err("图片简历必须来自当前上传文件".into());
    }
    let name = canonical
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("");
    let ext = allowed_resume_image_ext(name)
        .ok_or_else(|| "图片简历仅支持当前上传的 PNG/JPEG 文件".to_string())?;
    let bytes = fs::read(&canonical).map_err(|_| "读取当前上传图片简历失败".to_string())?;
    if bytes.is_empty() {
        return Err("当前上传图片简历内容为空".into());
    }
    let valid_magic = match ext {
        "png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "jpg" => bytes.starts_with(&[0xFF, 0xD8, 0xFF]),
        _ => false,
    };
    if !valid_magic {
        return Err("当前上传图片简历内容不是有效的 PNG/JPEG".into());
    }
    Ok((bytes, ext))
}

fn create_private_image_snapshot(
    run_id: &str,
    bytes: &[u8],
    ext: &'static str,
) -> Result<RunImageBinding, String> {
    let dir = std::env::temp_dir().join(format!(
        "offerrouter-auto-greet-img-{run_id}-{:016x}",
        rand::random::<u64>()
    ));
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        let mut builder = fs::DirBuilder::new();
        builder.mode(0o700);
        builder
            .create(&dir)
            .map_err(|_| "创建私有图片临时快照目录失败".to_string())?;
    }
    #[cfg(not(unix))]
    {
        fs::create_dir(&dir).map_err(|_| "创建私有图片临时快照目录失败".to_string())?;
    }
    let snapshot_path = dir.join(format!("resume-image.{ext}"));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let write_res = options.open(&snapshot_path).and_then(|mut file| {
        file.write_all(bytes)?;
        file.sync_all()
    });
    if write_res.is_err() {
        let _ = fs::remove_dir_all(&dir);
        return Err("写入私有图片临时快照失败".into());
    }
    let snapshot_path = if snapshot_path.is_absolute() {
        snapshot_path
    } else {
        std::env::current_dir()
            .map_err(|_| "无法确定图片临时快照绝对路径".to_string())?
            .join(snapshot_path)
    };
    Ok(RunImageBinding {
        bytes: bytes.to_vec(),
        digest: sha256_hex(bytes),
        ext,
        snapshot_path,
        snapshot_dir: dir,
    })
}

fn prepare_run_image_binding(state: &AppState, run_id: &str) -> Result<RunImageBinding, String> {
    let (bytes, ext) = read_current_resume_image(state)?;
    create_private_image_snapshot(run_id, &bytes, ext)
}

fn parse_env_max_sends(raw: Option<&str>) -> Option<usize> {
    raw.and_then(|s| s.trim().parse::<usize>().ok())
        .filter(|n| (1..=50).contains(n))
}

fn resolve_max_sends(requested: Option<usize>, env_raw: Option<&str>) -> Option<usize> {
    let requested = requested.filter(|n| *n > 0).map(|n| n.min(50));
    let from_env = parse_env_max_sends(env_raw);
    match (requested, from_env) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    }
}

fn effective_max_sends(requested: Option<usize>) -> Option<usize> {
    let env_raw = std::env::var("OFFERROUTER_AUTO_GREET_MAX_SENDS").ok();
    resolve_max_sends(requested, env_raw.as_deref())
}

fn begin_inner(
    state: Option<&AppState>,
    image_first: bool,
    max_sends: Option<usize>,
) -> Result<Run, String> {
    let max_sends = effective_max_sends(max_sends);
    let mut g = global()
        .lock()
        .map_err(|_| "自动首招呼状态锁异常".to_string())?;
    if g.running {
        return Err("自动首招呼已在进行中".to_string());
    }
    let now = chrono::Utc::now();
    let search_at = now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let run_id = format!("{}-{}", now.timestamp_millis(), std::process::id());
    let stop_file = std::env::temp_dir().join(format!("offerrouter-auto-greet-stop-{run_id}.flag"));
    if stop_file.exists() {
        return Err("本轮已有停止标记".into());
    }
    let image = if image_first {
        let state = state.ok_or_else(|| "先图片再文字授权缺少当前状态".to_string())?;
        Some(prepare_run_image_binding(state, &run_id)?)
    } else {
        None
    };

    g.results=json!({});
    g.running = true;
    g.stopped = false;
    g.logs.clear();
    g.sent_count = 0;
    g.zero_reason.clear();
    g.outcomes.clear();
    g.run_id = run_id.clone();
    g.stop_file = stop_file.clone();
    g.max_sends = max_sends;
    drop(g);

    let run=Run {
        profile_id: state.map(|s| s.db.active_profile_id()).unwrap_or_else(|| crate::db::DEFAULT_PROFILE_ID.into()),
        shared:state.map(|s|s.db.data_dir.join("auto-greet-status.json")),
        run_id,
        search_at,
        stop_file,
        ticket: Mutex::new(None),
        one_attempt_spent: std::sync::atomic::AtomicBool::new(false),
        consecutive_draft_failures: AtomicUsize::new(0),
        consecutive_probe_failures: AtomicUsize::new(0),
        max_sends,
        image_first,
        image,
        patrol_run_id: Mutex::new(None),
    };
    run.publish();
    Ok(run)
}

/// 开始一轮桌面首招呼；单实例，默认仅文字（不启用先图片再文字）。
#[allow(dead_code)]
pub fn begin() -> Result<Run, String> {
    begin_inner(None, false, None)
}

/// 开始一轮桌面首招呼，仅在明确手动本轮授权时启用先图片再文字并绑定当前上传图片。
#[allow(dead_code)]
pub fn begin_with_image_first(state: &AppState, image_first: bool) -> Result<Run, String> {
    begin_with_options(state, image_first, None)
}

/// 开始一轮桌面首招呼，支持本轮成功发送上限（并与环境变量取较小值）。
pub fn begin_with_options(
    state: &AppState,
    image_first: bool,
    max_sends: Option<usize>,
) -> Result<Run, String> {
    begin_inner(Some(state), image_first, max_sends)
}

/// 当前状态：{running, logs: 字符串数组, stopped}。
pub fn status() -> Value {
    match global().lock() {
        Ok(g) => {
            let stop_requested = g.stopped
                || (!g.stop_file.as_os_str().is_empty() && g.stop_file.exists() && g.running);
            let zero_reason = if g.sent_count == 0 {
                let reason = if !g.zero_reason.trim().is_empty() {
                    g.zero_reason.clone()
                } else {
                    g.logs
                        .iter()
                        .rev()
                        .find(|line| {
                            let text = line.trim();
                            text.starts_with("跳过")
                                || text.starts_with("停止:")
                                || text.contains("本轮没有新插入岗位")
                                || text.contains("已停止，不再处理后续岗位")
                                || text.contains("搜索失败")
                                || text.contains("停发")
                                || text.contains("失败")
                                || text.contains("异常")
                        })
                        .cloned()
                        .unwrap_or_default()
                };
                if reason.trim().is_empty() {
                    Value::Null
                } else {
                    json!(reason)
                }
            } else {
                Value::Null
            };
            json!({
                "platformResults":g.results,
                "running": g.running,
                "logs": g.logs.clone(),
                "stopped": stop_requested,
                "sentCount": g.sent_count,
                "zeroSendReason": zero_reason,
                "maxSends": g.max_sends,
            })
        }
        Err(_) => json!({ "running": false, "logs": [], "stopped": true, "sentCount": 0, "zeroSendReason": Value::Null, "maxSends": Value::Null }),
    }
}

/// 写当前 stopFile 取消本轮任务。
pub fn stop() -> Value {
    match global().lock() {
        Ok(mut g) => {
            if !g.running || g.stop_file.as_os_str().is_empty() {
                // Terminal/no-op: never leave a stale stop request that could affect the next round.
                return json!({ "ok": true, "stopped": false, "running": false, "ignored": true });
            }
            g.stopped = true;
            write_stop_file(&g.stop_file, "stopped");
            json!({ "ok": true, "stopped": true, "running": true })
        }
        Err(_) => json!({ "ok": false, "stopped": false, "running": false }),
    }
}

fn work_string(work: &Value, field: &str) -> String {
    match work.get(field) {
        Some(Value::String(s)) => s.trim().to_string(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

fn validate_work(work: &Value) -> Result<(), String> {
    if !work.is_object() {
        return Err("qualify 返回值不是对象".to_string());
    }
    for field in WORK_FIELDS {
        if work_string(work, field).is_empty() {
            return Err(format!("qualify 缺少字段 {field}"));
        }
    }
    Ok(())
}

fn parse_gate_output(stdout: &str) -> Result<Value, String> {
    let raw = stdout.trim().trim_start_matches('\u{feff}');
    let value = serde_json::from_str::<Value>(raw).map_err(|_| "首招呼台账未返回单一 JSON 对象")?;
    if !value["ok"].is_boolean() { return Err("台账结果缺少明确状态".into()); }
    Ok(value)
}

fn one_attempt_limit_enabled(raw: Option<&str>) -> bool {
    raw == Some("1")
}

fn one_attempt_limit_active() -> bool {
    one_attempt_limit_enabled(std::env::var("OFFERROUTER_ONE_ATTEMPT_1179").ok().as_deref())
}

fn probe_skip_reason(result: &Value, fallback: &str) -> String {
    result
        .get("reason")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback)
        .to_string()
}

fn missing_hr_on_readonly_probe(result: &Value, work: &Value) -> bool {
    result["mode"] == "probe"
        && result["status"] == "UNKNOWN"
        && result["reason"] == "MISSING_HR_ID"
        && result["textSent"] == false
        && result["imageSent"] == false
        && result.get("hrId").is_none()
        && ["jobId", "company", "title"].iter().all(|&field| {
            !work_string(work, field).is_empty() && result[field] == work_string(work, field)
        })
}

/// probe/send 只认脚本输出的唯一可信 RESULT_JSON 标记行，忽略混合流中前后夹带的工具日志。
/// 缺失、损坏或多条相互冲突均报错，由调用方锁停。
fn parse_result_marker_json(combined: &str) -> Result<Value, String> {
    const MARKER: &str = "RESULT_JSON:";
    let mut parsed: Option<Value> = None;
    for line in combined.lines() {
        let Some(raw) = line.trim_start().trim_start_matches('\u{feff}').trim_start().strip_prefix(MARKER) else {
            continue;
        };
        let raw = raw.trim();
        if raw.is_empty() {
            return Err("RESULT_JSON 标记行损坏或为空".to_string());
        }
        let value = serde_json::from_str::<Value>(raw)
            .map_err(|e| format!("RESULT_JSON 标记行损坏: {e}"))?;
        if !value.is_object() {
            return Err("RESULT_JSON 标记行结果不是对象".to_string());
        }
        match &parsed {
            Some(prev) if prev != &value => {
                return Err("发现多条相互冲突的 RESULT_JSON 标记行".to_string());
            }
            Some(_) => {}
            None => parsed = Some(value),
        }
    }
    parsed.ok_or_else(|| "未找到 RESULT_JSON 唯一可信标记行".to_string())
}

fn parse_iso_ms(raw: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(raw.trim())
        .ok()
        .map(|d| d.timestamp_millis())
}

fn is_new_in_round(created_at: &str, search_at: &str) -> bool {
    match (parse_iso_ms(created_at), parse_iso_ms(search_at)) {
        (Some(created), Some(search)) => created >= search,
        _ => false,
    }
}

fn extract_job_id(job: &Value) -> Option<i64> {
    job.get("id").and_then(|v| {
        v.as_i64()
            .or_else(|| v.as_str().and_then(|s| s.trim().parse::<i64>().ok()))
    })
}

fn verify_db_fresh(
    state: &AppState,
    job_id: i64,
    company: &str,
    search_at: &str,
    hr_key: &str,
) -> Result<(), String> {
    let row = state
        .db
        .get_job_by_id(job_id)
        .ok_or_else(|| format!("DB 中不存在岗位 {job_id}"))?;

    let status = row
        .get("status")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if !matches!(status, "" | "NEW" | "DRAFT") {
        if status == "PREPARED" {
            if state.db.has_job_closed_log(job_id) {
                return Err("岗位历史记录显示已下线/停止招聘".to_string());
            }
            if !state.db.can_recheck_prepared_job(job_id) {
                return Err("岗位状态为 PREPARED，历史记录未证明未发送，禁止直接重发".to_string());
            }
        } else {
            return Err(format!("岗位状态为 {status}，非新岗位"));
        }
    }

    let chats = row.get("chat_messages").cloned().unwrap_or(json!([]));
    let has_chat = match chats {
        Value::Null => false,
        Value::Array(items) => !items.is_empty(),
        Value::String(text) => {
            let t = text.trim();
            !t.is_empty() && t != "[]"
        }
        _ => true,
    };
    if has_chat {
        return Err("岗位存在聊天历史".to_string());
    }

    let boss_stage = row
        .get("boss_stage")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if !boss_stage.is_empty() {
        return Err(format!("岗位已有沟通阶段 {boss_stage}"));
    }

    let unread = row
        .get("boss_unread_count")
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    if unread > 0 {
        return Err("岗位存在未读聊天".to_string());
    }

    let created_at = row.get("created_at").and_then(|v| v.as_str()).unwrap_or("");
    if !is_new_in_round(created_at, search_at) {
        return Err("岗位不是本轮新插入的 DB 行".to_string());
    }

    let cname = if company.trim().is_empty() {
        row.get("company_name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string()
    } else {
        company.trim().to_string()
    };
    if let Some(conflict) = state.db.check_history_conflict(job_id, &cname, hr_key) {
        return Err(match conflict.kind {
            crate::history_guard::HistoryConflictKind::UnknownNeedsVerify => {
                format!("发送结果未知，须核实，禁止重发：{}", conflict.message)
            }
            crate::history_guard::HistoryConflictKind::RealAppliedOrContacted => conflict.message,
        });
    }
    Ok(())
}

fn safe_status_code(raw: &str) -> String {
    let code: String = raw
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
        .take(32)
        .collect();
    if code.is_empty() {
        "UNKNOWN".to_string()
    } else {
        code
    }
}

fn is_gate_skip_code(code: &str) -> bool {
    matches!(
        code,
        "DUPLICATE"
            | "JOB_EXCLUDED"
            | "JOB_NOT_ALLOWED"
            | "SALARY_INVALID"
            | "SALARY_OUT_OF_RANGE"
            | "SALARY_NOT_INTERSECT"
            | "CITY_NOT_ALLOWED"
    )
}

/// 日志中展示的草稿错误：单行、脱敏 key/token/Bearer/sk-*，并限制在 120 字内。
fn safe_draft_error(raw: &str) -> String {
    static BEARER_RE: OnceLock<regex::Regex> = OnceLock::new();
    static KEY_RE: OnceLock<regex::Regex> = OnceLock::new();
    static SK_RE: OnceLock<regex::Regex> = OnceLock::new();
    let normalized = raw
        .chars()
        .map(|c| if c.is_whitespace() || c.is_control() { ' ' } else { c })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let bearer = BEARER_RE.get_or_init(|| {
        regex::Regex::new(r"(?i)\bBearer\s+[A-Za-z0-9._~+/=\-]+").expect("valid bearer regex")
    });
    let text = bearer.replace_all(&normalized, "Bearer ***");
    let key = KEY_RE.get_or_init(|| {
        regex::Regex::new(
            r"(?i)\b([A-Za-z0-9_\-]*(?:api[_-]?key|key|token|secret|password|passwd|credential)[A-Za-z0-9_\-]*)\s*[:=]\s*([^\s,;]+)",
        )
        .expect("valid key regex")
    });
    let text = key.replace_all(&text, "$1=***");
    let sk = SK_RE.get_or_init(|| {
        regex::Regex::new(r"(?i)\bsk-[A-Za-z0-9_\-]+").expect("valid sk regex")
    });
    let text = sk.replace_all(&text, "sk-***");
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let chars: Vec<char> = text.chars().collect();
    if chars.len() > 120 {
        let mut out: String = chars.into_iter().take(119).collect();
        out.push('…');
        out
    } else {
        text
    }
}

fn build_script_args(
    work: &Value,
    mode: &str,
    hr_id: &str,
    text: &str,
    stop_file: &Path,
    space: &str,
) -> Value {
    // 只透传允许的工作字段，禁止携带附件等额外参数。
    json!({
        "url": work_string(work, "url"),
        "jobId": work_string(work, "jobId"),
        "accountId": work_string(work, "accountId"),
        "company": work_string(work, "company"),
        "title": work_string(work, "title"),
        "city": work_string(work, "city"),
        "jd": work_string(work, "jd"),
        "salary": work_string(work, "salary"),
        "mode": mode,
        "hrId": hr_id,
        "text": text,
        "stopFile": stop_file.to_string_lossy(),
        "profileId": work_string(work, "accountId"),
        "space": space,
    })
}

/// 仅 send 允许携带先图片再文字参数；probe 与默认关闭均不外带图片路径。
fn apply_send_image_first_args(
    args: &mut Value,
    image_first: bool,
    snapshot_path: Option<&Path>,
) -> Result<(), String> {
    let obj = args
        .as_object_mut()
        .ok_or_else(|| "send 参数不是对象".to_string())?;
    obj.remove("imagePath");
    if image_first {
        let path = snapshot_path.ok_or_else(|| "先图片再文字缺少图片临时快照".to_string())?;
        if !path.is_absolute() {
            return Err("图片临时快照必须为绝对路径".into());
        }
        obj.insert("imageFirst".to_string(), json!(true));
        obj.insert(
            "imagePath".to_string(),
            json!(path.to_string_lossy().replace('\\', "/")),
        );
    } else {
        obj.insert("imageFirst".to_string(), json!(false));
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SendReceiptVerdict {
    status: String,
    image_sent: bool,
    image_status: &'static str,
    note: &'static str,
}

impl SendReceiptVerdict {
    fn unknown(image_first: bool, note: &'static str) -> Self {
        Self {
            status: "UNKNOWN".to_string(),
            image_sent: false,
            image_status: if image_first { "UNKNOWN" } else { "NONE" },
            note,
        }
    }
}

fn normalize_image_receipt_fields(value: &Value, image_first: bool) -> (bool, &'static str) {
    let sent = value.get("imageSent").and_then(Value::as_bool);
    let status = value
        .get("imageStatus")
        .and_then(Value::as_str)
        .map(str::trim);
    match (sent, status) {
        (Some(true), Some("SENT")) => (true, "SENT"),
        (Some(false), Some("NONE")) => (false, "NONE"),
        (Some(false), Some("UNKNOWN")) => (false, "UNKNOWN"),
        // 兼容默认仅文字模式下旧脚本未输出 imageStatus 的 JSON；先图片模式缺失则视为不明。
        (Some(false), None) if !image_first => (false, "NONE"),
        _ => (false, "UNKNOWN"),
    }
}

fn evaluate_send_receipt(
    value: &Value,
    hr_id: &str,
    job_id: &str,
    image_first: bool,
) -> SendReceiptVerdict {
    let raw_status = value
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("UNKNOWN")
        .trim();
    let text_sent = value.get("textSent").and_then(Value::as_bool) == Some(true);
    let (image_sent, image_status) = normalize_image_receipt_fields(value, image_first);
    let hr_ok = value.get("hrId").and_then(Value::as_str) == Some(hr_id);
    let job_ok = value.get("jobId").and_then(Value::as_str) == Some(job_id);
    let image_ok = if image_first {
        image_sent && image_status == "SENT"
    } else {
        !image_sent && image_status == "NONE"
    };
    if raw_status == "SENT" && text_sent && image_ok && hr_ok && job_ok {
        return SendReceiptVerdict {
            status: "SENT".to_string(),
            image_sent,
            image_status,
            note: "",
        };
    }
    if raw_status == "RISK" {
        return SendReceiptVerdict {
            status: "RISK".to_string(),
            image_sent,
            image_status,
            note: "send 返回 RISK，已风控锁停",
        };
    }
    let note = if image_sent && image_status == "SENT" && !text_sent {
        "图片已发文字未确认，已锁停待核"
    } else if image_status == "UNKNOWN" {
        "图片发送结果不明，已锁停待核"
    } else if !hr_ok || !job_ok {
        "send 回执对象不一致，按 UNKNOWN 锁停"
    } else {
        "send 回执字段不一致，按 UNKNOWN 锁停"
    };
    SendReceiptVerdict {
        status: "UNKNOWN".to_string(),
        image_sent,
        image_status,
        note,
    }
}

/// 仅在 probe 成功且 DB 复核通过后构造；五个安全 flag 才会是 true。
fn build_gate_payload(work: &Value, hr_id: &str, search_at: &str, inserted_at: &str) -> Value {
    json!({
        "profileId": work_string(work, "accountId"),
        "searchAt": search_at,
        "insertedAt": inserted_at,
        "jobId": work_string(work, "jobId"),
        "hrId": hr_id,
        "company": work_string(work, "company"),
        "title": work_string(work, "title"),
        "city": work_string(work, "city"),
        "jd": work_string(work, "jd"),
        "salary": work_string(work, "salary"),
        "platform": work["platform"],
        "policy": work["policy"],
        "historyClear": true,
        "targetVerified": true,
        "accountVerified": true,
        "fresh": true,
        "newChat": true,
    })
}

fn cooldown_wait_secs(resp: &Value) -> u64 {
    let raw = resp
        .pointer("/details/waitSeconds")
        .and_then(|v| {
            v.as_u64()
                .or_else(|| v.as_f64().map(|f| f.ceil().max(1.0) as u64))
        })
        .unwrap_or(1);
    raw.clamp(1, MAX_COOLDOWN_SECS)
}

fn run_gate_sync(payload: &Value) -> Result<Value, String> {
    use std::io::Write;
    let data = serde_json::to_vec(payload).map_err(|e| format!("序列化 gate 请求失败: {e}"))?;
    if !payload["profileId"].as_str().is_some_and(crate::db::valid_profile_id) {
        return Err("gate 缺少有效账号".into());
    }
    let gate_script = resolve_script_path("offer-gate.mjs")?;
    let mut cmd = std::process::Command::new(NODE_EXE);
    cmd.arg(&gate_script)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动 offer-gate 失败: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(&data)
            .map_err(|e| format!("写入 gate stdin 失败: {e}"))?;
    }
    let out = child
        .wait_with_output()
        .map_err(|e| format!("等待 offer-gate 失败: {e}"))?;
    let stdout = std::str::from_utf8(&out.stdout).map_err(|_| "台账输出编码错误")?;
    let response = parse_gate_output(stdout)?;
    if !out.status.success() && response["ok"] == true {
        return Err("台账进程异常退出".into());
    }
    Ok(response)
}

pub async fn gate_status(profile_id: &str) -> Result<Value, String> {
    run_gate_async(&json!({"action":"manualStatus","profileId":profile_id})).await
}

async fn run_gate_async(payload: &Value) -> Result<Value, String> {
    let data = serde_json::to_vec(payload).map_err(|e| format!("序列化 gate 请求失败: {e}"))?;
    if !payload["profileId"].as_str().is_some_and(crate::db::valid_profile_id) {
        return Err("gate 缺少有效账号".into());
    }
    let gate_script = resolve_script_path("offer-gate.mjs")?;
    let mut cmd = tokio::process::Command::new(NODE_EXE);
    cmd.kill_on_drop(true);
    cmd.arg(&gate_script)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动 offer-gate 失败: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(&data)
            .await
            .map_err(|e| format!("写入 gate stdin 失败: {e}"))?;
        let _ = stdin.shutdown().await;
    }
    let out = child
        .wait_with_output()
        .await
        .map_err(|e| format!("等待 offer-gate 失败: {e}"))?;
    let stdout = std::str::from_utf8(&out.stdout).map_err(|_| "台账输出编码错误")?;
    let response = parse_gate_output(stdout)?;
    if !out.status.success() && response["ok"] == true {
        return Err("台账进程异常退出".into());
    }
    Ok(response)
}

async fn sleep_cancellable(run: &Run, secs: u64) -> bool {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(secs);
    loop {
        if run.is_stopped() {
            return false;
        }
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return !run.is_stopped();
        }
        let step = (deadline - now).min(std::time::Duration::from_millis(200));
        tokio::time::sleep(step).await;
    }
}

fn cooldown_sleep_secs(raw_wait: u64, waited: u64) -> Result<u64, String> {
    if waited >= MAX_COOLDOWN_BUDGET_SECS {
        return Err(format!(
            "gate COOLDOWN 等待已达 {MAX_COOLDOWN_BUDGET_SECS} 秒上限"
        ));
    }
    let budget_left = MAX_COOLDOWN_BUDGET_SECS - waited;
    let wait = raw_wait.clamp(1, MAX_COOLDOWN_SECS).min(budget_left);
    Ok((wait + 1).min(budget_left).max(1))
}

/// gate manualCheck；遇 COOLDOWN 单次最多等待 180 秒并加 1 秒边界缓冲，总预算 200 秒且可取消。返回 None 表示被取消。
async fn gate_manual_check(run: &Run, base: &Value) -> Result<Option<Value>, String> {
    let mut waited: u64 = 0;
    loop {
        if run.is_stopped() {
            return Ok(None);
        }
        let mut payload = base.clone();
        payload["action"] = json!("manualCheck");
        let resp = run_gate_async(&payload).await?;
        if resp.get("ok").and_then(|v| v.as_bool()) == Some(true) {
            return Ok(Some(resp));
        }
        let code = resp.get("code").and_then(|v| v.as_str()).unwrap_or("");
        if is_gate_skip_code(code) {
            run.log(&format!(
                "跳过 {} · {}：重复或非目标 ({code})",
                base["company"], base["title"]
            ));
            return Ok(None);
        }
        if code == "COOLDOWN" {
            let wait = cooldown_sleep_secs(cooldown_wait_secs(&resp), waited)?;
            run.log(&format!("gate 冷却中，等待 {wait} 秒（可取消）"));
            if !sleep_cancellable(run, wait).await {
                run.log("冷却等待已取消");
                return Ok(None);
            }
            waited = waited.saturating_add(wait);
            continue;
        }
        let msg = resp.get("message").and_then(|v| v.as_str()).unwrap_or("");
        return Err(format!("gate manualCheck 未通过: {code} {msg}")
            .trim()
            .to_string());
    }
}

async fn send_receipt(run: &Run, ticket: &str, status: &str) -> Result<Value, String> {
    let payload = json!({
        "action": "receipt",
        "profileId": run.profile_id,
        "ticket": ticket,
        "status": status,
    });
    let resp = run_gate_async(&payload).await?;
    if resp.get("ok").and_then(|v| v.as_bool()) == Some(true) {
        Ok(resp)
    } else {
        let code = resp.get("code").and_then(|v| v.as_str()).unwrap_or("");
        let msg = resp.get("message").and_then(|v| v.as_str()).unwrap_or("");
        Err(format!("gate receipt {status} 失败: {code} {msg}")
            .trim()
            .to_string())
    }
}

async fn report_unknown_receipt(run: &Run, ticket: &str) {
    match send_receipt(run, ticket, "unknown").await {
        Ok(_) => run.log("receipt unknown 已上报，票据保持锁定"),
        Err(e) => run.log(&format!("receipt unknown 上报失败: {e}")),
    }
}

fn mark_unknown_attempt(
    run: &Run,
    state: &AppState,
    job_id: i64,
    log_id: i64,
    hr_key: &str,
    code: &str,
    image_sent: bool,
    image_status: &str,
) {
    let safe = safe_status_code(code);
    let detail = format!("自动首招呼发送结果未确认（{safe}，图片状态 {image_status}），已锁定禁止直接重发");
    if let Err(e) = state
        .db
        .mark_first_greeting_unknown_with_image(
            job_id,
            log_id,
            hr_key,
            &detail,
            image_sent,
            image_status,
        )
    {
        run.log(&format!("岗位 id={job_id} 未确认记录更新失败: {e}"));
    }
}

async fn run_ego_greet(
    _run: &Run,
    state: &AppState,
    custom_bin: &str,
    mode: &str,
    args: Value,
    timeout_secs: u64,
) -> Result<(String, bool, bool), String> {
    let label = if mode == "probe" {
        "桌面本轮首招呼探测"
    } else {
        "桌面本轮首招呼发送"
    };
    crate::ego::run_ego_script_in_slot(
        &state.slots,
        &work_string(&args,"profileId"),
        label,
        EGO_KIND,
        custom_bin,
        AUTO_GREET_JS,
        args,
        timeout_secs,
        |_| {},
    )
    .await
}

async fn process_one(
    run: &Run,
    state: &AppState,
    custom_bin: &str,
    job: &Value,
    index: usize,
    _inserted_at: &str,
) -> Result<bool, String> {
    // 仅处理本轮新插入且通过 DB 复核的岗位行。
    let job_id = extract_job_id(job).ok_or_else(|| "岗位缺少 DB id".to_string())?;
    let initial_row = match state.db.get_job_by_id(job_id) {
        Some(row) => row,
        None => {
            run.log(&format!("跳过岗位 {job_id}：DB 中已不存在该岗位"));
            return Ok(false);
        }
    };
    if run.image_first && initial_row["platform"] == "boss" {
        run.verify_image_binding(state)?;
    }
    let initial_company = initial_row
        .get("company_name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let mut claim = match try_claim_delivery(job_id, &initial_company, "", "auto") {
        Ok(c) => c,
        Err(reason) => {
            run.log(&format!("跳过岗位 {job_id}：{reason}"));
            return Ok(false);
        }
    };
    let _delivery_guard = acquire_delivery_lock().await;
    let db_row = match state.db.get_job_by_id(job_id) {
        Some(row) => row,
        None => {
            run.log(&format!("跳过岗位 {job_id}：DB 中已不存在该岗位"));
            return Ok(false);
        }
    };
    let created_at = db_row
        .get("created_at")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if !is_new_in_round(created_at, &run.search_at) {
        run.log(&format!("跳过非本轮新插入岗位 id={job_id}"));
        return Ok(false);
    }
    let company_hint = db_row
        .get("company_name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if let Err(reason) = verify_db_fresh(state, job_id, &company_hint, &run.search_at, "") {
        run.log(&format!("跳过岗位 {job_id}：{reason}"));
        return Ok(false);
    }

    if run.is_stopped() {
        return Ok(false);
    }

    // 1) 资格校验（同步）。
    let qualified = match crate::auto_candidate::qualify(state, job) {
        Ok(work) => work,
        Err(reason) => {
            run.log(&format!("跳过岗位 {job_id}：{reason}"));
            return Ok(false);
        }
    };
    if let Err(reason) = validate_work(&qualified) {
        run.log(&format!("跳过岗位 {job_id}：{reason}"));
        return Ok(false);
    }
    if qualified["accountId"] != run.profile_id {
        return Err("岗位账号与任务不一致".into());
    }
    let title = work_string(&qualified, "title");
    let company = work_string(&qualified, "company");
    run.log(&format!(
        "开始处理岗位「{title}」@「{company}」(id={job_id})"
    ));

    if qualified["platform"]!="boss" {
        return auto_apply::process(run,state,custom_bin,&db_row,&qualified,&mut claim).await;
    }
    // 2) probe：当前绑定账号串行，独立任务空间。
    let space = format!("auto-greet-{}-{}", run.run_id, index + 1);
    let guard = gate_status(&run.profile_id).await?;
    if guard["ok"] != true || guard["action"] != "manualStatus" {
        return Err(format!("共用台账暂停，需核对后再继续：{}", guard["code"]));
    }
    let resume = state.db.get_primary_resume();
    let owner = resume["candidate_name"].as_str().unwrap_or("").trim();
    if owner.is_empty() {
        return Err("主简历缺少可核对的本人姓名，已停发".into());
    }
    let mut probe_args = build_script_args(&qualified, "probe", "", "", &run.stop_file, &space);
    probe_args["owner"] = json!(owner);
    let probe_run = run_ego_greet(
        run,
        state,
        custom_bin,
        "probe",
        probe_args,
        PROBE_TIMEOUT_SECS,
    )
    .await;
    let (combined, timed_out, cancelled) = match probe_run {
        Ok(v) => v,
        Err(e) => {
            run.note_probe_failure(job_id, &format!("probe 脚本异常: {}", safe_draft_error(&e)))?;
            return Ok(false);
        }
    };
    if cancelled {
        if run.is_stopped() {
            return Ok(false);
        }
        run.note_probe_failure(job_id, "probe 已取消")?;
        return Ok(false);
    }
    if timed_out {
        run.note_probe_failure(job_id, "probe 超时")?;
        return Ok(false);
    }
    let probe = match parse_result_marker_json(&combined) {
        Ok(v) => v,
        Err(e) => {
            run.note_probe_failure(
                job_id,
                &format!("首招呼只读预检结果解析失败（{}）", safe_draft_error(&e)),
            )?;
            return Ok(false);
        }
    };
    let probe_status = probe
        .get("status")
        .and_then(|v| v.as_str())
        .unwrap_or("UNKNOWN");
    match probe_status {
        "READY" => {
            run.note_probe_healthy();
        }
        "SKIP" => {
            run.note_probe_healthy();
            run.log(&format!("跳过岗位 {job_id}：{}", probe_skip_reason(&probe, "SKIP")));
            return Ok(false);
        }
        "RISK"|"VERIFICATION_REQUIRED"|"AUTH_EXPIRED" => {
            let code=match probe["reason"].as_str().unwrap_or(probe_status) {
                "LIMIT"=>"LIMIT","AUTH_EXPIRED"=>"AUTH_EXPIRED",_=>"VERIFICATION_REQUIRED"
            };
            trip_platform(state,"boss",code);
            run.record("boss",code,job_id,"");
            run.record_outcome(
                job_id,
                "PLATFORM_BREAKER",
                &format!("BOSS 预检返回 {code}，已触发平台熔断，未发送"),
            );
            return Ok(false);
        }
        "UNKNOWN" if missing_hr_on_readonly_probe(&probe, &qualified) => {
            run.note_probe_healthy();
            run.log(&format!(
                "跳过岗位 {job_id}：详情页缺少可核验的 HR 标识（{}），未发送",
                probe_skip_reason(&probe, "MISSING_HR_ID")
            ));
            return Ok(false);
        }
        "UNKNOWN" => {
            let raw_reason = probe["reason"].as_str().unwrap_or("");
            let reason = match raw_reason {
                "HR_ID_CONFLICT" => "详情页 HR 标识冲突",
                "MISSING_HR_ID" => "详情页无法核验 HR 标识",
                "CHECK_CITY" => "工作城市不匹配或无法核验",
                "CHECK_ACCOUNT" => "无法核验登录账号",
                "CHECK_TARGET" | "CHECK_JOB" | "CHECK_HISTORY" | "CHECK_DIALOG"
                | "CHECK_ACTION" | "NO_CHAT_BUTTON" => "无法确认岗位或沟通对象",
                _ => "首招呼预检异常",
            };
            if raw_reason == "CHECK_ACCOUNT" {
                return Err(format!("岗位 {job_id} 首招呼预检停止，{reason}，未发送"));
            }
            if matches!(
                raw_reason,
                "HR_ID_CONFLICT"
                    | "MISSING_HR_ID"
                    | "CHECK_CITY"
                    | "CHECK_TARGET"
                    | "CHECK_JOB"
                    | "CHECK_HISTORY"
                    | "CHECK_DIALOG"
                    | "CHECK_ACTION"
                    | "NO_CHAT_BUTTON"
            ) {
                run.note_probe_healthy();
                run.log(&format!("跳过岗位 {job_id}：{reason}，未发送"));
                return Ok(false);
            }
            run.note_probe_failure(
                job_id,
                &format!("{reason}（{}）", probe_skip_reason(&probe, "PROBE_UNKNOWN")),
            )?;
            return Ok(false);
        }
        other => {
            run.note_probe_failure(job_id, &format!("probe 返回未知状态 {other}"))?;
            return Ok(false);
        }
    }
    let hr_id = match probe
        .get("hrId")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    {
        Some(id) => id,
        None => {
            run.note_probe_failure(job_id, "probe READY 缺少 hrId")?;
            return Ok(false);
        }
    };
    let hr_key = hr_key_hash(&hr_id);
    if let Err(reason) = claim.bind_hr_key(&hr_key) {
        run.log(&format!("跳过岗位 {job_id}：{reason}"));
        return Ok(false);
    }

    if run.is_stopped() {
        return Ok(false);
    }

    // 3) 复核 DB 历史/状态后，仅经核实才置 true。
    if let Err(reason) = verify_db_fresh(state, job_id, &company, &run.search_at, &hr_key) {
        run.log(&format!("跳过岗位 {job_id}：{reason}"));
        return Ok(false);
    }
    if run.is_stopped() {
        return Ok(false);
    }
    let identity = probe["identity"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("无法核实登录账号")?;
    let mut gate_base = build_gate_payload(&qualified, &hr_id, &run.search_at, created_at);
    // Use the public platform job identifier, never the local SQLite row number.
    let Ok(url) = url::Url::parse(qualified["url"].as_str().unwrap_or("")) else {
        run.log(&format!("跳过岗位 {job_id}：岗位链接无效"));
        return Ok(false);
    };
    let Some(key) = url
        .path()
        .strip_prefix("/job_detail/")
        .and_then(|p| p.strip_suffix(".html"))
        .filter(|s| !s.is_empty() && !s.contains('/'))
    else {
        run.log(&format!("跳过岗位 {job_id}：岗位标识缺失"));
        return Ok(false);
    };
    gate_base["jobId"] = json!(key);

    // 4) gate manualCheck（COOLDOWN 可取消等待，最多 180 秒）。
    match gate_manual_check(run, &gate_base).await? {
        Some(_) => {}
        None => return Ok(false),
    }
    if run.is_stopped() {
        return Ok(false);
    }

    // 5) 生成首招呼文本（禁止附件/回退）；单岗草稿失败先跳过，连续失败才暂停外发。
    let text = match crate::auto_candidate::draft(state, job).await {
        Ok(text) if !text.trim().is_empty() => {
            run.note_draft_healthy();
            text
        }
        Ok(_) => {
            run.note_draft_failure(job_id, "draft 返回空文本")?;
            run.record_outcome(job_id, "DRAFT_FAILED", "生成招呼语失败：draft 返回空文本，未发送");
            return Ok(false);
        }
        Err(e) => {
            run.note_draft_failure(job_id, &e)?;
            run.record_outcome(
                job_id,
                "DRAFT_FAILED",
                &format!("生成招呼语失败（{}），未发送", safe_draft_error(&e)),
            );
            return Ok(false);
        }
    };

    // 6) 重读 DB 核历史及状态；同对象 manualReserve。
    if let Err(reason) = verify_db_fresh(state, job_id, &company, &run.search_at, &hr_key) {
        run.log(&format!("跳过岗位 {job_id}：{reason}"));
        return Ok(false);
    }
    if run.is_stopped() {
        return Ok(false);
    }
    match crate::auto_candidate::qualify(state, job) {
        Ok(now) if now == qualified => {}
        Ok(_) => {
            run.log(&format!("跳过岗位 {job_id}：账号或岗位信息已变化，未发送"));
            return Ok(false);
        }
        Err(reason) => {
            run.log(&format!("跳过岗位 {job_id}：{reason}"));
            return Ok(false);
        }
    }
    if run.image_first {
        run.verify_image_binding(state)?;
    }
    let mut reserve_payload = gate_base.clone();
    reserve_payload["action"] = json!("manualReserve");
    let reserve_resp = run_gate_async(&reserve_payload)
        .await
        .map_err(|e| format!("gate manualReserve 异常: {e}"))?;
    if reserve_resp.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        let code = reserve_resp
            .get("code")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let msg = reserve_resp
            .get("message")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if is_gate_skip_code(code) {
            run.log(
                format!("跳过岗位 {job_id}：gate manualReserve 重复或非目标 ({code}) {msg}")
                    .trim(),
            );
            return Ok(false);
        }
        return Err(format!("gate manualReserve 未通过: {code} {msg}")
            .trim()
            .to_string());
    }
    if reserve_resp["status"] != "locked" {
        return Err("未取得发送锁".into());
    }
    let ticket = reserve_resp
        .get("ticket")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "gate manualReserve 未返回 ticket".to_string())?;
    if let Ok(mut t) = run.ticket.lock() {
        *t = Some(ticket.clone());
    }
    run.one_attempt_spent.store(true, std::sync::atomic::Ordering::SeqCst);
    run.log("gate manualReserve 成功，允许发送");

    // 6.5) 发送前先落 PENDING 记录（不写原文），崩溃/取消时也能阻止直接重发。
    let pending_log = json!({
        "job_id": job_id,
        "company_name": company,
        "job_title": title,
        "track_key": "A",
        "profile_id": qualified["accountId"],
        "platform": "boss",
        "action": "FIRST_GREETING",
        "status": "PENDING",
        "greeting_text": "",
        "text_sent": false,
        "image_sent": false,
        "image_status": "NONE",
        "detail": "已取得发送锁，等待真实回执",
        "hr_key": hr_key,
        "proof": { "source": "auto_greet", "hr_key": hr_key, "outcome": "PENDING" },
    });
    let pending_log_id = match state.db.insert_delivery_log(&pending_log) {
        Ok(id) => id,
        Err(e) => {
            run.log(&format!("岗位 id={job_id} 发送前记录写入失败，未发送: {e}"));
            report_unknown_receipt(run, &ticket).await;
            return Err("发送前记录写入失败，票据按 unknown 锁停".into());
        }
    };

    // 7) 取得 ticket 后才允许 send；任何非完整 SENT 均上报 unknown 并锁停。
    if run.is_stopped() {
        mark_unknown_attempt(
            run,
            state,
            job_id,
            pending_log_id,
            &hr_key,
            "CANCELLED_BEFORE_SEND",
            false,
            if run.image_first { "UNKNOWN" } else { "NONE" },
        );
        report_unknown_receipt(run, &ticket).await;
        return Err("发送前已取消，票据按 unknown 锁停".to_string());
    }
    let mut send_args =
        build_script_args(&qualified, "send", &hr_id, &text, &run.stop_file, &space);
    send_args["owner"] = json!(owner);
    send_args["identity"] = json!(identity);
    if let Err(e) = apply_send_image_first_args(
        &mut send_args,
        run.image_first,
        run.image.as_ref().map(|image| image.snapshot_path.as_path()),
    ) {
        mark_unknown_attempt(
            run,
            state,
            job_id,
            pending_log_id,
            &hr_key,
            "IMAGE_ARGS",
            false,
            "UNKNOWN",
        );
        report_unknown_receipt(run, &ticket).await;
        return Err(e);
    }
    let send_result =
        run_ego_greet(run, state, custom_bin, "send", send_args, SEND_TIMEOUT_SECS).await;

    let verdict = match send_result {
        Ok((combined, timed_out, cancelled)) => {
            if timed_out {
                run.log("send 超时，未确认发送");
                SendReceiptVerdict::unknown(run.image_first, "")
            } else if cancelled {
                run.log("send 已取消，未确认发送");
                SendReceiptVerdict::unknown(run.image_first, "")
            } else {
                match parse_result_marker_json(&combined) {
                    Ok(v) => {
                        let expected_job_id = work_string(&qualified, "jobId");
                        evaluate_send_receipt(
                            &v,
                            &hr_id,
                            &expected_job_id,
                            run.image_first,
                        )
                    }
                    Err(e) => {
                        run.log(&format!("send 输出解析失败，未确认发送: {e}"));
                        SendReceiptVerdict::unknown(run.image_first, "")
                    }
                }
            }
        }
        Err(_) => {
            run.log("send 脚本异常，未确认发送");
            SendReceiptVerdict::unknown(run.image_first, "")
        }
    };
    let send_status = verdict.status.clone();
    let image_sent = verdict.image_sent;
    let image_status = verdict.image_status;
    if send_status != "SENT" {
        if send_status == "RISK" {
            run.record_outcome(
                job_id,
                "PLATFORM_BREAKER",
                "发送阶段触发风控验证，已熔断，未确认送达",
            );
        } else if !verdict.note.is_empty() {
            run.record_outcome(job_id, "RECEIPT_UNKNOWN", verdict.note);
        } else {
            run.record_outcome(
                job_id,
                "RECEIPT_UNKNOWN",
                "已尝试发送但未收到平台回执，为防重复未自动补发，请打开原页核实",
            );
        }
    }

    match send_status.as_str() {
        "SENT" => {
            let detail = if image_sent {
                "自动首招呼已确认发送（先图片后文字，原文与时间已落库）"
            } else {
                "自动首招呼已确认发送（原文与时间已落库）"
            };
            match state.db.commit_first_greeting_sent_with_image(
                job_id,
                pending_log_id,
                qualified["accountId"].as_str().unwrap_or(""),
                &text,
                &hr_key,
                detail,
                image_sent,
                image_status,
            ) {
                Ok(_) => {
                    run.note_sent();
                    run.record_outcome(job_id, "SENT", "已确认发送首招呼");
                    match send_receipt(run, &ticket, "sent").await {
                        Ok(_) => {
                            if let Ok(mut t) = run.ticket.lock() {
                                *t = None;
                            }
                            run.log(&format!(
                                "岗位 id={job_id} 首招呼 SENT，已回写岗位与原文记录，回执已确认"
                            ));
                            if run.is_stopped() {
                                return Ok(false);
                            }
                            Ok(true)
                        }
                        Err(e) => {
                            run.log(&format!("SENT 已落库，但回执确认失败: {e}"));
                            Err("SENT 回执未确认，停止".to_string())
                        }
                    }
                }
                Err(e) => {
                    run.log(&format!("岗位 id={job_id} SENT 但回写失败: {e}"));
                    mark_unknown_attempt(
                        run,
                        state,
                        job_id,
                        pending_log_id,
                        &hr_key,
                        "WRITEBACK_FAILED",
                        image_sent,
                        image_status,
                    );
                    report_unknown_receipt(run, &ticket).await;
                    Err("发送已确认但回写失败，已按未知回执锁停".to_string())
                }
            }
        }
        "RISK" => {
            trip_platform(state,"boss","VERIFICATION_REQUIRED");
            run.risk();
            mark_unknown_attempt(
                run,
                state,
                job_id,
                pending_log_id,
                &hr_key,
                "RISK",
                image_sent,
                image_status,
            );
            report_unknown_receipt(run, &ticket).await;
            Err("send 返回 RISK，已风控锁停".to_string())
        }
        other => {
            let safe = safe_status_code(other);
            if !verdict.note.is_empty() {
                run.log(verdict.note);
            } else {
                run.log(&format!("send 返回 {safe}，非 SENT，上报 unknown 锁停"));
            }
            mark_unknown_attempt(
                run,
                state,
                job_id,
                pending_log_id,
                &hr_key,
                &safe,
                image_sent,
                image_status,
            );
            report_unknown_receipt(run, &ticket).await;
            Err(format!("send 未确认发送({safe})，已锁停"))
        }
    }
}

fn classify_skip_outcome(reason: &str) -> &'static str {
    let r = reason.to_lowercase();
    if r.contains("账号") && (r.contains("不一致") || r.contains("不匹配") || r.contains("绑定") || r.contains("profile")) {
        "PROFILE_MISMATCH"
    } else if r.contains("历史") || r.contains("重复") || r.contains("同公司") || r.contains("已有投递") || r.contains("已有沟通") || r.contains("防重") || r.contains("duplicate") || r.contains("already") {
        "COMPANY_DEDUP"
    } else if r.contains("熔断") || r.contains("verification") || r.contains("auth_expired") || r.contains("风控") || r.contains("risk") || r.contains("limit") && r.contains("风控") {
        "PLATFORM_BREAKER"
    } else if r.contains("停用") || r.contains("未启用") || r.contains("disabled") {
        "PLATFORM_DISABLED"
    } else if r.contains("上限") || r.contains("limit") {
        "DAILY_LIMIT_REACHED"
    } else if r.contains("招呼语") || r.contains("draft") || r.contains("拟稿") || r.contains("生成招呼") {
        "DRAFT_FAILED"
    } else if r.contains("过滤") || r.contains("不符合") || r.contains("非目标") || r.contains("filtered") || r.contains("eligib") {
        "FILTERED_OUT"
    } else if r.contains("未选中") || r.contains("排入") || r.contains("上限或") {
        "NOT_SELECTED_CAP"
    } else {
        "PATROL_ONLY"
    }
}

fn derive_job_outcome(state: &crate::api::AppState, row: &Value, profile: &str) -> (&'static str, String) {
    let id = row.get("id").and_then(Value::as_i64).unwrap_or(0);
    let logs = state.db.list_delivery_logs_for_profile(profile, 300);
    if let Some(log) = logs.iter().find(|l| l.get("job_id").and_then(Value::as_i64) == Some(id)) {
        let status = log.get("status").and_then(Value::as_str).unwrap_or("");
        match status {
            "SENT" | "DELIVERED" => {
                let text_sent = log.get("text_sent").and_then(Value::as_bool).unwrap_or(true);
                let image_status = log.get("image_status").and_then(Value::as_str).unwrap_or("NONE");
                if !text_sent || image_status == "UNKNOWN" {
                    return (
                        "PARTIAL",
                        "仅部分内容确认送达，未收到完整平台回执，为防重复未自动补发，请打开原页核实"
                            .to_string(),
                    );
                }
                return ("SENT", "已确认发送首招呼".to_string());
            }
            "UNKNOWN" => {
                return (
                    "RECEIPT_UNKNOWN",
                    "已尝试发送但未收到平台回执，为防重复未自动补发，请打开原页核实"
                        .to_string(),
                );
            }
            "PREPARED" | "PENDING" => {
                return (
                    "PREPARED_HANDOFF",
                    "已打开聊天页但未收到平台发送回执，为防重复未自动补发，请打开原页核实"
                        .to_string(),
                );
            }
            "FAILED" => {
                return ("DRAFT_FAILED", "发送失败，未确认送达，请人工核实".to_string());
            }
            _ => {}
        }
    }
    let filter_status = row.get("filter_status").and_then(Value::as_str).unwrap_or("PASS");
    if filter_status != "PASS" {
        let reason = row.get("filter_reason").and_then(Value::as_str).unwrap_or("");
        return (
            "FILTERED_OUT",
            if reason.trim().is_empty() {
                "岗位未通过筛选，未发送".to_string()
            } else {
                format!("岗位未通过筛选（{}），未发送", reason.trim())
            },
        );
    }
    let job_status = row.get("status").and_then(Value::as_str).unwrap_or("NEW");
    if job_status == "PREPARED" {
        return (
            "PREPARED_HANDOFF",
            "已打开聊天页但未收到平台发送回执，为防重复未自动补发，请打开原页核实"
                .to_string(),
        );
    }
    (
        "NOT_SELECTED_CAP",
        "本轮自动打招呼已达发送上限或未排入发送队列，未发起打招呼".to_string(),
    )
}

fn mark_remaining_not_selected(run: &Run, jobs: &[Value], start: usize) {
    for job in jobs.iter().skip(start) {
        if let Some(id) = extract_job_id(job) {
            if !run.has_outcome(id) {
                run.record_outcome(
                    id,
                    "NOT_SELECTED_CAP",
                    "本轮自动打招呼已达发送上限或未排入发送队列，未发起打招呼",
                );
            }
        }
    }
}

/// 完成本轮桌面首招呼：仅处理手动本轮新插入的岗位 DB 行。
pub async fn finish(run: &mut Run, state: &crate::api::AppState, jobs: Vec<Value>) {
    let active_profile = state.db.active_profile_id();
    if jobs.is_empty() {
        run.log("本轮没有新插入岗位，跳过首招呼");
        run.set_zero_reason("本轮没有新插入岗位，跳过首招呼");
        return;
    }
    let inserted_at = now_iso_ms();
    let custom_bin = state
        .db
        .get_settings()
        .get("ego_browser_path")
        .cloned()
        .unwrap_or_default();

    let allowed = state
        .db
        .get_setting("auto_greet_platforms")
        .and_then(|s| serde_json::from_str::<Vec<String>>(&s).ok())
        .unwrap_or_default();
    let one_attempt = one_attempt_limit_active();
    let mut boss_unavailable = false;
    for (index, job) in jobs.iter().enumerate() {
        if run.reached_max_sends() {
            if let Some(limit) = run.max_sends {
                run.log(&format!(
                    "已连续成功发送 {limit} 条，达到本轮自动首招呼上限，自动停止"
                ));
            }
            mark_remaining_not_selected(run, &jobs, index);
            break;
        }
        if run.is_stopped() {
            run.log("已停止，不再处理后续岗位");
            run.set_zero_reason("已停止，不再处理后续岗位");
            mark_remaining_not_selected(run, &jobs, index);
            break;
        }
        let Some(row) = extract_job_id(job).and_then(|id| state.db.get_job_by_id(id)) else {
            continue;
        };
        let platform = row["platform"].as_str().unwrap_or("");
        let id = row["id"].as_i64().unwrap_or(0);
        let job_profile = row
            .get("account_profile_id")
            .and_then(Value::as_str)
            .unwrap_or("");
        if !job_profile.is_empty() && job_profile != active_profile {
            run.record(platform, "PROFILE_MISMATCH", id, "");
            run.record_outcome(
                id,
                "PROFILE_MISMATCH",
                &format!("岗位归属账号 {job_profile} 与当前账号 {active_profile} 不一致，未发送"),
            );
            continue;
        }
        if platform == "boss" && boss_unavailable {
            run.record(platform, "SKIPPED_BREAKER", id, "");
            run.record_outcome(
                id,
                "PLATFORM_BREAKER",
                "BOSS 连续预检/拟稿失败，本轮暂停该渠道，未发送",
            );
            continue;
        }
        if !allowed.iter().any(|p| p == platform)
            || !state
                .db
                .get_platform_sync_states()
                .iter()
                .any(|s| s["platform"] == platform && s["enabled"] == true)
        {
            run.record(platform, "DISABLED", id, "");
            run.record_outcome(id, "PLATFORM_DISABLED", "平台未启用或不在自动打招呼平台列表，未发送");
            continue;
        }
        if state
            .db
            .get_platform_sync_states()
            .iter()
            .any(|s| s["platform"] == platform && s["breaker_active"] == true)
        {
            run.record(platform, "SKIPPED_BREAKER", id, "");
            run.record_outcome(id, "PLATFORM_BREAKER", "平台今日防封熔断生效中，未发送");
            continue;
        }
        let profile = active_profile.clone();
        let count = state
            .db
            .count_today_deliveries_by_platform(&profile)
            .get(platform)
            .copied()
            .unwrap_or(0);
        if count
            >= state
                .db
                .get_platform_daily_limits()
                .get(platform)
                .copied()
                .unwrap_or(0)
        {
            run.record(platform, "LIMIT", id, "");
            run.record_outcome(id, "DAILY_LIMIT_REACHED", "平台今日发送额度已达上限，未发送");
            continue;
        }
        let before = run.sent_count();
        let result = process_one(run, state, &custom_bin, job, index, &inserted_at).await;
        if !run.has_outcome(id) {
            let (code, reason) = derive_job_outcome(state, &row, &profile);
            let last_log = status()["logs"]
                .as_array()
                .and_then(|logs| {
                    logs.iter().rev().find_map(|v| {
                        let line = v.as_str().unwrap_or("");
                        (line.contains(&format!("岗位 {id}")) || line.contains(&format!("岗位 id={id}")))
                            .then(|| line.to_string())
                    })
                })
                .unwrap_or_default();
            let (final_code, final_reason) = if last_log.contains("生成招呼语失败") {
                ("DRAFT_FAILED", last_log)
            } else if last_log.contains("熔断") || last_log.contains("风控") {
                ("PLATFORM_BREAKER", last_log)
            } else if last_log.contains("历史") || last_log.contains("重复") || last_log.contains("同公司") {
                ("COMPANY_DEDUP", last_log)
            } else if !last_log.is_empty() && code == "NOT_SELECTED_CAP" {
                (classify_skip_outcome(&last_log), last_log)
            } else {
                (code, reason)
            };
            run.record_outcome(id, final_code, &final_reason);
        }
        if platform == "boss"
            && result.is_err()
            && (run
                .consecutive_probe_failures
                .load(std::sync::atomic::Ordering::SeqCst)
                >= MAX_CONSECUTIVE_PROBE_FAILURES
                || run
                    .consecutive_draft_failures
                    .load(std::sync::atomic::Ordering::SeqCst)
                    >= MAX_CONSECUTIVE_DRAFT_FAILURES)
        {
            boss_unavailable = true;
            run.record(platform, "PREPARED_HANDOFF", id, "");
            run.log("BOSS 只读预检或拟稿连续失败，暂停该渠道，继续其他平台");
            continue;
        }
        let recorded = status()["platformResults"][platform]["receipts"]
            .as_array()
            .is_some_and(|a| a.iter().any(|r| r["jobId"] == id));
        if !recorded {
            run.record(
                platform,
                if run.sent_count() > before {
                    "SENT"
                } else if result.is_err() {
                    "STOPPED"
                } else {
                    "SKIPPED"
                },
                id,
                "",
            );
        } else {
            run.publish();
        }
        match result {
            Ok(true) => {
                if run.reached_max_sends() {
                    if let Some(limit) = run.max_sends {
                        run.log(&format!(
                            "已连续成功发送 {limit} 条，达到本轮自动首招呼上限，自动停止"
                        ));
                    }
                    mark_remaining_not_selected(run, &jobs, index + 1);
                    break;
                }
                if one_attempt && run.one_attempt_spent.load(std::sync::atomic::Ordering::SeqCst) {
                    run.log("单岗验收限制：已有 1 个岗位到达 manualReserve，不再处理后续岗位");
                    mark_remaining_not_selected(run, &jobs, index + 1);
                    break;
                }
            }
            Ok(false) => {
                if one_attempt && run.one_attempt_spent.load(std::sync::atomic::Ordering::SeqCst) {
                    run.log("单岗验收限制：已有 1 个岗位到达 manualReserve，不再处理后续岗位");
                    mark_remaining_not_selected(run, &jobs, index + 1);
                    break;
                }
            }
            Err(reason) => {
                run.log(&format!("停止: {reason}"));
                run.set_zero_reason(&format!("停止: {reason}"));
                run.request_stop(&reason);
                mark_remaining_not_selected(run, &jobs, index + 1);
                break;
            }
        }
    }
    // Ensure every batch job has an explicit outcome row.
    for job in &jobs {
        if let Some(id) = extract_job_id(job) {
            if !run.has_outcome(id) {
                let row = state.db.get_job_by_id(id).unwrap_or_else(|| job.clone());
                let (code, reason) = derive_job_outcome(state, &row, &active_profile);
                run.record_outcome(id, code, &reason);
            }
        }
    }
    if let Some(run_id) = run.patrol_run_id() {
        let _ = state
            .db
            .insert_patrol_outcomes(run_id, &active_profile, &run.outcomes());
    }
    run.log("本轮首招呼流程结束");
}

#[cfg(test)]
mod tests {
    use super::*;

    // Tests that exercise the process-global auto-greet run state must not
    // overlap each other when the test harness runs in parallel.
    static GLOBAL_RUN_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn one_attempt_env_and_skip_reason_are_strict() {
        assert!(one_attempt_limit_enabled(Some("1")));
        assert!(!one_attempt_limit_enabled(Some("true")));
        assert!(!one_attempt_limit_enabled(None));
        assert_eq!(probe_skip_reason(&json!({"reason":"ALREADY_CONTACTED"}), "SKIP"), "ALREADY_CONTACTED");
        assert_eq!(probe_skip_reason(&json!({}), "MISSING_HR_ID"), "MISSING_HR_ID");
    }

    #[test]
    fn only_skip_missing_hr_for_matching_readonly_probe() {
        let work = json!({"jobId":"abc","company":"示例","title":"测试"});
        let probe = json!({"jobId":"abc","company":"示例","title":"测试","mode":"probe",
            "status":"UNKNOWN","reason":"MISSING_HR_ID","textSent":false,"imageSent":false});
        assert!(missing_hr_on_readonly_probe(&probe, &work));
        for (field, value) in [
            ("mode", json!("send")), ("status", json!("RISK")), ("jobId", json!("def")),
            ("reason", json!("HR_ID_CONFLICT")), ("reason", json!("CHECK_ACCOUNT")),
            ("textSent", json!(true)), ("imageSent", Value::Null), ("hrId", json!("hr")),
        ] {
            let mut other = probe.clone();
            other[field] = value;
            assert!(!missing_hr_on_readonly_probe(&other, &work));
        }
    }

    #[test]
    fn result_marker_survives_interleaved_tool_logs_for_probe_and_send() {
        let probe_noise = "[ego] start\nRESULT_JSON:{\"status\":\"READY\",\"hrId\":\"hr-1\"}\n[ego] tool log: cleanup done\n";
        assert_eq!(
            parse_result_marker_json(probe_noise).unwrap()["status"],
            "READY"
        );
        let send_noise = "noise\n  RESULT_JSON:{\"status\":\"SENT\",\"textSent\":true,\"imageSent\":false,\"hrId\":\"hr-1\",\"jobId\":\"j1\"}\n[ego] handoff log\n[ego] another log";
        let sent = parse_result_marker_json(send_noise).unwrap();
        assert_eq!(sent["status"], "SENT");
        assert_eq!(sent["textSent"], true);
        assert_eq!(sent["imageSent"], false);
    }

    #[test]
    fn result_marker_rejects_missing_conflicting_and_corrupt_output() {
        assert!(parse_result_marker_json("").is_err());
        assert!(parse_result_marker_json("{\"status\":\"READY\"}\n").is_err());
        assert!(
            parse_result_marker_json("[log] text RESULT_JSON:{\"status\":\"READY\"}\n").is_err()
        );
        assert!(parse_result_marker_json("RESULT_JSON:\n").is_err());
        assert!(parse_result_marker_json("RESULT_JSON:{broken\n").is_err());
        assert!(parse_result_marker_json("RESULT_JSON:[1,2]\n").is_err());
        assert!(parse_result_marker_json(
            "RESULT_JSON:{\"status\":\"READY\"}\nRESULT_JSON:{\"status\":\"SENT\"}\n"
        )
        .is_err());
        assert!(parse_result_marker_json(
            "RESULT_JSON:{\"status\":\"READY\"}\nRESULT_JSON:{broken\n"
        )
        .is_err());
        assert_eq!(
            parse_result_marker_json(
                "RESULT_JSON:{\"status\":\"READY\",\"hrId\":\"hr-1\"}\nRESULT_JSON:{\"hrId\":\"hr-1\",\"status\":\"READY\"}\n"
            )
            .unwrap()["status"],
            "READY"
        );
    }

    #[test]
    fn gate_and_ego_protocols_are_distinct() {
        let raw = "\u{feff}RESULT_JSON:{\"status\":\"READY\"}\r\n[123:cleanup]";
        let e = serde_json::from_str::<Value>(raw.lines().last().unwrap()).unwrap_err();
        assert_eq!(e.column(), 5);
        assert_eq!(parse_result_marker_json(raw).unwrap()["status"],"READY");
        assert!(parse_gate_output(raw).is_err());
        assert!(parse_gate_output("{\"ok\":true}\n{\"ok\":false}").is_err());
        assert_eq!(parse_gate_output("\u{feff}{\"ok\":true}\r\n").unwrap()["ok"],true);
        assert!(parse_result_marker_json("{\"ok\":true}").is_err());
    }
    #[test]
    fn work_validation_and_script_args_whitelist_fields() {
        let work = json!({
            "url": "https://www.zhipin.com/job_detail/x.html",
            "jobId": "job-1",
            "accountId": "acc-1",
            "company": "示例公司",
            "title": "软件测试工程师",
            "city": "深圳",
            "jd": "负责接口自动化测试",
            "salary": "10-12K",
            "attachments": ["resume.pdf"],
        });
        validate_work(&work).unwrap();
        let args = build_script_args(
            &work,
            "probe",
            "",
            "",
            Path::new("C:/tmp/stop.flag"),
            "auto-greet-space-1",
        );
        assert_eq!(args["mode"], "probe");
        assert_eq!(args["profileId"], work["accountId"]);
        assert_eq!(build_gate_payload(&work, "hr", "search", "insert")["profileId"], work["accountId"]);
        assert_eq!(args["space"], "auto-greet-space-1");
        assert_eq!(args["stopFile"], "C:/tmp/stop.flag");
        assert!(args.get("attachments").is_none());
        assert_eq!(args.as_object().unwrap().len(), 14);

        let missing = json!({ "url": "u" });
        assert!(validate_work(&missing).is_err());
    }

    #[test]
    fn gate_payload_contains_required_verified_fields() {
        let work = json!({
            "url": "u", "jobId": "j1", "accountId": "a1", "company": "c",
            "title": "软件测试工程师", "city": "深圳", "jd": "接口测试", "salary": "9-12K"
        });
        let p = build_gate_payload(
            &work,
            "hr-1",
            "2026-12-23T01:00:00.000Z",
            "2026-12-23T01:00:01.000Z",
        );
        for key in [
            "searchAt",
            "insertedAt",
            "jobId",
            "hrId",
            "company",
            "title",
            "city",
            "jd",
            "salary",
            "historyClear",
            "targetVerified",
            "accountVerified",
            "fresh",
            "newChat",
        ] {
            assert!(p.get(key).is_some(), "missing {key}");
        }
        assert_eq!(p["hrId"], "hr-1");
        assert_eq!(p["historyClear"], true);
        assert_eq!(p["newChat"], true);
    }

    #[test]
    fn new_round_and_cooldown_helpers() {
        assert!(is_new_in_round(
            "2026-12-23T01:00:00.500Z",
            "2026-12-23T01:00:00.000Z"
        ));
        assert!(!is_new_in_round(
            "2026-12-23T00:59:59.000Z",
            "2026-12-23T01:00:00.000Z"
        ));
        assert!(!is_new_in_round("bad", "2026-12-23T01:00:00.000Z"));

        let resp = json!({ "ok": false, "code": "COOLDOWN", "details": { "waitSeconds": 200 } });
        assert_eq!(cooldown_wait_secs(&resp), 180);
        let resp2 = json!({ "details": { "waitSeconds": 12 } });
        assert_eq!(cooldown_wait_secs(&resp2), 12);
        let resp3 = json!({});
        assert_eq!(cooldown_wait_secs(&resp3), 1);
    }

    #[test]
    fn run_is_single_instance_and_stop_writes_file() {
        let _guard = GLOBAL_RUN_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let run = begin().unwrap();
        assert!(begin().is_err());
        run.log("hello");
        let st = status();
        assert_eq!(st["running"], true);
        assert_eq!(st["stopped"], false);
        assert_eq!(st["sentCount"], 0);
        assert!(st["zeroSendReason"].is_null());
        assert!(st["logs"].as_array().unwrap().contains(&json!("hello")));

        run.log("跳过岗位 9：重复或非目标 (DUPLICATE)");
        assert_eq!(status()["sentCount"], 0);
        assert_eq!(status()["zeroSendReason"], json!("跳过岗位 9：重复或非目标 (DUPLICATE)"));
        run.note_sent();
        assert_eq!(status()["sentCount"], 1);
        assert!(status()["zeroSendReason"].is_null());

        let stopped = stop();
        assert_eq!(stopped["stopped"], true);
        assert!(run.stop_file.exists());
        assert_eq!(status()["stopped"], true);
        assert!(run.is_stopped());

        let stop_file = run.stop_file.clone();
        drop(run);
        let after_drop = status();
        assert_eq!(after_drop["running"], false);
        assert_eq!(after_drop["stopped"], false);
        assert_eq!(after_drop["sentCount"], 1);
        assert_eq!(stop()["ignored"], true);
        let _ = std::fs::remove_file(stop_file);

        let again = begin().unwrap();
        let next_round = status();
        assert_eq!(next_round["running"], true);
        assert_eq!(next_round["stopped"], false);
        assert_eq!(next_round["sentCount"], 0);
        assert!(next_round["zeroSendReason"].is_null());
        assert!(next_round["logs"].as_array().unwrap().is_empty());
        let sf2 = again.stop_file.clone();
        drop(again);
        assert_eq!(status()["stopped"], false);
        let _ = std::fs::remove_file(sf2);
    }

    fn temp_state(tag: &str) -> (std::path::PathBuf, std::sync::Arc<AppState>) {
        let dir = std::env::temp_dir().join(format!(
            "offer-auto-greet-{tag}-{}-{}",
            std::process::id(),
            rand::random::<u64>()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db = crate::db::Database::open_in_dir(&dir).unwrap();
        let state = std::sync::Arc::new(AppState::new(
            std::sync::Arc::new(db),
            std::sync::Arc::new(crate::api::NoopEventSink),
        ));
        (dir, state)
    }

    #[tokio::test]
    async fn trip_platform_marks_zhaopin_verification_required_breaker() {
        let _guard = GLOBAL_RUN_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (dir, state) = temp_state("zhaopin-verification-breaker");
        trip_platform(&state, "zhaopin", "VERIFICATION_REQUIRED");
        let states = state.db.get_platform_sync_states();
        let zhaopin = states
            .iter()
            .find(|s| s["platform"] == "zhaopin")
            .expect("zhaopin platform state");
        assert_eq!(zhaopin["status"], "VERIFICATION_REQUIRED");
        assert_eq!(zhaopin["breaker_active"], true);
        assert!(zhaopin["breaker_reason"]
            .as_str()
            .unwrap_or_default()
            .contains("VERIFICATION_REQUIRED"));
        let events = state.db.list_sync_events(10);
        assert!(events.iter().any(|e| {
            e["event_type"] == "BREAKER_TRIPPED" && e["platform"] == "zhaopin"
        }));
        drop(state);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn v2_shared_snapshot_and_platform_breaker_do_not_stop_other_channels() {
        let _guard = GLOBAL_RUN_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (dir, state) = temp_state("native-state");
        let mut run = begin_with_options(&state, false, Some(3)).unwrap();
        let path = dir.join("auto-greet-status.json");
        let snapshot = || serde_json::from_slice::<Value>(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(snapshot()["running"], true);
        trip_platform(&state, "liepin", "AUTH_EXPIRED");
        trip_platform(&state, "liepin", "AUTH_EXPIRED");
        assert_eq!(state.db.list_sync_events(10).len(), 1);
        let mut rows = Vec::new();
        for p in ["liepin", "job51"] {
            let (id, _) = state
                .db
                .upsert_job(&json!({"company_name":format!("虚构{p}"),"external_id":p,
                "platform":p,"job_title":"测试占位","filter_status":"FILTERED"}))
                .unwrap();
            rows.push(state.db.get_job_by_id(id).unwrap());
        }
        finish(&mut run, &state, rows).await;
        let s = snapshot();
        assert_eq!(s["platformResults"]["liepin"]["status"], "SKIPPED_BREAKER");
        run.record("liepin","AUTH_EXPIRED",12,"");
        run.record("liepin","SKIPPED_BREAKER",13,"");
        assert_eq!(snapshot()["platformResults"]["liepin"]["status"],"AUTH_EXPIRED");
        run.record("job51","PREPARED_HANDOFF",14,"offline-space");
        run.record("job51","SKIPPED",15,"");
        let handoff = snapshot()["platformResults"]["job51"]["receipts"].clone();
        assert!(handoff.as_array().unwrap().iter().any(|r| r["recovery"]["taskSpaceId"]=="offline-space"));
        assert_eq!(s["platformResults"]["job51"]["counts"]["SKIPPED"], 1);
        assert_eq!(s["sentCount"], 0);
        assert!(!run.is_stopped());
        drop(run);
        assert_eq!(snapshot()["running"], false);
        // Both requested channels are unavailable. No keywords or browser are needed.
        state.db.set_setting("auto_greet_platforms",r#"["liepin"]"#).unwrap();
        state.mark_desktop_mode();
        let report = crate::api::run_daily_patrol(&state,
            &json!({"autoGreet":true,"platforms":["liepin","job51"]})).await.unwrap();
        assert_eq!(report["status"],"SKIPPED");
        let stats = &report["autoGreet"]["platformResults"];
        assert_eq!(stats["liepin"]["recovery"]["action"],"open_external");
        assert_eq!(stats["job51"]["status"],"DISABLED");
        assert_eq!(report["autoGreet"]["sentCount"],0);
        drop(state);
        std::fs::remove_dir_all(dir).unwrap();
    }

    fn seed_test_job(db: &crate::db::Database, ext: &str) -> i64 {
        let (id, _) = db
            .upsert_job(&json!({
                "external_id": ext,
                "platform": "boss",
                "job_title": "测试开发工程师",
                "company_name": format!("虚构星海{}有限公司", ext),
                "city": "深圳",
                "salary_range": "10-12K",
                "experience_req": "1-3年",
                "jd_text": "负责软件产品的功能测试、接口自动化测试与测试用例设计，使用 Python 和 Playwright。",
                "job_url": format!("https://www.zhipin.com/job_detail/{ext}.html"),
                "source_profile_id": "Profile 1",
                "match_score": 88,
                "filter_status": "PASS",
                "apply_advice": "REVISE_FIRST",
                "risk_score": 10,
                "zone": "GREEN",
                "status": "NEW"
            }))
            .unwrap();
        id
    }

    fn search_at_before_now() -> String {
        (chrono::Utc::now() - chrono::Duration::seconds(60))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
    }

    fn pending_log(job_id: i64, company: &str, hr_key: &str) -> Value {
        json!({
            "job_id": job_id,
            "company_name": company,
            "job_title": "测试开发工程师",
            "track_key": "A",
            "profile_id": PROFILE_ID,
            "platform": "boss",
            "action": "FIRST_GREETING",
            "status": "PENDING",
            "greeting_text": "",
            "text_sent": false,
            "image_sent": false,
            "image_status": "NONE",
            "detail": "已取得发送锁，等待真实回执",
            "hr_key": hr_key,
            "proof": { "source": "auto_greet", "hr_key": hr_key, "outcome": "PENDING" }
        })
    }

    #[test]
    fn shared_claim_blocks_same_job_company_and_hr() {
        let tag = rand::random::<u64>();
        let job_id = 700_000_000 + (tag % 10_000_000) as i64;
        let company = format!("虚构并发星海{tag}有限公司");
        let hr_key = hr_key_hash(&format!("hr-{tag}"));
        let mut auto_claim = try_claim_delivery(job_id, &company, "", "auto").unwrap();

        let job_err = try_claim_delivery(job_id, "完全不同的公司", "", "manual").unwrap_err();
        assert!(job_err.contains("自动首招呼"), "{job_err}");
        let company_err =
            try_claim_delivery(job_id + 1, &company, "", "manual").unwrap_err();
        assert!(company_err.contains("自动首招呼"), "{company_err}");

        auto_claim.bind_hr_key(&hr_key).unwrap();
        let hr_err =
            try_claim_delivery(job_id + 2, "另一家无关公司", &hr_key, "manual").unwrap_err();
        assert!(hr_err.contains("HR"), "{hr_err}");

        drop(auto_claim);
        let _manual = try_claim_delivery(job_id, &company, &hr_key, "manual").unwrap();
    }

    #[tokio::test]
    async fn shared_async_delivery_lock_is_mutually_exclusive() {
        let guard = acquire_delivery_lock().await;
        assert!(DELIVERY_ASYNC_LOCK.try_lock().is_err());
        drop(guard);
        let guard = acquire_delivery_lock().await;
        assert!(DELIVERY_ASYNC_LOCK.try_lock().is_err());
        drop(guard);
    }

    #[test]
    fn sent_writeback_is_transactional_and_unknown_blocks_resend() {
        let (dir, state) = temp_state("writeback");
        let search_at = search_at_before_now();
        let id = seed_test_job(&state.db, "wb1");
        let company = state.db.get_job_by_id(id).unwrap()["company_name"]
            .as_str()
            .unwrap()
            .to_string();
        verify_db_fresh(&state, id, &company, &search_at, "").unwrap();

        let hr_key = hr_key_hash("hr-writeback");
        let pending_id = state
            .db
            .insert_delivery_log(&pending_log(id, &company, &hr_key))
            .unwrap();
        let conflict = state
            .db
            .find_greeting_conflict(id, &company, &hr_key, false)
            .unwrap();
        assert_eq!(conflict["status"], "PENDING");
        assert_eq!(conflict["scope"], "job");
        verify_db_fresh(&state, id, &company, &search_at, &hr_key).unwrap_err();

        let text = "您好，我做过接口自动化测试，熟悉 Python 和 Playwright，期待交流。";
        // 事务失败（记录 id 不匹配）必须回滚岗位更新。
        assert!(state
            .db
            .commit_first_greeting_sent(id, pending_id + 999, PROFILE_ID, text, &hr_key, "detail")
            .is_err());
        assert_eq!(state.db.get_job_by_id(id).unwrap()["status"], "NEW");

        // 未知回执：岗位不变、不写原文、不计送达，但阻止直接重发。
        state
            .db
            .mark_first_greeting_unknown(id, pending_id, &hr_key, "自动首招呼发送结果未确认（UNKNOWN）")
            .unwrap();
        let job_after_unknown = state.db.get_job_by_id(id).unwrap();
        assert_eq!(job_after_unknown["status"], "NEW");
        assert_eq!(job_after_unknown["platform_stage"], "");
        let logs = state.db.list_delivery_logs(50);
        let unknown_log = logs.iter().find(|l| l["id"] == json!(pending_id)).unwrap();
        assert_eq!(unknown_log["status"], "UNKNOWN");
        assert_eq!(unknown_log["text_sent"], false);
        assert_eq!(unknown_log["image_sent"], false);
        assert_eq!(unknown_log["greeting_text"], "");
        assert_eq!(state.db.count_today_deliveries(PROFILE_ID), 0);
        verify_db_fresh(&state, id, &company, &search_at, &hr_key).unwrap_err();

        // 新岗位：SENT 后事务更新岗位与 delivery_logs 真实原文/时间。
        let id2 = seed_test_job(&state.db, "wb2");
        let company2 = state.db.get_job_by_id(id2).unwrap()["company_name"]
            .as_str()
            .unwrap()
            .to_string();
        let hr_key2 = hr_key_hash("hr-writeback-2");
        let pending_id2 = state
            .db
            .insert_delivery_log(&pending_log(id2, &company2, &hr_key2))
            .unwrap();
        let res = state
            .db
            .commit_first_greeting_sent(
                id2,
                pending_id2,
                PROFILE_ID,
                text,
                &hr_key2,
                "自动首招呼已确认发送（原文与时间已落库）",
            )
            .unwrap();
        assert_eq!(res["status"], "SENT");
        assert_eq!(res["job_id"], json!(id2));
        let job2 = state.db.get_job_by_id(id2).unwrap();
        assert_eq!(job2["status"], "DELIVERED");
        assert_eq!(job2["platform_stage"], "仅沟通");
        assert_eq!(job2["platform_stage_key"],"CHATTING");
        assert_eq!(job2["boss_stage"], "CHATTING");
        assert_eq!(job2["assigned_profile_id"], PROFILE_ID);
        let logs = state.db.list_delivery_logs(50);
        let sent_log = logs.iter().find(|l| l["id"] == json!(pending_id2)).unwrap();
        assert_eq!(sent_log["status"], "SENT");
        assert_eq!(sent_log["action"], "FIRST_GREETING");
        assert_eq!(sent_log["greeting_text"], text);
        assert_eq!(sent_log["text_sent"], true);
        assert_eq!(sent_log["image_sent"], false);
        assert_eq!(sent_log["platform"], "boss");
        assert_eq!(sent_log["profile_id"], PROFILE_ID);
        assert!(sent_log["created_at"].as_str().unwrap().contains('T'));
        assert_eq!(sent_log["proof"]["hr_key"], hr_key2);
        assert!(!sent_log["detail"].as_str().unwrap().contains(text));
        assert_eq!(state.db.count_today_deliveries(PROFILE_ID), 1);
        verify_db_fresh(&state, id2, &company2, &search_at, &hr_key2).unwrap_err();
        // 已 SENT 的记录不能被再次提交为 SENT。
        assert!(state
            .db
            .commit_first_greeting_sent(id2, pending_id2, PROFILE_ID, text, &hr_key2, "again")
            .is_err());

        // 同 HR 跨公司也命中防重（只返回判定字段，不含原文）。
        let id3 = seed_test_job(&state.db, "wb3");
        let company3 = state.db.get_job_by_id(id3).unwrap()["company_name"]
            .as_str()
            .unwrap()
            .to_string();
        let hr_conflict = state
            .db
            .find_greeting_conflict(id3, &company3, &hr_key2, false)
            .unwrap();
        assert_eq!(hr_conflict["scope"], "hr");
        assert_eq!(hr_conflict["job_id"], json!(id2));
        assert!(hr_conflict.get("greeting_text").is_none());

        drop(state);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn manual_deliver_shares_claim_and_blocks_on_unknown_receipt() {
        let (dir, state) = temp_state("manual-share");
        let id = seed_test_job(&state.db, "ms1");
        let company = state.db.get_job_by_id(id).unwrap()["company_name"]
            .as_str()
            .unwrap()
            .to_string();
        let hr_key = hr_key_hash("hr-manual-share");
        state
            .db
            .insert_delivery_log(&pending_log(id, &company, &hr_key))
            .unwrap();
        let resp = crate::api::dispatch_desktop(
            state.clone(),
            "POST",
            &format!("/api/jobs/{id}/deliver"),
            "{}",
        )
        .await;
        assert_eq!(resp.status, 409);
        assert_eq!(resp.body["code"], "UNKNOWN_RECEIPT_PENDING");

        let id2 = seed_test_job(&state.db, "ms2");
        let company2 = state.db.get_job_by_id(id2).unwrap()["company_name"]
            .as_str()
            .unwrap()
            .to_string();
        let _auto_claim = try_claim_delivery(id2, &company2, "", "auto").unwrap();
        let resp2 = crate::api::dispatch_desktop(
            state.clone(),
            "POST",
            &format!("/api/jobs/{id2}/deliver"),
            "{}",
        )
        .await;
        assert_eq!(resp2.status, 409);
        assert_eq!(resp2.body["code"], "GREETING_IN_PROGRESS");

        drop(_auto_claim);
        drop(state);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn image_first_binds_current_uploaded_png_or_jpeg_and_cleans_private_snapshot() {
        let _guard = GLOBAL_RUN_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (dir, state) = temp_state("image-bind");
        assert!(read_current_resume_image(&state).is_err());
        assert!(begin_with_image_first(&state, true).is_err());

        let png_bytes = b"\x89PNG\r\n\x1a\nfictional-png-content";
        let asset_png = state.db.resume_dir(true).unwrap().join("resume-image.png");
        fs::write(&asset_png, png_bytes).unwrap();
        state
            .db
            .save_resume_image_meta("虚构简历.png", "resume-image.png", png_bytes.len() as u64, 1, 1).unwrap();

        {
            let run = begin_with_image_first(&state, true).unwrap();
            assert!(run.image_first);
            let binding = run.image.as_ref().unwrap();
            assert!(binding.snapshot_path.is_absolute());
            assert_ne!(binding.snapshot_path, asset_png);
            assert!(binding.snapshot_path.exists());
            assert_eq!(fs::read(&binding.snapshot_path).unwrap(), png_bytes);
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                assert_eq!(fs::metadata(&binding.snapshot_path).unwrap().permissions().mode() & 0o777, 0o600);
                assert_eq!(fs::metadata(&binding.snapshot_dir).unwrap().permissions().mode() & 0o777, 0o700);
            }
            run.verify_image_binding(&state).unwrap();
            // 运行中当前上传文件被替换必须停发，不能悄悄换图。
            fs::write(&asset_png, b"\x89PNG\r\n\x1a\nother-content").unwrap();
            assert!(run.verify_image_binding(&state).is_err());
            let snapshot_path = binding.snapshot_path.clone();
            let snapshot_dir = binding.snapshot_dir.clone();
            drop(run);
            assert!(!snapshot_path.exists());
            assert!(!snapshot_dir.exists());
        }

        // 扩展名与内容不一致、WebP、或目录外路径都必须拒绝。
        fs::write(&asset_png, &[0xFF, 0xD8, 0xFF, 0xE0]).unwrap();
        assert!(read_current_resume_image(&state).is_err());
        fs::write(&asset_png, b"RIFFxxxxWEBP").unwrap();
        assert!(read_current_resume_image(&state).is_err());

        let outside = dir.join("outside.png");
        fs::write(&outside, png_bytes).unwrap();
        let _ = state
            .db
            .set_setting("resume_image_path", outside.to_string_lossy().as_ref());
        assert!(read_current_resume_image(&state).is_err());

        let jpg_bytes = &[0xFF, 0xD8, 0xFF, 0xE0, 0x01, 0x02];
        let asset_jpg = state.db.resume_dir(true).unwrap().join("resume-image.jpg");
        fs::write(&asset_jpg, jpg_bytes).unwrap();
        let _ = state
            .db
            .set_setting("resume_image_path", "resume-image.jpg");
        {
            let run = begin_with_image_first(&state, true).unwrap();
            let binding = run.image.as_ref().unwrap();
            assert_eq!(binding.ext, "jpg");
            assert_eq!(fs::read(&binding.snapshot_path).unwrap(), jpg_bytes);
            run.verify_image_binding(&state).unwrap();
            drop(run);
        }

        drop(state);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn image_first_send_args_and_receipt_verdicts_fail_closed() {
        let mut args = json!({ "mode": "send" });
        apply_send_image_first_args(&mut args, false, None).unwrap();
        assert_eq!(args["imageFirst"], false);
        assert!(args.get("imagePath").is_none());

        let abs = std::env::temp_dir().join("offerrouter-img-path-check.png");
        apply_send_image_first_args(&mut args, true, Some(&abs)).unwrap();
        assert_eq!(args["imageFirst"], true);
        assert_eq!(args["imagePath"], json!(abs.to_string_lossy().replace('\\', "/")));
        assert!(apply_send_image_first_args(&mut args, true, Some(Path::new("relative.png"))).is_err());

        let evaluate = |v: Value, image_first: bool| evaluate_send_receipt(&v, "hr-1", "job-1", image_first);

        let ok = evaluate(
            json!({"status":"SENT","textSent":true,"imageSent":true,"imageStatus":"SENT","hrId":"hr-1","jobId":"job-1"}),
            true,
        );
        assert_eq!(ok.status, "SENT");
        assert_eq!(ok.image_sent, true);
        assert_eq!(ok.image_status, "SENT");

        for partial in [
            json!({"status":"SENT","textSent":false,"imageSent":true,"imageStatus":"SENT","hrId":"hr-1","jobId":"job-1"}),
            json!({"status":"UNKNOWN","textSent":false,"imageSent":true,"imageStatus":"SENT","hrId":"hr-1","jobId":"job-1"}),
        ] {
            let v = evaluate(partial, true);
            assert_eq!(v.status, "UNKNOWN");
            assert_eq!(v.image_sent, true);
            assert_eq!(v.image_status, "SENT");
        }

        for unknown in [
            json!({"status":"SENT","textSent":true,"imageSent":false,"imageStatus":"UNKNOWN","hrId":"hr-1","jobId":"job-1"}),
            json!({"status":"SENT","textSent":true,"imageSent":false,"hrId":"hr-1","jobId":"job-1"}),
            json!({"status":"SENT","textSent":true,"imageSent":"false","imageStatus":"SENT","hrId":"hr-1","jobId":"job-1"}),
            json!({"status":"SENT","textSent":true,"imageSent":true,"imageStatus":"NONE","hrId":"hr-1","jobId":"job-1"}),
        ] {
            let v = evaluate(unknown, true);
            assert_eq!(v.status, "UNKNOWN");
            assert_eq!(v.image_sent, false);
            assert_eq!(v.image_status, "UNKNOWN");
        }

        // 默认仅文字模式保留旧 JSON（无 imageStatus）兼容；若出现异常图片回执仍锁停。
        let old_text = evaluate(
            json!({"status":"SENT","textSent":true,"imageSent":false,"hrId":"hr-1","jobId":"job-1"}),
            false,
        );
        assert_eq!(old_text.status, "SENT");
        assert_eq!(old_text.image_sent, false);
        assert_eq!(old_text.image_status, "NONE");
        let text_only_image = evaluate(
            json!({"status":"SENT","textSent":true,"imageSent":true,"imageStatus":"SENT","hrId":"hr-1","jobId":"job-1"}),
            false,
        );
        assert_eq!(text_only_image.status, "UNKNOWN");
        assert_eq!(text_only_image.image_sent, true);
        assert_eq!(text_only_image.image_status, "SENT");
        let wrong_target = evaluate(
            json!({"status":"SENT","textSent":true,"imageSent":true,"imageStatus":"SENT","hrId":"hr-x","jobId":"job-1"}),
            true,
        );
        assert_eq!(wrong_target.status, "UNKNOWN");
        assert_eq!(wrong_target.image_sent, true);
        assert_eq!(wrong_target.image_status, "SENT");
    }

    #[test]
    fn db_persists_real_image_fields_and_unknown_image_first_stays_locked() {
        let (dir, state) = temp_state("image-db");
        let search_at = search_at_before_now();

        let id = seed_test_job(&state.db, "img-sent");
        let company = state.db.get_job_by_id(id).unwrap()["company_name"]
            .as_str()
            .unwrap()
            .to_string();
        let hr_key = hr_key_hash("hr-img-sent");
        let pending_id = state
            .db
            .insert_delivery_log(&pending_log(id, &company, &hr_key))
            .unwrap();
        let text = "您好，虚构候选人做过接口自动化测试。";
        state
            .db
            .commit_first_greeting_sent_with_image(
                id,
                pending_id,
                PROFILE_ID,
                text,
                &hr_key,
                "自动首招呼已确认发送（先图片后文字）",
                true,
                "SENT",
            )
            .unwrap();
        let sent_log = state
            .db
            .list_delivery_logs(50)
            .into_iter()
            .find(|l| l["id"] == json!(pending_id))
            .unwrap();
        assert_eq!(sent_log["status"], "SENT");
        assert_eq!(sent_log["image_sent"], true);
        assert_eq!(sent_log["image_status"], "SENT");
        assert_eq!(sent_log["text_sent"], true);
        assert_eq!(state.db.get_job_by_id(id).unwrap()["status"], "DELIVERED");

        let id2 = seed_test_job(&state.db, "img-partial");
        let company2 = state.db.get_job_by_id(id2).unwrap()["company_name"]
            .as_str()
            .unwrap()
            .to_string();
        let hr_key2 = hr_key_hash("hr-img-partial");
        let pending2 = state
            .db
            .insert_delivery_log(&pending_log(id2, &company2, &hr_key2))
            .unwrap();
        state
            .db
            .mark_first_greeting_unknown_with_image(
                id2,
                pending2,
                &hr_key2,
                "图片已发文字未确认，已锁停待核",
                true,
                "SENT",
            )
            .unwrap();
        let unknown_log = state
            .db
            .list_delivery_logs(50)
            .into_iter()
            .find(|l| l["id"] == json!(pending2))
            .unwrap();
        assert_eq!(unknown_log["status"], "UNKNOWN");
        assert_eq!(unknown_log["image_sent"], true);
        assert_eq!(unknown_log["image_status"], "SENT");
        assert_eq!(unknown_log["text_sent"], false);
        assert_eq!(unknown_log["greeting_text"], "");
        assert_eq!(state.db.get_job_by_id(id2).unwrap()["status"], "NEW");
        verify_db_fresh(&state, id2, &company2, &search_at, &hr_key2).unwrap_err();
        let conflict = state
            .db
            .find_greeting_conflict(id2, &company2, &hr_key2, false)
            .unwrap();
        assert_eq!(conflict["status"], "UNKNOWN");
        // 不能重复改回 PENDING/SENT 来洗白锁。
        assert!(state
            .db
            .commit_first_greeting_sent_with_image(
                id2,
                pending2,
                PROFILE_ID,
                text,
                &hr_key2,
                "重发",
                true,
                "SENT",
            )
            .is_err());
        // 不一致的图片状态被拒绝写入。
        assert!(state
            .db
            .mark_first_greeting_unknown_with_image(id2, pending2, &hr_key2, "bad", true, "NONE")
            .is_err());

        let id3 = seed_test_job(&state.db, "img-unknown");
        let company3 = state.db.get_job_by_id(id3).unwrap()["company_name"]
            .as_str()
            .unwrap()
            .to_string();
        let hr_key3 = hr_key_hash("hr-img-unknown");
        let pending3 = state
            .db
            .insert_delivery_log(&pending_log(id3, &company3, &hr_key3))
            .unwrap();
        state
            .db
            .mark_first_greeting_unknown_with_image(
                id3,
                pending3,
                &hr_key3,
                "图片发送结果不明，已锁停待核",
                false,
                "UNKNOWN",
            )
            .unwrap();
        let unknown3 = state
            .db
            .list_delivery_logs(50)
            .into_iter()
            .find(|l| l["id"] == json!(pending3))
            .unwrap();
        assert_eq!(unknown3["status"], "UNKNOWN");
        assert_eq!(unknown3["image_sent"], false);
        assert_eq!(unknown3["image_status"], "UNKNOWN");

        drop(state);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn image_first_authorization_is_desktop_manual_current_round_only() {
        let (dir, state) = temp_state("image-api");
        let denied = crate::api::dispatch(
            state.clone(),
            "POST",
            "/api/self-test-only",
            r#"{"autoGreetImageFirst":true}"#,
        )
        .await;
        assert_eq!(denied.status, 403);

        let without_greet = crate::api::dispatch_desktop(
            state.clone(),
            "POST",
            "/api/jobs/scrape",
            r#"{"autoGreetImageFirst":true,"query":"虚构测试"}"#,
        )
        .await;
        assert_eq!(without_greet.status, 409);
        assert!(without_greet.body["error"]
            .as_str()
            .unwrap_or("")
            .contains("明确手动首招呼"));

        // 未上传当前图片时，先图片再文字在启动浏览器前就拒绝。
        let missing_image = crate::api::dispatch_desktop(
            state.clone(),
            "POST",
            "/api/jobs/scrape",
            r#"{"autoGreet":true,"autoGreetImageFirst":true,"query":"虚构测试","profileId":"Profile 1"}"#,
        )
        .await;
        assert_eq!(missing_image.status, 409);
        let patrol_without_greet = crate::api::run_daily_patrol(
            &state,
            &json!({"autoGreetImageFirst":true}),
        )
        .await;
        assert!(patrol_without_greet.is_err());

        drop(state);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn gate_skip_codes_include_salary_not_intersect_only_for_job_skips() {
        for code in [
            "DUPLICATE",
            "JOB_EXCLUDED",
            "JOB_NOT_ALLOWED",
            "SALARY_INVALID",
            "SALARY_OUT_OF_RANGE",
            "SALARY_NOT_INTERSECT",
            "CITY_NOT_ALLOWED",
        ] {
            assert!(is_gate_skip_code(code), "{code}");
        }
        for code in [
            "PENDING",
            "RISK_STOPPED",
            "PRECONDITIONS_NOT_MET",
            "SEARCH_AT_INVALID",
            "INSERTED_AT_INVALID",
            "GATE_BUSY",
            "",
        ] {
            assert!(!is_gate_skip_code(code), "{code}");
        }
    }

    #[test]
    fn safe_draft_error_is_single_line_redacted_and_truncated() {
        let raw = format!(
            "line1\nline2\tBearer abc.def.ghi api_key=secret-value token: tok-123 sk-live-456 {}",
            "长".repeat(220)
        );
        let safe = safe_draft_error(&raw);
        assert!(!safe.contains('\n'));
        assert!(!safe.contains('\r'));
        assert!(!safe.contains('\t'));
        assert!(safe.contains("Bearer ***"), "{safe}");
        assert!(safe.contains("api_key=***"), "{safe}");
        assert!(safe.contains("token=***"), "{safe}");
        assert!(!safe.contains("abc.def.ghi"), "{safe}");
        assert!(!safe.contains("secret-value"), "{safe}");
        assert!(!safe.contains("tok-123"), "{safe}");
        assert!(!safe.contains("sk-live-456"), "{safe}");
        assert!(safe.contains("sk-***"), "{safe}");
        assert!(safe.chars().count() <= 120, "{}", safe.chars().count());
        assert!(safe.ends_with('…'));
        assert_eq!(safe_draft_error("  short\nerror  "), "short error");
    }

    #[test]
    fn draft_failure_skips_first_job_and_stops_on_consecutive_failure() {
        let _guard = GLOBAL_RUN_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let run = begin().unwrap();
        run.note_draft_failure(101, "draft_preview 失败\nsk-secret-value").unwrap();
        let st = status();
        let logs = st["logs"].as_array().unwrap();
        let last = logs.last().unwrap().as_str().unwrap();
        assert!(last.starts_with("跳过岗位 101：生成招呼语失败"), "{last}");
        assert!(last.contains("sk-***"), "{last}");
        assert!(!last.contains("sk-secret-value"), "{last}");
        assert!(!last.contains('\n'), "{last}");
        assert_eq!(st["running"], true);
        assert_eq!(st["stopped"], false);

        let err = run.note_draft_failure(102, "draft_preview 执行超时").unwrap_err();
        assert!(err.contains("连续 2 个岗位生成招呼语失败"), "{err}");
        drop(run);
    }

    #[test]
    fn script_resolver_finds_gate_and_copy_without_hardcoded_old_directory() {
        let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
        for name in ["offer-gate.mjs", "offer-copy.mjs"] {
            let found = resolve_script_path_from(name, None, None, None, None, None, manifest)
                .unwrap_or_else(|e| panic!("{name}: {e}"));
            assert!(found.is_file(), "{name}: {}", found.display());
            assert!(found.ends_with(Path::new("scripts").join(name)));
        }

        let root = std::env::temp_dir().join(format!(
            "offerrouter-script-resolve-{}-{}",
            std::process::id(),
            rand::random::<u64>()
        ));
        let app_dir = root.join("installed-app");
        let scripts_dir = app_dir.join("scripts");
        std::fs::create_dir_all(&scripts_dir).unwrap();
        let gate = scripts_dir.join("offer-gate.mjs");
        std::fs::write(&gate, "// fixture").unwrap();
        let found = resolve_script_path_from(
            "offer-gate.mjs",
            None,
            None,
            None,
            Some(&app_dir.join("OfferRouter.exe")),
            None,
            &root.join("missing-manifest"),
        )
        .unwrap();
        assert_eq!(found, gate);

        let resources_scripts = app_dir.join("resources").join("scripts");
        std::fs::create_dir_all(&resources_scripts).unwrap();
        let copy = resources_scripts.join("offer-copy.mjs");
        std::fs::write(&copy, "// fixture").unwrap();
        let found = resolve_script_path_from(
            "offer-copy.mjs",
            None,
            None,
            None,
            Some(&app_dir.join("OfferRouter.exe")),
            None,
            &root.join("missing-manifest"),
        )
        .unwrap();
        assert_eq!(found, copy);

        let err = resolve_script_path_from(
            "offer-gate.mjs",
            Some(root.join("missing.mjs").to_string_lossy().as_ref()),
            None,
            None,
            Some(&app_dir.join("OfferRouter.exe")),
            None,
            &root.join("missing-manifest"),
        )
        .unwrap_err();
        assert!(err.contains("OFFERROUTER_GATE_SCRIPT"), "{err}");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn patrol_gate_ignores_other_platform_breaker_and_errors_for_boss_auto_greet() {
        use crate::api::evaluate_patrol_auto_greet_gate;
        let ok = json!({
            "boss": { "status": "OK" },
            "job51": { "status": "SKIPPED_BREAKER" },
            "zhaopin": { "status": "ERROR" }
        });
        let gate = evaluate_patrol_auto_greet_gate("OK", ok.as_object());
        assert!(!gate.risk);
        assert!(gate.boss_ready);
        assert_eq!(gate.failures, vec!["zhaopin:ERROR".to_string()]);

        let boss_failed = json!({ "boss": { "status": "FAILED" }, "job51": { "status": "SKIPPED_BREAKER" } });
        let gate = evaluate_patrol_auto_greet_gate("OK", boss_failed.as_object());
        assert!(!gate.risk);
        assert!(!gate.boss_ready);
        assert_eq!(gate.failures, vec!["boss:FAILED".to_string()]);

        let verify_other = json!({ "boss": { "status": "OK" }, "job51": { "status": "VERIFICATION_REQUIRED" } });
        let gate = evaluate_patrol_auto_greet_gate("OK", verify_other.as_object());
        assert!(!gate.risk);
        assert!(gate.boss_ready);

        let auth_expired = json!({ "boss": { "status": "OK" }, "zhaopin": { "status": "AUTH_EXPIRED" } });
        let gate = evaluate_patrol_auto_greet_gate("OK", auth_expired.as_object());
        assert!(!gate.risk);

        let top_risk = json!({ "boss": { "status": "OK" } });
        assert!(evaluate_patrol_auto_greet_gate("VERIFICATION_REQUIRED", top_risk.as_object()).risk);
        assert!(evaluate_patrol_auto_greet_gate("AUTH_EXPIRED", top_risk.as_object()).risk);

        let no_boss = json!({ "zhaopin": { "status": "SKIPPED_BREAKER" } });
        let gate = evaluate_patrol_auto_greet_gate("OK", no_boss.as_object());
        assert!(!gate.risk);
        assert!(gate.boss_ready);
        assert!(gate.failures.is_empty());

        let missing = evaluate_patrol_auto_greet_gate("OK", None);
        assert!(!missing.risk);
        assert!(!missing.boss_ready);
    }

    #[test]
    fn max_sends_env_merge_and_reached_limit() {
        assert_eq!(resolve_max_sends(Some(20), None), Some(20));
        assert_eq!(resolve_max_sends(Some(20), Some("12")), Some(12));
        assert_eq!(resolve_max_sends(Some(8), Some("12")), Some(8));
        assert_eq!(resolve_max_sends(None, Some("20")), Some(20));
        assert_eq!(resolve_max_sends(Some(20), Some("0")), Some(20));
        assert_eq!(resolve_max_sends(Some(20), Some("51")), Some(20));
        assert_eq!(resolve_max_sends(Some(20), Some("abc")), Some(20));
        assert_eq!(resolve_max_sends(None, Some(" 7 ")), Some(7));
        assert_eq!(resolve_max_sends(Some(100), None), Some(50));
        assert_eq!(crate::api::parse_auto_greet_max(Some(&json!(20))), Some(20));
        assert_eq!(crate::api::parse_auto_greet_max(Some(&json!("20"))), Some(20));
        assert_eq!(crate::api::parse_auto_greet_max(Some(&json!(99))), Some(50));
        assert_eq!(crate::api::parse_auto_greet_max(Some(&json!(0))), None);
        assert_eq!(crate::api::parse_auto_greet_max(Some(&json!(-3))), None);
        assert_eq!(crate::api::parse_auto_greet_max(None), None);

        let (dir, state) = temp_state("max-sends");
        let _guard = GLOBAL_RUN_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        std::env::set_var("OFFERROUTER_AUTO_GREET_MAX_SENDS", "12");
        let run = begin_with_options(&state, false, Some(20)).unwrap();
        assert_eq!(run.max_sends, Some(12));
        assert_eq!(status()["maxSends"], json!(12));
        drop(run);
        std::env::remove_var("OFFERROUTER_AUTO_GREET_MAX_SENDS");

        let run = begin_with_options(&state, false, Some(2)).unwrap();
        assert_eq!(run.max_sends, Some(2));
        assert!(!run.reached_max_sends());
        run.note_sent();
        assert!(!run.reached_max_sends());
        run.note_sent();
        assert!(run.reached_max_sends());
        assert_eq!(status()["maxSends"], json!(2));
        run.log("已连续成功发送 2 条，达到本轮自动首招呼上限，自动停止");
        assert!(status()["zeroSendReason"].is_null());
        drop(run);

        let compat = begin().unwrap();
        assert_eq!(compat.max_sends, None);
        assert_eq!(status()["maxSends"], Value::Null);
        assert!(!compat.reached_max_sends());
        drop(compat);

        drop(state);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cooldown_boundary_buffer_allows_final_short_wait() {
        assert_eq!(cooldown_wait_secs(&json!({"details":{"waitSeconds":200}})), 180);
        assert_eq!(cooldown_sleep_secs(180, 0).unwrap(), 181);
        assert_eq!(cooldown_sleep_secs(1, 181).unwrap(), 2);
        assert_eq!(cooldown_sleep_secs(180, 181).unwrap(), 19);
        assert_eq!(cooldown_sleep_secs(180, 199).unwrap(), 1);
        let err = cooldown_sleep_secs(1, 200).unwrap_err();
        assert!(err.contains("200"), "{err}");
        assert!(cooldown_sleep_secs(180, 250).is_err());
    }
}
