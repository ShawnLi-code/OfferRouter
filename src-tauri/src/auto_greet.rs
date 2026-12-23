//! 桌面端本轮手动首招呼编排。
//!
//! 规则：
//! - 全进程单实例（RAII，`Run` drop 释放）。
//! - 只处理本轮新插入的 DB 岗位行；同一账号 串行。
//! - probe -> gate manualCheck -> draft -> 重读 DB 核历史/状态 -> manualReserve -> send -> receipt。
//! - 任何异常停止；不发送附件、不回退、不重发。
//! - gate 使用内嵌通用 Node 脚本（scripts/auto-gate.mjs），与现有共享台账/锁兼容；
//!   脚本正文与 JSON 请求经 stdin 传递，避免 Windows 命令行长度限制。

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Mutex, OnceLock};

use serde_json::{json, Value};
use tokio::io::AsyncWriteExt;

use crate::api::AppState;

const NODE_EXE: &str = "node";
const AUTO_GATE_JS: &str = include_str!("../../scripts/auto-gate.mjs");
/// 只通过 `-e` 传入极短引导器；脚本正文与请求都走 stdin，跨平台且远低于 Windows 命令行上限。
const GATE_BOOTSTRAP: &str = r#"import fs from 'node:fs';const b=fs.readFileSync(0);const n=b.indexOf(10);if(n<1)process.exit(1);const l=Number(b.subarray(0,n).toString('utf8').trim());if(!Number.isInteger(l)||l<=0||n+1+l>b.length)process.exit(1);globalThis.__AUTO_GATE_INPUT__=b.subarray(n+1+l).toString('utf8');await import('data:text/javascript;base64,'+b.subarray(n+1,n+1+l).toString('base64'));"#;
const AUTO_GREET_JS: &str = include_str!("../ego_scripts/auto_greet.js");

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
}

impl Default for GlobalState {
    fn default() -> Self {
        Self {
            running: false,
            stopped: false,
            logs: Vec::new(),
            run_id: String::new(),
            stop_file: PathBuf::new(),
        }
    }
}

fn global() -> &'static Mutex<GlobalState> {
    static GLOBAL: OnceLock<Mutex<GlobalState>> = OnceLock::new();
    GLOBAL.get_or_init(|| Mutex::new(GlobalState::default()))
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

/// 桌面本轮首招呼运行句柄；drop 释放单实例。
pub struct Run {
    run_id: String,
    search_at: String,
    stop_file: PathBuf,
    ticket: Mutex<Option<String>>,
}

impl Run {
    /// 追加一行日志到状态面板。
    pub fn log(&self, line: &str) {
        let text = line.trim_end_matches(['\r', '\n']);
        if text.is_empty() {
            return;
        }
        if let Ok(mut g) = global().lock() {
            if g.run_id == self.run_id {
                g.logs.push(text.to_string());
                if g.logs.len() > MAX_LOGS {
                    let drain = g.logs.len() - MAX_LOGS;
                    g.logs.drain(0..drain);
                }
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
            Ok(v) => {
                self.log(&format!("gate risk 返回异常: {v}"));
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
        if let Ok(mut g) = global().lock() {
            if g.run_id == self.run_id {
                g.running = false;
                g.stop_file = PathBuf::new();
                g.run_id.clear();
            }
        }
    }
}

/// 开始一轮桌面首招呼；单实例，重复调用返回错误。
pub fn begin() -> Result<Run, String> {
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

    g.running = true;
    g.stopped = false;
    g.logs.clear();
    g.run_id = run_id.clone();
    g.stop_file = stop_file.clone();
    drop(g);

    Ok(Run {
        run_id,
        search_at,
        stop_file,
        ticket: Mutex::new(None),
    })
}

/// 当前状态：{running, logs: 字符串数组, stopped}。
pub fn status() -> Value {
    match global().lock() {
        Ok(g) => {
            let stop_requested = g.stopped
                || (!g.stop_file.as_os_str().is_empty() && g.stop_file.exists() && g.running);
            json!({
                "running": g.running,
                "logs": g.logs.clone(),
                "stopped": stop_requested,
            })
        }
        Err(_) => json!({ "running": false, "logs": [], "stopped": true }),
    }
}

/// 写当前 stopFile 取消本轮任务。
pub fn stop() -> Value {
    match global().lock() {
        Ok(mut g) => {
            if g.stop_file.as_os_str().is_empty() {
                return json!({ "ok": true, "stopped": false, "running": g.running });
            }
            g.stopped = true;
            write_stop_file(&g.stop_file, "stopped");
            json!({ "ok": true, "stopped": true, "running": g.running })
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

fn parse_last_json_line(combined: &str) -> Result<Value, String> {
    let line = combined
        .lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .last()
        .ok_or_else(|| "脚本无 stdout 输出".to_string())?;
    let raw = line.strip_prefix("RESULT_JSON:").unwrap_or(line).trim();
    serde_json::from_str::<Value>(raw).map_err(|e| format!("脚本末行不是有效 JSON: {e}"))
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
    if !cname.is_empty() {
        for log in state.db.get_company_delivery_history(&cname) {
            let lid = log.get("job_id").and_then(|v| v.as_i64()).unwrap_or(0);
            let lst = log.get("status").and_then(|v| v.as_str()).unwrap_or("");
            if lid == job_id || matches!(lst, "DELIVERED" | "SENT" | "REPLIED" | "CONTACTED") {
                return Err("公司或岗位已有投递历史".to_string());
            }
        }
    }
    for log in state.db.list_delivery_logs(500) {
        if log.get("job_id").and_then(|v| v.as_i64()) == Some(job_id) {
            return Err("该岗位已有投递历史".to_string());
        }
    }
    Ok(())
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

fn gate_args() -> [&'static str; 3] {
    ["--input-type=module", "-e", GATE_BOOTSTRAP]
}

fn prepare_gate_stdin(payload: &Value) -> Result<Vec<u8>, String> {
    let json = serde_json::to_vec(payload).map_err(|e| format!("序列化 gate 请求失败: {e}"))?;
    let mut data = Vec::with_capacity(AUTO_GATE_JS.len() + json.len() + 24);
    data.extend_from_slice(AUTO_GATE_JS.len().to_string().as_bytes());
    data.push(b'\n');
    data.extend_from_slice(AUTO_GATE_JS.as_bytes());
    data.extend_from_slice(&json);
    Ok(data)
}

fn parse_gate_output(out: &std::process::Output) -> Result<Value, String> {
    let stdout = String::from_utf8_lossy(&out.stdout);
    if !out.status.success() && parse_last_json_line(&stdout).is_ok_and(|v| v["ok"] == true) {
        return Err("台账进程异常退出".into());
    }
    parse_last_json_line(&stdout).map_err(|e| {
        format!(
            "{e}; stderr={}",
            String::from_utf8_lossy(&out.stderr).trim()
        )
    })
}

fn run_gate_sync(payload: &Value) -> Result<Value, String> {
    run_gate_sync_with_env(payload, &[])
}

fn run_gate_sync_with_env(
    payload: &Value,
    envs: &[(&str, &str)],
) -> Result<Value, String> {
    use std::io::Write;
    let data = prepare_gate_stdin(payload)?;
    let mut cmd = std::process::Command::new(NODE_EXE);
    cmd.args(gate_args())
        .env_remove("OFFER_GATE_NOW")
        .env_remove("NODE_TEST_CONTEXT")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (key, value) in envs {
        cmd.env(key, value);
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动 auto-gate 失败: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(&data)
            .map_err(|e| format!("写入 gate stdin 失败: {e}"))?;
    }
    let out = child
        .wait_with_output()
        .map_err(|e| format!("等待 auto-gate 失败: {e}"))?;
    parse_gate_output(&out)
}

async fn run_gate_async(payload: &Value) -> Result<Value, String> {
    let data = prepare_gate_stdin(payload)?;
    let mut cmd = tokio::process::Command::new(NODE_EXE);
    cmd.kill_on_drop(true);
    cmd.args(gate_args())
        .env_remove("OFFER_GATE_NOW")
        .env_remove("NODE_TEST_CONTEXT")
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
        .map_err(|e| format!("启动 auto-gate 失败: {e}"))?;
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
        .map_err(|e| format!("等待 auto-gate 失败: {e}"))?;
    parse_gate_output(&out)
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
        Err(format!("gate receipt {status} 失败: {resp}"))
    }
}

async fn report_unknown_receipt(run: &Run, ticket: &str) {
    match send_receipt(ticket, "unknown").await {
        Ok(_) => run.log("receipt unknown 已上报，票据保持锁定"),
        Err(e) => run.log(&format!("receipt unknown 上报失败: {e}")),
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
        &work_string(&args, "accountId"),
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
    if let Err(reason) = verify_db_fresh(state, job_id, &company_hint, &run.search_at) {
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

    // 2) probe：同一账号 串行，独立任务空间。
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
    let probe = parse_last_json_line(&combined)?;
    let probe_status = probe
        .get("status")
        .and_then(|v| v.as_str())
        .unwrap_or("UNKNOWN");
    match probe_status {
        "READY" => {}
        "SKIP" => {
            run.log(&format!("跳过岗位 {job_id}：{}", probe["reason"]));
            return Ok(false);
        }
        "RISK" => {
            run.risk();
            return Err("probe 返回 RISK，已风控锁停".to_string());
        }
        "UNKNOWN" => return Err("probe 返回 UNKNOWN，停止".to_string()),
        other => return Err(format!("probe 返回未知状态 {other}，停止")),
    }
    let hr_id = probe
        .get("hrId")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "probe READY 缺少 hrId".to_string())?;

    if run.is_stopped() {
        return Ok(false);
    }

    // 3) 复核 DB 历史/状态后，仅经核实才置 true。
    verify_db_fresh(state, job_id, &company, &run.search_at)?;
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
        .map_err(|e| format!("岗位 {job_id} 生成招呼语失败: {e}"))?;
    if text.trim().is_empty() {
        return Err("draft 返回空文本".to_string());
    }

    // 6) 重读 DB 核历史及状态；同对象 manualReserve。
    verify_db_fresh(state, job_id, &company, &run.search_at)?;
    if run.is_stopped() {
        return Ok(false);
    }
    if crate::auto_candidate::qualify(state, job)? != qualified {
        return Err("账号或岗位信息已变化，已停发".into());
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
    run.log("gate manualReserve 成功，允许发送");

    // 7) 取得 ticket 后才允许 send；任何非 SENT 均上报 unknown 并锁停。
    if run.is_stopped() {
        report_unknown_receipt(run, &ticket).await;
        return Err("发送前已取消，票据按 unknown 锁停".to_string());
    }
    let mut send_args =
        build_script_args(&qualified, "send", &hr_id, &text, &run.stop_file, &space);
    send_args["owner"] = json!(owner);
    send_args["identity"] = json!(identity);
    let send_result =
        run_ego_greet(run, state, custom_bin, "send", send_args, SEND_TIMEOUT_SECS).await;

    let send_status: String;
    match send_result {
        Ok((combined, timed_out, cancelled)) => {
            if timed_out {
                send_status = "UNKNOWN".to_string();
                run.log("send 超时，未确认发送");
            } else if cancelled {
                send_status = "UNKNOWN".to_string();
                run.log("send 已取消，未确认发送");
            } else {
                match parse_last_json_line(&combined) {
                    Ok(v)
                        if v["status"] == "SENT"
                            && (v["textSent"] != true
                                || v["imageSent"] != false
                                || v["hrId"] != hr_id
                                || v["jobId"] != qualified["jobId"]) =>
                    {
                        send_status = "UNKNOWN".to_string();
                    }
                    Ok(v) => {
                        send_status = v
                            .get("status")
                            .and_then(|x| x.as_str())
                            .unwrap_or("UNKNOWN")
                            .to_string();
                    }
                    Err(e) => {
                        send_status = "UNKNOWN".to_string();
                        run.log(&format!("send 输出解析失败: {e}"));
                    }
                }
            }
        }
        Err(e) => {
            send_status = "UNKNOWN".to_string();
            run.log(&format!("send 脚本异常: {e}"));
        }
    }

    match send_status.as_str() {
        "SENT" => match send_receipt(&ticket, "sent").await {
            Ok(_) => {
                if let Ok(mut t) = run.ticket.lock() {
                    *t = None;
                }
                run.log(&format!("岗位 id={job_id} 首招呼 SENT，回执已确认"));
                if run.is_stopped() {
                    return Ok(false);
                }
                Ok(true)
            }
            Err(e) => {
                run.log(&format!("SENT 回执写入失败: {e}"));
                Err("SENT 回执未确认，停止".to_string())
            }
        },
        "RISK" => {
            run.risk();
            report_unknown_receipt(run, &ticket).await;
            Err("send 返回 RISK，已风控锁停".to_string())
        }
        other => {
            run.log(&format!("send 返回 {other}，非 SENT，上报 unknown 锁停"));
            report_unknown_receipt(run, &ticket).await;
            Err(format!("send 未确认发送({other})，已锁停"))
        }
    }
}

/// 完成本轮桌面首招呼：仅处理手动本轮新插入的岗位 DB 行。
pub async fn finish(run: &mut Run, state: &crate::api::AppState, jobs: Vec<Value>) {
    if jobs.is_empty() {
        run.log("本轮没有新插入岗位，跳过首招呼");
        return;
    }
    let inserted_at = now_iso_ms();
    let custom_bin = state
        .db
        .get_settings()
        .get("ego_browser_path")
        .cloned()
        .unwrap_or_default();

    for (index, job) in jobs.iter().enumerate() {
        if run.is_stopped() {
            run.log("已停止，不再处理后续岗位");
            return;
        }
        match process_one(run, state, &custom_bin, job, index, &inserted_at).await {
            Ok(_) => {}
            Err(reason) => {
                run.log(&format!("停止: {reason}"));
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
    fn parse_last_json_line_accepts_last_line_and_prefix() {
        assert_eq!(
            parse_last_json_line("noise\n{\"status\":\"READY\"}\n").unwrap()["status"],
            "READY"
        );
        assert_eq!(
            parse_last_json_line("a\nRESULT_JSON: {\"status\":\"SENT\"}").unwrap()["status"],
            "SENT"
        );
        assert!(parse_last_json_line("").is_err());
        assert!(parse_last_json_line("not json").is_err());
    }

    #[test]
    fn work_validation_and_script_args_whitelist_fields() {
        let work = json!({
            "url": "https://example.invalid/job_detail/x.html",
            "jobId": "job-1",
            "accountId": "acc-1",
            "company": "示例公司",
            "title": "示例岗位",
            "city": "示例城市",
            "jd": "示例职责",
            "salary": "示例薪资",
            "attachments": ["resume.pdf"],
        });
        validate_work(&work).unwrap();
        let args = build_script_args(
            &work,
            "probe",
            "",
            "",
            Path::new("stop.flag"),
            "auto-greet-space-1",
        );
        assert_eq!(args["mode"], "probe");
        assert_eq!(args["profileId"], "acc-1");
        assert_eq!(args["space"], "auto-greet-space-1");
        assert_eq!(args["stopFile"], "stop.flag");
        assert!(args.get("attachments").is_none());
        assert_eq!(args.as_object().unwrap().len(), 14);

        let missing = json!({ "url": "u" });
        assert!(validate_work(&missing).is_err());
    }

    #[test]
    fn gate_payload_contains_required_verified_fields() {
        let work = json!({
            "url": "u", "jobId": "j1", "accountId": "a1", "company": "c",
            "title": "示例岗位", "city": "示例城市", "jd": "示例职责", "salary": "示例薪资"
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
        assert!(st["logs"].as_array().unwrap().contains(&json!("hello")));

        let stopped = stop();
        assert_eq!(stopped["stopped"], true);
        assert!(run.stop_file.exists());
        assert_eq!(status()["stopped"], true);
        assert!(run.is_stopped());

        let stop_file = run.stop_file.clone();
        drop(run);
        assert_eq!(status()["running"], false);
        let _ = std::fs::remove_file(stop_file);

        let again = begin().unwrap();
        assert_eq!(status()["running"], true);
        let sf2 = again.stop_file.clone();
        drop(again);
        let _ = std::fs::remove_file(sf2);
    }

    #[test]
    fn embedded_gate_is_generic_and_avoids_windows_command_limit() {
        assert!(!AUTO_GATE_JS.contains("C:/Users/"));
        assert!(!AUTO_GATE_JS.contains("C:\\Users\\"));

        assert!(!AUTO_GATE_JS.contains("boss-ai-router"));
        for banned in ["广州", "深圳", "9-12K", "软件测试", "自动化测试", "测试开发"] {
            assert!(
                !AUTO_GATE_JS.contains(banned),
                "unexpected hardcoded preference: {banned}"
            );
        }
        for required in [
            "manualCheck",
            "manualReserve",
            "manualStatus",
            "receipt",
            "risk",
            "RISK_STOPPED",
            "DUPLICATE",
            "COOLDOWN",
            "PENDING",
            "PRECONDITIONS_NOT_MET",
            "gate.lock",
            "ledger.json",
            "__AUTO_GATE_INPUT__",
        ] {
            assert!(AUTO_GATE_JS.contains(required), "missing {required}");
        }
        assert!(!AUTO_GATE_JS.trim_start().starts_with("#!"));

        let args = gate_args();
        assert_eq!(args[0], "--input-type=module");
        assert_eq!(args[1], "-e");
        assert_eq!(args[2], GATE_BOOTSTRAP);
        let cmdline_len =
            NODE_EXE.len() + 1 + args.iter().map(|arg| arg.len() + 3).sum::<usize>();
        assert!(
            cmdline_len < 8191,
            "command line must stay below Windows cmd limit: {cmdline_len}"
        );
        assert!(cmdline_len < 32767);
        assert!(GATE_BOOTSTRAP.len() < 2048);
        assert!(!GATE_BOOTSTRAP.contains("manualReserve"));

        let payload = json!({"action": "manualStatus"});
        let bytes = prepare_gate_stdin(&payload).unwrap();
        let header_end = bytes.iter().position(|b| *b == b'\n').unwrap();
        let len: usize = std::str::from_utf8(&bytes[..header_end])
            .unwrap()
            .parse()
            .unwrap();
        assert_eq!(len, AUTO_GATE_JS.len());
        assert_eq!(&bytes[header_end + 1..header_end + 1 + len], AUTO_GATE_JS.as_bytes());
        let rest = std::str::from_utf8(&bytes[header_end + 1 + len..]).unwrap();
        assert_eq!(serde_json::from_str::<Value>(rest).unwrap(), payload);
    }

    fn node_available() -> bool {
        std::process::Command::new(NODE_EXE)
            .arg("--version")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }

    struct TempGateDir(PathBuf);

    impl TempGateDir {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "offerrouter-auto-gate-{tag}-{}-{}",
                std::process::id(),
                rand::random::<u64>()
            ));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn as_str(&self) -> String {
            self.0.to_string_lossy().to_string()
        }
    }

    impl Drop for TempGateDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn gate_env<'a>(dir: &'a str, now: &'a str) -> Vec<(&'a str, &'a str)> {
        vec![
            ("LOCALAPPDATA", dir),
            ("HOME", dir),
            ("XDG_DATA_HOME", dir),
            ("NODE_TEST_CONTEXT", "1"),
            ("OFFER_GATE_NOW", now),
        ]
    }

    fn manual_payload(action: &str, search_at: &str) -> Value {
        json!({
            "action": action,
            "searchAt": search_at,
            "insertedAt": "2026-12-23T01:00:01.000Z",
            "jobId": "job-alpha",
            "hrId": "hr-alpha",
            "company": "示例公司",
            "title": "示例岗位",
            "city": "示例城市",
            "jd": "示例职责",
            "salary": "示例薪资",
            "historyClear": true,
            "targetVerified": true,
            "accountVerified": true,
            "fresh": true,
            "newChat": true,
        })
    }

    fn call_gate(dir: &str, now: &str, payload: &Value) -> Value {
        run_gate_sync_with_env(payload, &gate_env(dir, now)).unwrap()
    }

    #[test]
    fn gate_enforces_manual_timeliness_rate_limit_dedupe_and_risk() {
        if !node_available() {
            eprintln!("skip: node is unavailable");
            return;
        }
        let temp = TempGateDir::new("manual");
        let dir = temp.as_str();
        let now = "2026-12-23T02:00:00.000Z";
        let base = manual_payload("manualCheck", "2026-12-23T01:00:00.000Z");

        let mut missing = base.clone();
        missing.as_object_mut().unwrap().remove("city");
        let r = call_gate(&dir, now, &missing);
        assert_eq!(r["ok"], false);
        assert_eq!(r["code"], "MISSING_FIELD");

        let mut no_inserted = base.clone();
        no_inserted.as_object_mut().unwrap().remove("insertedAt");
        let r = call_gate(&dir, now, &no_inserted);
        assert_eq!(r["code"], "MISSING_FIELD");

        let mut bad_flag = base.clone();
        bad_flag["historyClear"] = json!(false);
        let r = call_gate(&dir, now, &bad_flag);
        assert_eq!(r["code"], "PRECONDITIONS_NOT_MET");
        assert_eq!(r["details"]["fields"], json!(["historyClear"]));

        let mut stale = base.clone();
        stale["searchAt"] = json!("2026-12-22T23:00:00.000Z");
        let r = call_gate(&dir, now, &stale);
        assert_eq!(r["code"], "SEARCH_AT_INVALID");

        let mut bad_inserted = base.clone();
        bad_inserted["insertedAt"] = json!("2026-12-23T01:00:00.000Z");
        let r = call_gate(&dir, now, &bad_inserted);
        assert_eq!(r["code"], "INSERTED_AT_INVALID");

        let mut future_inserted = base.clone();
        future_inserted["insertedAt"] = json!("2026-12-23T02:00:01.000Z");
        let r = call_gate(&dir, now, &future_inserted);
        assert_eq!(r["code"], "INSERTED_AT_INVALID");

        let r = call_gate(&dir, now, &json!({"action": "manualStatus"}));
        assert_eq!(r["ok"], true);
        assert_eq!(r["action"], "manualStatus");

        let r = call_gate(&dir, now, &base);
        assert_eq!(r["ok"], true);
        assert_eq!(r["action"], "manualCheck");

        let mut reserve = base.clone();
        reserve["action"] = json!("manualReserve");
        let r = call_gate(&dir, now, &reserve);
        assert_eq!(r["ok"], true);
        assert_eq!(r["action"], "manualReserve");
        assert_eq!(r["status"], "locked");
        let ticket = r["ticket"].as_str().unwrap().to_string();
        assert!(ticket.starts_with("og_"));

        let r = call_gate(&dir, now, &json!({"action": "manualStatus"}));
        assert_eq!(r["code"], "PENDING");

        let mut other = reserve.clone();
        other["jobId"] = json!("job-beta");
        other["hrId"] = json!("hr-beta");
        other["company"] = json!("另一示例公司");
        other["title"] = json!("另一示例岗位");
        let r = call_gate(&dir, now, &other);
        assert_eq!(r["code"], "COOLDOWN");
        assert_eq!(r["details"]["waitSeconds"], 180);

        let now2 = "2026-12-23T02:04:00.000Z";
        let r = call_gate(&dir, now2, &other);
        assert_eq!(r["code"], "PENDING");

        let r = call_gate(
            &dir,
            now2,
            &json!({"action": "receipt", "ticket": ticket, "status": "unknown"}),
        );
        assert_eq!(r["ok"], true);
        assert_eq!(r["status"], "locked");
        assert_eq!(r["unchanged"], true);

        let r = call_gate(
            &dir,
            now2,
            &json!({"action": "receipt", "ticket": ticket, "status": "sent"}),
        );
        assert_eq!(r["ok"], true);
        assert_eq!(r["status"], "sent");

        let r = call_gate(&dir, now2, &json!({"action": "manualStatus"}));
        assert_eq!(r["ok"], true);

        let now3 = "2026-12-23T02:08:00.000Z";
        let mut duplicate = reserve.clone();
        duplicate["jobId"] = json!("job-gamma");
        duplicate["hrId"] = json!("hr-gamma");
        let r = call_gate(&dir, now3, &duplicate);
        assert_eq!(r["code"], "DUPLICATE");

        let r = call_gate(&dir, now3, &other);
        assert_eq!(r["ok"], true);
        let ticket2 = r["ticket"].as_str().unwrap().to_string();

        let r = call_gate(
            &dir,
            now3,
            &json!({"action": "risk", "ticket": ticket2, "reason": "test-risk"}),
        );
        assert_eq!(r["ok"], true);
        assert_eq!(r["halted"], true);
        assert_eq!(r["ticketStatus"], "risk");

        let r = call_gate(&dir, now3, &json!({"action": "manualStatus"}));
        assert_eq!(r["code"], "RISK_STOPPED");
        let r = call_gate(&dir, now3, &base);
        assert_eq!(r["code"], "RISK_STOPPED");
        let r = call_gate(
            &dir,
            now3,
            &json!({"action": "receipt", "ticket": ticket2, "status": "sent"}),
        );
        assert_eq!(r["code"], "RISK_LOCKED");
        let r = call_gate(
            &dir,
            now3,
            &json!({"action": "receipt", "ticket": ticket2, "status": "unknown"}),
        );
        assert_eq!(r["ok"], true);
        assert_eq!(r["status"], "risk");
        assert_eq!(r["unchanged"], true);
    }

    #[test]
    fn gate_reuses_legacy_shared_ledger_state() {
        if !node_available() {
            eprintln!("skip: node is unavailable");
            return;
        }
        let temp = TempGateDir::new("legacy");
        let dir = temp.as_str();
        let gate_dir = if cfg!(target_os = "windows") || cfg!(target_os = "linux") {
            temp.0
                .join("OfferRouter")
                .join("data")
                .join("offer-gate")
        } else {
            temp.0
                .join("Library")
                .join("Application Support")
                .join("OfferRouter")
                .join("data")
                .join("offer-gate")
        };
        std::fs::create_dir_all(&gate_dir).unwrap();
        let legacy = json!({
            "version": 1,
            "halted": false,
            "haltedAt": null,
            "haltReason": null,
            "lastSuccessAt": null,
            "reservations": {
                "og_legacy": {
                    "ticket": "og_legacy",
                    "dedupeKey": "legacy-key",
                    "jobId": "job-old",
                    "hrId": "hr-old",
                    "company": "已沟通公司",
                    "companyNorm": "已沟通",
                    "title": "历史岗位",
                    "titleNorm": "历史岗位",
                    "city": "示例城市",
                    "cityNorm": "示例城",
                    "salary": "面议",
                    "salaryK": null,
                    "searchAt": "2026-12-22T01:00:00.000Z",
                    "status": "sent",
                    "createdAt": "2026-12-22T01:00:00.000Z",
                    "updatedAt": "2026-12-22T01:00:00.000Z"
                }
            },
            "dedupe": {"legacy-key": "og_legacy"}
        });
        let ledger_path = gate_dir.join("ledger.json");
        std::fs::write(
            &ledger_path,
            serde_json::to_string_pretty(&legacy).unwrap(),
        )
        .unwrap();

        let now = "2026-12-23T02:00:00.000Z";
        let mut check = manual_payload("manualCheck", "2026-12-23T01:00:00.000Z");
        check["jobId"] = json!("job-new");
        check["hrId"] = json!("hr-new");
        check["company"] = json!("已沟通公司");
        let r = call_gate(&dir, now, &check);
        assert_eq!(r["code"], "DUPLICATE");

        let mut same_job = check.clone();
        same_job["jobId"] = json!("job-old");
        same_job["company"] = json!("另一示例公司");
        same_job["hrId"] = json!("hr-other");
        let r = call_gate(&dir, now, &same_job);
        assert_eq!(r["code"], "DUPLICATE");

        let r = call_gate(
            &dir,
            now,
            &json!({"action": "risk", "reason": "legacy-compat-test"}),
        );
        assert_eq!(r["ok"], true);

        let saved: Value =
            serde_json::from_str(&std::fs::read_to_string(&ledger_path).unwrap()).unwrap();
        assert_eq!(saved["version"], 1);
        assert_eq!(saved["halted"], true);
        assert_eq!(saved["haltReason"], "legacy-compat-test");
        assert_eq!(saved["reservations"]["og_legacy"]["status"], "sent");
        assert_eq!(saved["reservations"]["og_legacy"]["company"], "已沟通公司");
        assert_eq!(saved["dedupe"]["legacy-key"], "og_legacy");

        let r = call_gate(&dir, now, &json!({"action": "manualStatus"}));
        assert_eq!(r["code"], "RISK_STOPPED");
    }
}
