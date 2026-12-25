//! 桌面端本轮自动首招呼编排。
//!
//! 规则：
//! - 全进程单实例（RAII，`Run` drop 释放）。
//! - 只处理本轮新插入的 DB 岗位行；同一 `Profile 1` 串行。
//! - 与手动 deliver 共用跨 await 发送锁，并按岗位/公司/HR 哈希做占用与历史防重。
//! - probe -> gate manualCheck -> draft -> 重读 DB 核历史/状态 -> manualReserve -> PENDING 记录 -> send -> receipt。
//! - 仅脚本核实 SENT 后事务写入岗位已沟通与 delivery_logs 真实原文/时间；未确认回执写 UNKNOWN 锁停，不伪造送达。
//! - 任何异常停止；不发送附件、不回退、不重发。
//! - gate 脚本为生产目录固定绝对路径，与定时任务共用；不修改脚本、不覆盖时钟相关环境变量。

use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Mutex, OnceLock};

use serde_json::{json, Value};
use tokio::io::AsyncWriteExt;

use crate::api::AppState;

const NODE_EXE: &str = "node";
/// 与定时任务共用的生产 gate 脚本（固定绝对路径，不切换目录/时钟）。
const GATE_SCRIPT: &str =
    "C:/Users/Shawn/.gemini/antigravity/scratch/boss-ai-router/scripts/offer-gate.mjs";
pub(crate) const AUTO_GREET_JS: &str = include_str!("../ego_scripts/auto_greet.js");
const PROFILE_ID: &str = "Profile 1";
const EGO_KIND: &str = "INTERACTIVE";

const PROBE_TIMEOUT_SECS: u64 = 90;
const SEND_TIMEOUT_SECS: u64 = 90;
const MAX_COOLDOWN_SECS: u64 = 180;
const MAX_LOGS: usize = 500;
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
    running: bool,
    stopped: bool,
    logs: Vec<String>,
    run_id: String,
    stop_file: PathBuf,
    sent_count: usize,
    zero_reason: String,
}

impl Default for GlobalState {
    fn default() -> Self {
        Self {
            running: false,
            stopped: false,
            logs: Vec::new(),
            run_id: String::new(),
            stop_file: PathBuf::new(),
            sent_count: 0,
            zero_reason: String::new(),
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
    run_id: String,
    search_at: String,
    stop_file: PathBuf,
    ticket: Mutex<Option<String>>,
    one_attempt_spent: std::sync::atomic::AtomicBool,
    image_first: bool,
    image: Option<RunImageBinding>,
}

impl Run {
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
    let assets_dir = fs::canonicalize(&state.db.resume_assets_dir)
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

fn begin_inner(state: Option<&AppState>, image_first: bool) -> Result<Run, String> {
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

    g.running = true;
    g.stopped = false;
    g.logs.clear();
    g.sent_count = 0;
    g.zero_reason.clear();
    g.run_id = run_id.clone();
    g.stop_file = stop_file.clone();
    drop(g);

    Ok(Run {
        run_id,
        search_at,
        stop_file,
        ticket: Mutex::new(None),
        one_attempt_spent: std::sync::atomic::AtomicBool::new(false),
        image_first,
        image,
    })
}

/// 开始一轮桌面首招呼；单实例，默认仅文字（不启用先图片再文字）。
pub fn begin() -> Result<Run, String> {
    begin_inner(None, false)
}

/// 开始一轮桌面首招呼，仅在明确手动本轮授权时启用先图片再文字并绑定当前上传图片。
pub fn begin_with_image_first(state: &AppState, image_first: bool) -> Result<Run, String> {
    begin_inner(if image_first { Some(state) } else { None }, image_first)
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
                "running": g.running,
                "logs": g.logs.clone(),
                "stopped": stop_requested,
                "sentCount": g.sent_count,
                "zeroSendReason": zero_reason,
            })
        }
        Err(_) => json!({ "running": false, "logs": [], "stopped": true, "sentCount": 0, "zeroSendReason": Value::Null }),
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
    if !matches!(status, "" | "NEW") {
        return Err(format!("岗位状态为 {status}，非新岗位"));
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
    if let Some(conflict) = state
        .db
        .find_greeting_conflict(job_id, &cname, hr_key, true)
    {
        let scope = conflict.get("scope").and_then(|v| v.as_str()).unwrap_or("job");
        let st = conflict.get("status").and_then(|v| v.as_str()).unwrap_or("");
        let prefix = match scope {
            "job" => "该岗位已有投递/沟通记录",
            "company" => "同公司已有历史投递/沟通记录",
            _ => "同 HR 已有历史投递/沟通记录",
        };
        if matches!(st, "PENDING" | "UNKNOWN") {
            return Err(format!("{prefix}（上次结果未确认，禁止直接重发）"));
        }
        return Err(prefix.to_string());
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
        "profileId": PROFILE_ID,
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
        "searchAt": search_at,
        "insertedAt": inserted_at,
        "jobId": work_string(work, "jobId"),
        "hrId": hr_id,
        "company": work_string(work, "company"),
        "title": work_string(work, "title"),
        "city": work_string(work, "city"),
        "jd": work_string(work, "jd"),
        "salary": work_string(work, "salary"),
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
    let mut cmd = std::process::Command::new(NODE_EXE);
    cmd.arg(GATE_SCRIPT)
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

async fn run_gate_async(payload: &Value) -> Result<Value, String> {
    let data = serde_json::to_vec(payload).map_err(|e| format!("序列化 gate 请求失败: {e}"))?;
    let mut cmd = tokio::process::Command::new(NODE_EXE);
    cmd.kill_on_drop(true);
    cmd.arg(GATE_SCRIPT)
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

/// gate manualCheck；遇 COOLDOWN 最多等待 180 秒且可取消。返回 None 表示被取消。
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
        if matches!(
            code,
            "DUPLICATE"
                | "JOB_EXCLUDED"
                | "JOB_NOT_ALLOWED"
                | "SALARY_INVALID"
                | "SALARY_OUT_OF_RANGE"
                | "CITY_NOT_ALLOWED"
        ) {
            run.log(&format!(
                "跳过 {} · {}：重复或非目标 ({code})",
                base["company"], base["title"]
            ));
            return Ok(None);
        }
        if code == "COOLDOWN" {
            if waited >= MAX_COOLDOWN_SECS {
                return Err("gate COOLDOWN 等待已达 180 秒上限".to_string());
            }
            let wait = cooldown_wait_secs(&resp).min(MAX_COOLDOWN_SECS - waited);
            run.log(&format!("gate 冷却中，等待 {wait} 秒（可取消）"));
            if !sleep_cancellable(run, wait).await {
                run.log("冷却等待已取消");
                return Ok(None);
            }
            waited += wait;
            continue;
        }
        let msg = resp.get("message").and_then(|v| v.as_str()).unwrap_or("");
        return Err(format!("gate manualCheck 未通过: {code} {msg}")
            .trim()
            .to_string());
    }
}

async fn send_receipt(ticket: &str, status: &str) -> Result<Value, String> {
    let payload = json!({
        "action": "receipt",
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
    match send_receipt(ticket, "unknown").await {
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
        "桌面本轮首招呼探测 (Profile 1)"
    } else {
        "桌面本轮首招呼发送 (Profile 1)"
    };
    crate::ego::run_ego_script_in_slot(
        &state.slots,
        PROFILE_ID,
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
    if run.image_first {
        run.verify_image_binding(state)?;
    }
    let initial_row = state
        .db
        .get_job_by_id(job_id)
        .ok_or_else(|| format!("DB 中不存在岗位 {job_id}"))?;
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
    let db_row = state
        .db
        .get_job_by_id(job_id)
        .ok_or_else(|| format!("DB 中不存在岗位 {job_id}"))?;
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
        Err(reason) if reason.starts_with("BOSS 账号状态") || reason.contains("熔断") => {
            run.risk();
            return Err(reason);
        }
        Err(reason) => {
            run.log(&format!("跳过岗位 {job_id}：{reason}"));
            return Ok(false);
        }
    };
    validate_work(&qualified)?;
    let title = work_string(&qualified, "title");
    let company = work_string(&qualified, "company");
    run.log(&format!(
        "开始处理岗位「{title}」@「{company}」(id={job_id})"
    ));

    // 2) probe：同 Profile 1 串行，独立任务空间。
    let space = format!("auto-greet-{}-{}", run.run_id, index + 1);
    let guard = run_gate_async(&json!({"action":"manualStatus"})).await?;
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
    let (combined, timed_out, cancelled) = run_ego_greet(
        run,
        state,
        custom_bin,
        "probe",
        probe_args,
        PROBE_TIMEOUT_SECS,
    )
    .await
    .map_err(|e| format!("probe 脚本异常: {e}"))?;
    if cancelled {
        return Err("probe 已取消".to_string());
    }
    if timed_out {
        return Err("probe 超时".to_string());
    }
    let probe = parse_result_marker_json(&combined).map_err(|e| format!("首招呼只读预检失败，未执行发送：{e}"))?;
    let probe_status = probe
        .get("status")
        .and_then(|v| v.as_str())
        .unwrap_or("UNKNOWN");
    match probe_status {
        "READY" => {}
        "SKIP" => {
            run.log(&format!("跳过岗位 {job_id}：{}", probe_skip_reason(&probe, "SKIP")));
            return Ok(false);
        }
        "RISK" => {
            run.risk();
            return Err("probe 返回 RISK，已风控锁停".to_string());
        }
        "UNKNOWN" if missing_hr_on_readonly_probe(&probe, &qualified) => {
            run.log(&format!(
                "跳过岗位 {job_id}：详情页缺少可核验的 HR 标识（{}），未发送",
                probe_skip_reason(&probe, "MISSING_HR_ID")
            ));
            return Ok(false);
        }
        "UNKNOWN" => {
            let reason = match probe["reason"].as_str() {
                Some("HR_ID_CONFLICT") => "详情页 HR 标识冲突",
                Some("MISSING_HR_ID") => "详情页无法核验 HR 标识",
                Some("CHECK_CITY") => "工作城市不匹配或无法核验",
                Some("CHECK_ACCOUNT") => "无法核验登录账号",
                _ => "无法确认岗位或沟通对象",
            };
            return Err(format!("岗位 {job_id} 首招呼预检停止，{reason}，未发送"));
        }
        other => return Err(format!("probe 返回未知状态 {other}，停止")),
    }
    let hr_id = probe
        .get("hrId")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "probe READY 缺少 hrId".to_string())?;
    let hr_key = hr_key_hash(&hr_id);
    if let Err(reason) = claim.bind_hr_key(&hr_key) {
        run.log(&format!("跳过岗位 {job_id}：{reason}"));
        return Ok(false);
    }

    if run.is_stopped() {
        return Ok(false);
    }

    // 3) 复核 DB 历史/状态后，仅经核实才置 true。
    verify_db_fresh(state, job_id, &company, &run.search_at, &hr_key)?;
    if run.is_stopped() {
        return Ok(false);
    }
    let identity = probe["identity"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("无法核实登录账号")?;
    let mut gate_base = build_gate_payload(&qualified, &hr_id, &run.search_at, created_at);
    // Use the public platform job identifier, never the local SQLite row number.
    let url =
        url::Url::parse(qualified["url"].as_str().unwrap_or("")).map_err(|_| "岗位链接无效")?;
    let key = url
        .path()
        .strip_prefix("/job_detail/")
        .and_then(|p| p.strip_suffix(".html"))
        .filter(|s| !s.is_empty() && !s.contains('/'))
        .ok_or("岗位标识缺失")?;
    gate_base["jobId"] = json!(key);

    // 4) gate manualCheck（COOLDOWN 可取消等待，最多 180 秒）。
    match gate_manual_check(run, &gate_base).await? {
        Some(_) => {}
        None => return Ok(false),
    }
    if run.is_stopped() {
        return Ok(false);
    }

    // 5) 生成首招呼文本（禁止附件/回退）。
    let text = crate::auto_candidate::draft(state, job)
        .await
        .map_err(|e| if e.contains("无法确认免费组") {
            format!("岗位 {job_id} 未核实免费模型回执，未发送")
        } else { format!("岗位 {job_id} 生成招呼语失败，已停止") })?;
    if text.trim().is_empty() {
        return Err("draft 返回空文本".to_string());
    }

    // 6) 重读 DB 核历史及状态；同对象 manualReserve。
    verify_db_fresh(state, job_id, &company, &run.search_at, &hr_key)?;
    if run.is_stopped() {
        return Ok(false);
    }
    if crate::auto_candidate::qualify(state, job)? != qualified {
        return Err("账号或岗位信息已变化，已停发".into());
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
                PROFILE_ID,
                &text,
                &hr_key,
                detail,
                image_sent,
                image_status,
            ) {
                Ok(_) => {
                    run.note_sent();
                    match send_receipt(&ticket, "sent").await {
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

/// 完成本轮桌面首招呼：仅处理手动本轮新插入的岗位 DB 行。
pub async fn finish(run: &mut Run, state: &crate::api::AppState, jobs: Vec<Value>) {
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

    let one_attempt = one_attempt_limit_active();
    for (index, job) in jobs.iter().enumerate() {
        if run.is_stopped() {
            run.log("已停止，不再处理后续岗位");
            run.set_zero_reason("已停止，不再处理后续岗位");
            return;
        }
        match process_one(run, state, &custom_bin, job, index, &inserted_at).await {
            Ok(_) => {
                if one_attempt && run.one_attempt_spent.load(std::sync::atomic::Ordering::SeqCst) {
                    run.log("单岗验收限制：已有 1 个岗位到达 manualReserve，不再处理后续岗位");
                    return;
                }
            }
            Err(reason) => {
                run.log(&format!("停止: {reason}"));
                run.set_zero_reason(&format!("停止: {reason}"));
                run.request_stop(&reason);
                return;
            }
        }
    }
    run.log("本轮首招呼流程结束");
}

#[cfg(test)]
mod tests {
    use super::*;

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
        assert_eq!(args["profileId"], "Profile 1");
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
        assert_eq!(job2["platform_stage"], "已沟通");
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
        let (dir, state) = temp_state("image-bind");
        assert!(read_current_resume_image(&state).is_err());
        assert!(begin_with_image_first(&state, true).is_err());

        let png_bytes = b"\x89PNG\r\n\x1a\nfictional-png-content";
        let asset_png = state.db.resume_assets_dir.join("resume-image.png");
        fs::write(&asset_png, png_bytes).unwrap();
        state
            .db
            .save_resume_image_meta("虚构简历.png", "resume-image.png", png_bytes.len() as u64, 1, 1);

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
        let asset_jpg = state.db.resume_assets_dir.join("resume-image.jpg");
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
}
