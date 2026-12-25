use regex::Regex;
use serde_json::{json, Value};
use sha1::{Digest, Sha1};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard, OwnedSemaphorePermit, Semaphore};

use crate::commute::calculate_commute_metrics;
use crate::commute::CommuteInput;
use crate::profiles::{get_job_profile_preset, matches_alias_lower, parse_keyword_list};
use crate::scoring::{analyze_search_snippets, build_search_query};

pub const LIST_PROFILES_JS: &str = include_str!("../ego_scripts/list_profiles.js");
pub const FINISH_SPACE_JS: &str = include_str!("../ego_scripts/finish_space.js");
pub const SEARCH_COMPANIES_JS: &str = include_str!("../ego_scripts/search_companies.js");
pub const SYNC_RESUME_JS: &str = include_str!("../ego_scripts/sync_resume.js");
pub const SCRAPE_BOSS_JS: &str = include_str!("../ego_scripts/scrape_boss.js");
pub const OPEN_BOSS_JOB_JS: &str = include_str!("../ego_scripts/open_boss_job.js");
pub const DELIVER_BOSS_JS: &str = include_str!("../ego_scripts/deliver_boss.js");
pub const FETCH_PHONE_JS: &str = include_str!("../ego_scripts/fetch_phone.js");
pub const SYNC_BOSS_CHATS_JS: &str = concat!(include_str!("../ego_scripts/boss_thread.js"), "\n", include_str!("../ego_scripts/sync_boss_chats.js"));
pub const FETCH_CHAT_MSGS_JS: &str = concat!(include_str!("../ego_scripts/boss_thread.js"), "\n", include_str!("../ego_scripts/fetch_chat_msgs.js"));
pub const SEND_BOSS_REPLY_JS: &str = include_str!("../ego_scripts/send_boss_reply.js");
pub const RENDER_RESUME_IMAGE_JS: &str = include_str!("../ego_scripts/render_resume_image.js");
pub const RENDER_RESUME_PDF_JS: &str = include_str!("../ego_scripts/render_resume_pdf.js");
pub const ENRICH_COMMUTE_JS: &str = include_str!("../ego_scripts/enrich_commute.js");
pub const SYNC_ZHAOPIN_JS: &str = include_str!("../ego_scripts/sync_zhaopin.js");
pub const SCRAPE_ZHAOPIN_JS: &str = include_str!("../ego_scripts/scrape_zhaopin.js");
pub const DELIVER_ZHAOPIN_JS: &str = concat!(include_str!("../ego_scripts/native_batch.js"),"\n",include_str!("../ego_scripts/deliver_zhaopin.js"));
pub const SYNC_JOB51_JS: &str = include_str!("../ego_scripts/sync_job51.js");
pub const SCRAPE_JOB51_JS: &str = include_str!("../ego_scripts/scrape_job51.js");
pub const DELIVER_JOB51_JS: &str = concat!(include_str!("../ego_scripts/native_batch.js"),"\n",include_str!("../ego_scripts/deliver_job51.js"));
pub const SYNC_NOWCODER_JS: &str = include_str!("../ego_scripts/sync_nowcoder.js");
pub const SCRAPE_NOWCODER_JS: &str = include_str!("../ego_scripts/scrape_nowcoder.js");
pub const DELIVER_NOWCODER_JS: &str = concat!(include_str!("../ego_scripts/native_batch.js"),"\n",include_str!("../ego_scripts/deliver_nowcoder.js"));
pub const SCRAPE_LIEPIN_JS: &str = include_str!("../ego_scripts/scrape_liepin.js");
pub const DELIVER_LIEPIN_JS: &str = concat!(include_str!("../ego_scripts/native_batch.js"),"\n",include_str!("../ego_scripts/deliver_liepin.js"));
pub const SEARCH_OFFICIAL_CONTACT_JS: &str = include_str!("../ego_scripts/search_official_contact.js");
pub const SYNC_EMAIL163_JS: &str = include_str!("../ego_scripts/sync_email163.js");

pub const RESUME_PRINT_HTML: &str = include_str!("../../public/resume-print.html");

pub const DEFAULT_BROWSER_CONCURRENCY: usize = 2;

pub const DEFAULT_BLOCKED_RESOURCE_PATTERNS: &[&str] = &[
    "*.png",
    "*.png?*",
    "*.jpg",
    "*.jpg?*",
    "*.jpeg",
    "*.jpeg?*",
    "*.gif",
    "*.gif?*",
    "*.webp",
    "*.webp?*",
    "*.svg",
    "*.svg?*",
    "*.ico",
    "*.ico?*",
    "*.woff",
    "*.woff?*",
    "*.woff2",
    "*.woff2?*",
    "*.ttf",
    "*.ttf?*",
    "*.otf",
    "*.otf?*",
    "*.mp4",
    "*.mp4?*",
    "*.webm",
    "*.webm?*",
    "*.mp3",
    "*.mp3?*",
    "*hm.baidu.com*",
    "*cnzz.com*",
    "*google-analytics.com*",
    "*doubleclick.net*",
    "*sensorsdata*",
    "*growingio*",
    "*sentry.io*",
];

#[derive(Debug, Clone)]
pub struct ActiveSlotInfo {
    pub scope: String,
    pub label: String,
    pub kind: String,
    pub started_at: String,
    pub pid: Option<u32>,
    pub aborted: bool,
}

pub struct SlotLease<'a> {
    slots: &'a SlotManager,
    scope: String,
    _scope_guard: OwnedMutexGuard<()>,
    _browser_permit: OwnedSemaphorePermit,
}

impl Drop for SlotLease<'_> {
    fn drop(&mut self) {
        let mut map = self.slots.active_by_scope.lock().unwrap();
        map.remove(&self.scope);
    }
}

pub struct SlotManager {
    active_by_scope: Mutex<HashMap<String, ActiveSlotInfo>>,
    scope_locks: Mutex<HashMap<String, Arc<AsyncMutex<()>>>>,
    browser_semaphore: Arc<Semaphore>,
    max_browser_concurrency: usize,
    cancel_epoch: AtomicU64,
}

impl SlotManager {
    pub fn new() -> Self {
        Self::with_concurrency(DEFAULT_BROWSER_CONCURRENCY)
    }

    pub fn with_concurrency(max_browsers: usize) -> Self {
        let cap = max_browsers.max(1);
        Self {
            active_by_scope: Mutex::new(HashMap::new()),
            scope_locks: Mutex::new(HashMap::new()),
            browser_semaphore: Arc::new(Semaphore::new(cap)),
            max_browser_concurrency: cap,
            cancel_epoch: AtomicU64::new(0),
        }
    }

    pub fn max_browser_concurrency(&self) -> usize {
        self.max_browser_concurrency
    }

    pub fn browser_permits_available(&self) -> usize {
        self.browser_semaphore.available_permits()
    }

    pub fn active_count(&self) -> usize {
        self.active_by_scope.lock().unwrap().len()
    }

    pub fn cancel_epoch(&self) -> u64 {
        self.cancel_epoch.load(Ordering::SeqCst)
    }

    fn get_scope_lock(&self, scope: &str) -> Arc<AsyncMutex<()>> {
        let mut map = self.scope_locks.lock().unwrap();
        map.entry(scope.to_string())
            .or_insert_with(|| Arc::new(AsyncMutex::new(())))
            .clone()
    }

    pub fn get_active_summary(&self) -> Value {
        let map = self.active_by_scope.lock().unwrap();
        if map.is_empty() {
            return Value::Null;
        }
        let scopes: Vec<Value> = map
            .values()
            .map(|t| {
                json!({
                    "scope": t.scope,
                    "label": t.label,
                    "kind": t.kind,
                    "startedAt": t.started_at,
                })
            })
            .collect();
        if let Some(t) = map
            .values()
            .find(|t| t.kind == "INTERACTIVE")
            .or_else(|| map.values().next())
        {
            return json!({
                "busy": true,
                "activeCount": map.len(),
                "maxConcurrency": self.max_browser_concurrency,
                "scope": t.scope,
                "label": t.label,
                "kind": t.kind,
                "startedAt": t.started_at,
                "scopes": scopes,
            });
        }
        Value::Null
    }

    pub fn set_pid(&self, scope: &str, pid: Option<u32>) {
        let mut map = self.active_by_scope.lock().unwrap();
        if let Some(info) = map.get_mut(scope) {
            info.pid = pid;
        }
    }

    pub fn is_aborted(&self, scope: &str) -> bool {
        let map = self.active_by_scope.lock().unwrap();
        map.get(scope).map(|s| s.aborted).unwrap_or(false)
    }

    pub fn abort_scope(&self, scope: &str) -> bool {
        let pid_opt = {
            let mut map = self.active_by_scope.lock().unwrap();
            if let Some(info) = map.get_mut(scope) {
                info.aborted = true;
                info.pid
            } else {
                None
            }
        };
        if let Some(pid) = pid_opt {
            kill_pid_tree(pid);
            true
        } else {
            false
        }
    }

    pub fn abort_all(&self) -> (usize, Option<String>) {
        self.cancel_epoch.fetch_add(1, Ordering::SeqCst);
        let (pids, first_label): (Vec<u32>, Option<String>) = {
            let mut map = self.active_by_scope.lock().unwrap();
            let mut out = Vec::new();
            let mut lbl: Option<String> = None;
            for info in map.values_mut() {
                info.aborted = true;
                if lbl.is_none() && !info.label.is_empty() {
                    lbl = Some(info.label.clone());
                }
                if let Some(pid) = info.pid {
                    out.push(pid);
                }
            }
            (out, lbl)
        };
        let count = pids.len();
        for pid in pids {
            kill_pid_tree(pid);
        }
        (count, first_label)
    }

    pub fn preempt_patrol_if_needed(&self, scope: &str, kind: &str) -> Option<String> {
        if kind != "INTERACTIVE" {
            return None;
        }
        let (should_abort, label, pid) = {
            let mut map = self.active_by_scope.lock().unwrap();
            if let Some(info) = map.get_mut(scope) {
                if info.kind == "PATROL" && !info.aborted {
                    info.aborted = true;
                    (true, info.label.clone(), info.pid)
                } else {
                    (false, String::new(), None)
                }
            } else {
                (false, String::new(), None)
            }
        };
        if should_abort {
            if let Some(p) = pid {
                kill_pid_tree(p);
            }
            Some(label)
        } else {
            None
        }
    }

    pub fn preempt_any_patrol_if_needed(&self) -> Option<String> {
        let (should_abort, label, pid) = {
            let mut map = self.active_by_scope.lock().unwrap();
            if let Some(info) = map
                .values_mut()
                .find(|info| info.kind == "PATROL" && !info.aborted)
            {
                info.aborted = true;
                (true, info.label.clone(), info.pid)
            } else {
                (false, String::new(), None)
            }
        };
        if should_abort {
            if let Some(p) = pid {
                kill_pid_tree(p);
            }
            Some(label)
        } else {
            None
        }
    }

    /// Acquires the per-scope mutex (serializing tasks in the same account/platform scope)
    /// and a permit from the global browser `Semaphore(N)` (capping concurrent browser processes).
    pub async fn acquire_slot(
        &self,
        scope: &str,
        label: &str,
        kind: &str,
    ) -> Result<(Option<SlotLease<'_>>, Vec<String>, bool), String> {
        let mut notices = Vec::new();
        let start_epoch = self.cancel_epoch.load(Ordering::SeqCst);

        if let Some(preempted_label) = self.preempt_patrol_if_needed(scope, kind) {
            notices.push(format!("⚡ 前台交互优先：已暂停后台任务「{preempted_label}」"));
        }

        let lock = self.get_scope_lock(scope);
        let scope_guard = lock.lock_owned().await;

        if self.cancel_epoch.load(Ordering::SeqCst) != start_epoch {
            return Ok((None, notices, true));
        }

        if kind == "INTERACTIVE" && self.browser_semaphore.available_permits() == 0 {
            if let Some(preempted_label) = self.preempt_any_patrol_if_needed() {
                notices.push(format!("⚡ 浏览器并发满额，优先释放后台任务「{preempted_label}」"));
            }
        }

        let browser_permit = self
            .browser_semaphore
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| "浏览器并发槽位信号量已关闭".to_string())?;

        if self.cancel_epoch.load(Ordering::SeqCst) != start_epoch {
            return Ok((None, notices, true));
        }

        {
            let mut map = self.active_by_scope.lock().unwrap();
            map.insert(
                scope.to_string(),
                ActiveSlotInfo {
                    scope: scope.to_string(),
                    label: label.to_string(),
                    kind: kind.to_string(),
                    started_at: crate::db::now_iso(),
                    pid: None,
                    aborted: false,
                },
            );
        }

        Ok((
            Some(SlotLease {
                slots: self,
                scope: scope.to_string(),
                _scope_guard: scope_guard,
                _browser_permit: browser_permit,
            }),
            notices,
            false,
        ))
    }
}

pub fn kill_pid_tree(pid: u32) {
    #[cfg(target_os = "windows")]
    {
        let _ = std::process::Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
    }
    #[cfg(unix)]
    {
        let _ = std::process::Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

#[derive(Debug, Clone)]
pub struct ResolvedEgo {
    pub bin: String,
    pub exists: bool,
    pub source: &'static str,
}

pub fn get_ego_install_hint() -> &'static str {
    if cfg!(target_os = "windows") {
        "未检测到 ego-browser：请前往 https://lite.ego.app/ 下载安装 Ego Lite，打开完成首次引导后点击「重新检测」（也可跳过先用离线模式）"
    } else if cfg!(target_os = "macos") {
        "未检测到 ego-browser：请前往 https://lite.ego.app/ 下载对应芯片的 Ego Lite DMG，拖入应用程序并完成首次引导后点击「重新检测」"
    } else {
        "Linux 暂无官方 Ego Lite 安装包（可关注 https://lite.ego.app/）；如有自定义二进制请填路径或设 EGO_BROWSER_BIN，也可直接使用离线/CLI 模式"
    }
}

pub fn build_ego_setup_guide() -> Value {
    let verify_cmd = if cfg!(target_os = "windows") {
        "where ego-browser"
    } else {
        "which ego-browser"
    };
    json!({
        "official_url": "https://lite.ego.app/",
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "official_installer_available": cfg!(any(target_os = "windows", target_os = "macos")),
        "verify_cmd": verify_cmd,
        "upgrade_cmd": "ego-browser upgrade",
        "offline_ready": true,
    })
}

pub fn resolve_ego_browser_binary(custom_path: &str) -> ResolvedEgo {
    let custom = custom_path.trim();
    if !custom.is_empty() {
        let p = Path::new(custom);
        return ResolvedEgo {
            bin: custom.to_string(),
            exists: p.exists(),
            source: "custom",
        };
    }
    for env_key in ["EGO_BROWSER_BIN", "EGO_BROWSER_PATH"] {
        if let Ok(env_bin) = std::env::var(env_key) {
            let t = env_bin.trim();
            if !t.is_empty() && Path::new(t).exists() {
                return ResolvedEgo {
                    bin: t.to_string(),
                    exists: true,
                    source: "env",
                };
            }
        }
    }

    let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
    let candidates: Vec<PathBuf> = if cfg!(target_os = "windows") {
        let local_app = dirs::data_local_dir().unwrap_or_else(|| home.join("AppData\\Local"));
        let pf = std::env::var("PROGRAMFILES").unwrap_or_else(|_| "C:\\Program Files".into());
        vec![
            home.join(".local\\share\\ego\\active_version_dir\\ego-browser.exe"),
            home.join(".local\\bin\\ego-browser.exe"),
            local_app.join("Programs\\ego\\ego-browser.exe"),
            local_app.join("ego\\active_version_dir\\ego-browser.exe"),
            local_app.join("Citro Labs\\ego lite\\Application\\ego-browser.exe"),
            PathBuf::from(&pf).join("Citro Labs\\ego lite\\Application\\ego-browser.exe"),
        ]
    } else if cfg!(target_os = "macos") {
        vec![
            home.join(".local/bin/ego-browser"),
            home.join(".local/share/ego/active_version_dir/ego-browser"),
            PathBuf::from("/Applications/ego lite.app/Contents/MacOS/ego-browser"),
            home.join("Applications/ego lite.app/Contents/MacOS/ego-browser"),
            PathBuf::from("/Applications/Ego.app/Contents/MacOS/ego-browser"),
            PathBuf::from("/usr/local/bin/ego-browser"),
            PathBuf::from("/opt/homebrew/bin/ego-browser"),
        ]
    } else {
        vec![
            home.join(".local/bin/ego-browser"),
            home.join(".local/share/ego/active_version_dir/ego-browser"),
            PathBuf::from("/usr/local/bin/ego-browser"),
            PathBuf::from("/usr/bin/ego-browser"),
            PathBuf::from("/opt/ego/ego-browser"),
            PathBuf::from("/opt/ego-lite/ego-browser"),
        ]
    };

    for c in candidates {
        if c.exists() {
            return ResolvedEgo {
                bin: c.to_string_lossy().to_string(),
                exists: true,
                source: "default-path",
            };
        }
    }

    // Check PATH via `where` / `which`
    let probe_cmd = if cfg!(target_os = "windows") { "where" } else { "which" };
    if let Ok(out) = std::process::Command::new(probe_cmd)
        .arg("ego-browser")
        .output()
    {
        if out.status.success() {
            let line = String::from_utf8_lossy(&out.stdout)
                .lines()
                .next()
                .unwrap_or("")
                .trim()
                .to_string();
            if !line.is_empty() && Path::new(&line).exists() {
                return ResolvedEgo {
                    bin: line,
                    exists: true,
                    source: "PATH",
                };
            }
        }
    }

    ResolvedEgo {
        bin: "ego-browser".to_string(),
        exists: false,
        source: "missing",
    }
}

pub fn parse_marked_json(combined: &str) -> Result<Value, String> {
    let idx = combined
        .rfind("RESULT_JSON:")
        .ok_or_else(|| {
            let preview: String = combined.chars().take(280).collect();
            format!("未能解析 ego-browser 返回的 RESULT_JSON: {preview}")
        })?;
    let tail = &combined[idx + "RESULT_JSON:".len()..];
    let first_line = tail.lines().next().unwrap_or(tail).trim();
    serde_json::from_str(first_line).map_err(|e| format!("RESULT_JSON 解析失败: {e}"))
}

pub fn extract_streamed_items(combined: &str) -> Vec<Value> {
    let mut items = Vec::new();
    for line in combined.lines() {
        let trimmed = line.trim_start();
        if let Some(raw) = trimmed.strip_prefix("ITEM_JSON:") {
            if let Ok(val) = serde_json::from_str::<Value>(raw.trim()) {
                items.push(val);
            }
        }
    }
    items
}

pub fn parse_patrol_progress_line(line: &str) -> Option<Value> {
    let trimmed = line.trim_start();
    let raw = trimmed.strip_prefix("PATROL_PROGRESS:")?;
    serde_json::from_str::<Value>(raw.trim()).ok()
}

pub fn parse_patrol_info_line(line: &str) -> Option<Value> {
    let trimmed = line.trim_start();
    let raw = trimmed.strip_prefix("PATROL_INFO:")?;
    serde_json::from_str::<Value>(raw.trim()).ok()
}

pub fn wrap_ego_script(script_body: &str, args: &Value) -> String {
    let args_json = serde_json::to_string(args).unwrap_or_else(|_| "{}".to_string());
    let blocked_json =
        serde_json::to_string(DEFAULT_BLOCKED_RESOURCE_PATTERNS).unwrap_or_else(|_| "[]".to_string());
    format!(
        "const __ARGS__ = {args_json};\n\
         const __OR_BLOCKED_RESOURCE_URLS = {blocked_json};\n\
         async function __orEnableResourceBlock(page, extraUrls = []) {{\n\
           try {{\n\
             const urls = [...__OR_BLOCKED_RESOURCE_URLS, ...(Array.isArray(extraUrls) ? extraUrls : [])];\n\
             await page.cdp(\"Network.enable\", {{}});\n\
             await page.cdp(\"Network.setBlockedURLs\", {{ urls }});\n\
           }} catch (_) {{}}\n\
         }}\n\
         async function __orDisableResourceBlock(page) {{\n\
           try {{ await page.cdp(\"Network.setBlockedURLs\", {{ urls: [] }}); }} catch (_) {{}}\n\
         }}\n\
         async function main() {{\n{script_body}\n}}\n\
         main().catch((e) => {{ console.error(e?.stack || String(e)); process.exit(1); }});\n"
    )
}

pub async fn run_ego_script_in_slot<F>(
    slots: &SlotManager,
    scope: &str,
    label: &str,
    kind: &str,
    custom_bin: &str,
    script_body: &str,
    args: Value,
    timeout_secs: u64,
    mut on_line: F,
) -> Result<(String, bool, bool), String>
where
    F: FnMut(&str),
{
    let (lease_opt, notices, cancelled) = slots.acquire_slot(scope, label, kind).await?;
    for n in notices {
        on_line(&n);
    }
    if cancelled || lease_opt.is_none() {
        return Ok((String::new(), false, true));
    }
    let _lease = lease_opt.unwrap();

    run_ego_script_raw(
        slots,
        scope,
        custom_bin,
        script_body,
        args,
        timeout_secs,
        &mut on_line,
    )
    .await
}

async fn run_ego_script_raw<F>(
    slots: &SlotManager,
    scope: &str,
    custom_bin: &str,
    script_body: &str,
    args: Value,
    timeout_secs: u64,
    on_line: &mut F,
) -> Result<(String, bool, bool), String>
where
    F: FnMut(&str),
{
    let resolved = resolve_ego_browser_binary(custom_bin);
    if !resolved.exists {
        return Err(get_ego_install_hint().to_string());
    }

    let greeting = script_body == crate::auto_greet::AUTO_GREET_JS;
    // ego-browser 2.3.1 routes nodejs output (even stdout.write) to stderr.
    // Bind the result to this invocation so diagnostics cannot act as receipts.
    let greeting_tag = greeting.then(|| format!("OR_RESULT_{:032x}:", rand::random::<u128>()));
    let wrapped = match &greeting_tag {
        Some(tag) => wrap_ego_script(&script_body.replace("RESULT_JSON:", tag), &args),
        None => wrap_ego_script(script_body, &args),
    };

    let mut cmd = Command::new(&resolved.bin);
    cmd.arg("nodejs")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    if let Some(parent) = Path::new(&resolved.bin).parent() {
        let cur_path = std::env::var("PATH").unwrap_or_default();
        let sep = if cfg!(target_os = "windows") { ";" } else { ":" };
        cmd.env("PATH", format!("{}{}{}", parent.to_string_lossy(), sep, cur_path));
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动 ego-browser 失败: {e}"))?;

    if let Some(mut stdin) = child.stdin.take() {
        let script_bytes = wrapped.into_bytes();
        tokio::spawn(async move {
            let _ = stdin.write_all(&script_bytes).await;
            let _ = stdin.shutdown().await;
        });
    }

    let pid = child.id();
    slots.set_pid(scope, pid);

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<(String, bool)>();
    let tx_out = tx.clone();
    let tx_err = tx.clone();
    drop(tx);

    if let Some(out) = stdout {
        tokio::spawn(async move {
            let mut reader = BufReader::new(out).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                let _ = tx_out.send((line, false));
            }
        });
    }
    if let Some(err) = stderr {
        tokio::spawn(async move {
            let mut reader = BufReader::new(err).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                let _ = tx_err.send((line, true));
            }
        });
    }

    let deadline = Instant::now() + Duration::from_secs(timeout_secs);
    let mut combined_lines: Vec<String> = Vec::new();
    let mut timed_out = false;

    loop {
        tokio::select! {
            maybe = rx.recv() => {
                match maybe {
                    Some((line, _is_err)) => {
                        if let Some(tag) = &greeting_tag {
                            if let Some(result) = line.trim_start().strip_prefix(tag) {
                                combined_lines.push(format!("RESULT_JSON:{result}"));
                            }
                            continue;
                        }
                        if !line.trim_start().starts_with("RESULT_JSON:") {
                            on_line(&line);
                        }
                        combined_lines.push(line);
                    }
                    None => break,
                }
            }
            _ = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)) => {
                timed_out = true;
                if let Some(p) = pid {
                    kill_pid_tree(p);
                }
                let _ = child.kill().await;
                break;
            }
        }
    }

    let status = child.wait().await.ok();
    slots.set_pid(scope, None);
    let aborted = slots.is_aborted(scope);
    let combined = combined_lines.join("\n");

    if aborted {
        return Ok((combined, timed_out, true));
    }
    if timed_out {
        return Ok((combined, true, false));
    }
    let exit_ok = status.map(|s| s.success()).unwrap_or(false);
    if greeting && !exit_ok {
        return Err("首招呼脚本异常退出，结果未确认".into());
    }
    if !exit_ok && !combined.contains("RESULT_JSON:") {
        let code = status.and_then(|s| s.code()).unwrap_or(-1);
        return Err(format!("ego-browser exited with code {code}\n{combined}"));
    }

    Ok((combined, false, false))
}

pub async fn check_ego_environment(
    slots: &SlotManager,
    custom_path: &str,
    probe_profiles: bool,
) -> Value {
    let resolved = resolve_ego_browser_binary(custom_path);
    let hint = get_ego_install_hint();
    let setup_guide = build_ego_setup_guide();
    if !resolved.exists {
        return json!({
            "ok": false,
            "installed": false,
            "bin": resolved.bin,
            "source": resolved.source,
            "profiles": [],
            "platform": std::env::consts::OS,
            "install_hint": hint,
            "setup_guide": setup_guide,
            "message": "未在本机检测到 ego-browser 可执行文件（离线筛选与 AI 助聊仍可正常使用）",
        });
    }
    if !probe_profiles {
        return json!({
            "ok": true,
            "installed": true,
            "bin": resolved.bin,
            "source": resolved.source,
            "profiles": [],
            "platform": std::env::consts::OS,
            "install_hint": hint,
            "setup_guide": setup_guide,
            "message": format!("已检测到 ego-browser ({})", resolved.bin),
        });
    }

    match run_ego_script_in_slot(
        slots,
        "ENV_PROBE",
        "检测 Ego 环境与账号配置",
        "INTERACTIVE",
        custom_path,
        LIST_PROFILES_JS,
        json!({}),
        25,
        |_| {},
    )
    .await
    {
        Ok((combined, _, _)) => {
            if let Ok(profiles) = parse_marked_json(&combined) {
                json!({
                    "ok": true,
                    "installed": true,
                    "bin": resolved.bin,
                    "source": resolved.source,
                    "profiles": profiles,
                    "platform": std::env::consts::OS,
                    "install_hint": hint,
                    "setup_guide": setup_guide,
                    "message": "Ego 环境与浏览器配置就绪",
                })
            } else {
                json!({
                    "ok": false,
                    "installed": true,
                    "bin": resolved.bin,
                    "source": resolved.source,
                    "profiles": [],
                    "platform": std::env::consts::OS,
                    "install_hint": hint,
                    "setup_guide": setup_guide,
                    "message": "检测到 ego-browser，但配置探测返回异常（请先打开 Ego Lite 完成首次引导后再重试）",
                })
            }
        }
        Err(e) => json!({
            "ok": false,
            "installed": true,
            "bin": resolved.bin,
            "source": resolved.source,
            "profiles": [],
            "platform": std::env::consts::OS,
            "install_hint": hint,
            "setup_guide": setup_guide,
            "message": e,
        }),
    }
}

pub fn build_boss_search_url(
    query: &str,
    city: &str,
    job_type: &str,
    experience: &str,
    salary: &str,
) -> String {
    let mut url = url::Url::parse("https://www.zhipin.com/web/geek/jobs").unwrap();
    {
        let mut qp = url.query_pairs_mut();
        if !query.trim().is_empty() {
            qp.append_pair("query", query.trim());
        }
        let c = if city.trim().is_empty() { "100010000" } else { city.trim() };
        qp.append_pair("city", c);
        if !job_type.trim().is_empty() {
            qp.append_pair("jobType", job_type.trim());
        }
        if !experience.trim().is_empty() {
            qp.append_pair("experience", experience.trim());
        }
        if !salary.trim().is_empty() {
            qp.append_pair("salary", salary.trim());
        }
    }
    url.to_string()
}

pub fn build_job51_search_url(query: &str, city_name: &str) -> String {
    let job_area = match city_name.trim().trim_end_matches('市') {
        "北京" => "010000",
        "上海" => "020000",
        "广州" => "030200",
        "深圳" => "040000",
        "杭州" => "080200",
        "成都" => "090200",
        "南京" => "070200",
        "武汉" => "180200",
        "西安" => "200200",
        "苏州" => "070300",
        _ => "000000",
    };
    let mut url = url::Url::parse("https://we.51job.com/pc/search").unwrap();
    {
        let mut qp = url.query_pairs_mut();
        qp.append_pair("jobArea", job_area);
        qp.append_pair("searchType", "2");
        if !query.trim().is_empty() {
            qp.append_pair("keyword", query.trim());
        }
    }
    url.to_string()
}

pub fn build_nowcoder_search_url(query: &str, city_name: &str) -> String {
    let clean_city = city_name.trim().trim_end_matches('市');
    let mut url = url::Url::parse("https://www.nowcoder.com/jobs/fulltime/center").unwrap();
    {
        let mut qp = url.query_pairs_mut();
        qp.append_pair("recruitType", "3");
        if !clean_city.is_empty() && clean_city != "全国" {
            qp.append_pair("city", clean_city);
        }
        let q_low = query.to_lowercase();
        if q_low.contains("测试") || q_low.contains("测开") || q_low.contains("qa") || q_low.contains("quality") {
            qp.append_pair("careerJob", "11025");
        }
    }
    url.to_string()
}

pub fn build_liepin_search_url(query: &str, city_name: &str) -> String {
    let dq = match city_name.trim().trim_end_matches('市') {
        "北京" => "010",
        "上海" => "020",
        "广州" => "050020",
        "深圳" => "050090",
        "杭州" => "070020",
        "成都" => "280020",
        "南京" => "060020",
        "武汉" => "170020",
        "西安" => "270020",
        "苏州" => "060080",
        _ => "410",
    };
    let mut url = url::Url::parse("https://www.liepin.com/zhaopin/").unwrap();
    {
        let mut qp = url.query_pairs_mut();
        qp.append_pair("dq", dq);
        if !query.trim().is_empty() {
            qp.append_pair("key", query.trim());
        }
    }
    url.to_string()
}

pub fn build_zhaopin_search_url(query: &str, city_name: &str) -> String {
    // 489 = 全国, 常用城市映射，其余通过关键词/默认城市检索
    let jl = match city_name.trim().trim_end_matches('市') {
        "北京" => "530",
        "上海" => "538",
        "广州" => "763",
        "深圳" => "765",
        "杭州" => "653",
        "成都" => "801",
        "南京" => "635",
        "武汉" => "736",
        "西安" => "854",
        "苏州" => "639",
        _ => "489",
    };
    let mut url = url::Url::parse("https://www.zhaopin.com/jobs/").unwrap();
    {
        let mut qp = url.query_pairs_mut();
        qp.append_pair("jl", jl);
        qp.append_pair("pageMode", "search");
        if !query.trim().is_empty() {
            qp.append_pair("kw", query.trim());
        }
    }
    url.to_string()
}

pub fn normalize_parsed_resume(
    parsed: &Value,
    track_key: &str,
    job_profile_key: &str,
    candidate_years_override: &str,
) -> Value {
    let raw_text = parsed.get("fullRawText").and_then(|v| v.as_str()).unwrap_or("");
    let skill_text = parsed.get("skillText").and_then(|v| v.as_str()).unwrap_or("");
    let summary_text = parsed.get("summaryText").and_then(|v| v.as_str()).unwrap_or("");
    let expect_text = parsed.get("expectText").and_then(|v| v.as_str()).unwrap_or("");
    let corpus_lower = format!("{skill_text}\n{summary_text}\n{raw_text}").to_lowercase();

    let mut skills_arr: Vec<String> = Vec::new();
    let mut seen_skills: HashSet<String> = HashSet::new();
    for s in parse_keyword_list(skill_text) {
        let low = s.to_lowercase();
        if !low.is_empty() && seen_skills.insert(low) {
            skills_arr.push(s);
        }
    }
    let preset = get_job_profile_preset(job_profile_key);
    for cap in &preset.taxonomy {
        let hit = cap.aliases.iter().any(|a| matches_alias_lower(&corpus_lower, &a.to_lowercase()));
        if hit && seen_skills.insert(cap.key.to_lowercase()) {
            skills_arr.push(cap.key.clone());
        }
    }
    skills_arr.truncate(24);

    let experiences: Vec<Value> = parsed
        .get("workItems")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .map(|w| {
                    let company = w.get("company").and_then(|v| v.as_str()).unwrap_or("");
                    let role = w.get("role").and_then(|v| v.as_str()).unwrap_or("");
                    let period = w.get("period").and_then(|v| v.as_str()).unwrap_or("");
                    let content = w.get("content").and_then(|v| v.as_str()).unwrap_or("");
                    let raw = w.get("raw").and_then(|v| v.as_str()).unwrap_or("");
                    json!({
                        "company": if company.is_empty() { raw.lines().next().unwrap_or("") } else { company },
                        "role": role,
                        "period": period,
                        "content": if content.is_empty() { raw } else { content },
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    let projects: Vec<Value> = parsed
        .get("projectItems")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .map(|p| {
                    let name = p.get("name").and_then(|v| v.as_str()).unwrap_or("");
                    let role = p.get("role").and_then(|v| v.as_str()).unwrap_or("");
                    let period = p.get("period").and_then(|v| v.as_str()).unwrap_or("");
                    let content = p.get("content").and_then(|v| v.as_str()).unwrap_or("");
                    let raw = p.get("raw").and_then(|v| v.as_str()).unwrap_or("");
                    json!({
                        "name": if name.is_empty() { raw.lines().next().unwrap_or("") } else { name },
                        "role": role,
                        "period": period,
                        "content": if content.is_empty() { raw } else { content },
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    let edu_text_raw = parsed.get("eduText").and_then(|v| v.as_str()).unwrap_or("").trim();
    let edu_clean = edu_text_raw.trim_start_matches("教育经历").trim();
    let edu_source_lines: Vec<String> = if !edu_clean.is_empty() {
        edu_clean.lines().map(|l| l.trim().to_string()).filter(|l| !l.is_empty()).collect()
    } else {
        parsed
            .get("eduItems")
            .and_then(|v| v.as_array())
            .and_then(|arr| arr.first())
            .and_then(|e| e.get("raw").and_then(|v| v.as_str()))
            .map(|r| r.lines().map(|l| l.trim().to_string()).filter(|l| !l.is_empty()).collect())
            .unwrap_or_default()
    };
    let mut education: Vec<Value> = Vec::new();
    if !edu_source_lines.is_empty() {
        let re_year = Regex::new(r"20\d{2}").unwrap();
        let re_deg = Regex::new(r"本科|硕士|大专|博士").unwrap();
        let school = edu_source_lines.first().cloned().unwrap_or_default();
        let period = edu_source_lines.iter().find(|l| re_year.is_match(l)).cloned().unwrap_or_default();
        let major = edu_source_lines.get(2).cloned().unwrap_or_default();
        let degree = edu_source_lines.iter().find(|l| re_deg.is_match(l)).cloned().unwrap_or_default();
        let exp_idx = edu_source_lines.iter().position(|l| l == "经历" || l == "经历:" || l == "经历：");
        let content = if let Some(idx) = exp_idx {
            edu_source_lines[idx + 1..].join("\n")
        } else {
            String::new()
        };
        education.push(json!({
            "school": school,
            "period": period,
            "major": major,
            "degree": degree,
            "content": content,
        }));
    }

    let years_label = {
        let ov = candidate_years_override.trim();
        let parsed_y = parsed.get("yearsLabel").and_then(|v| v.as_str()).unwrap_or("").trim();
        if !ov.is_empty() {
            ov.to_string()
        } else {
            parsed_y.to_string()
        }
    };

    let candidate_name = parsed
        .get("candidateName")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();

    let combined_summary = if !summary_text.is_empty() {
        summary_text.to_string()
    } else {
        expect_text.to_string()
    };

    json!({
        "track_key": track_key,
        "source": "boss_online_sync",
        "candidate_name": candidate_name,
        "years_label": years_label,
        "summary": combined_summary,
        "skills": skills_arr,
        "experiences": experiences,
        "projects": projects,
        "education": education,
        "raw_text": raw_text,
        "synced_at": crate::db::now_iso(),
    })
}

pub async fn search_companies_intel_via_ego<F>(
    slots: &SlotManager,
    custom_bin: &str,
    company_names: &[String],
    profile_id: &str,
    mut on_log: F,
) -> HashMap<String, Value>
where
    F: FnMut(&str),
{
    let mut unique: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for c in company_names {
        let t = c.trim();
        if !t.is_empty() && seen.insert(t.to_string()) {
            unique.push(t.to_string());
        }
    }
    if unique.is_empty() {
        return HashMap::new();
    }

    let timeout_secs = (90u64).max((unique.len() as u64) * 25);
    let label = format!("企业三段式深度尽调（{} 家公司）", unique.len());
    on_line_safe(&mut on_log, &format!("正在通过 Ego 进行企业工商与口碑排查（{} 家）...", unique.len()));

    let res = run_ego_script_in_slot(
        slots,
        profile_id,
        &label,
        "PATROL",
        custom_bin,
        SEARCH_COMPANIES_JS,
        json!({ "companies": unique, "profileId": profile_id }),
        timeout_secs,
        |line| on_log(line),
    )
    .await;

    let mut out = HashMap::new();
    if let Ok((combined, _, _)) = res {
        if let Ok(parsed) = parse_marked_json(&combined) {
            if let Some(obj) = parsed.get("results").and_then(|v| v.as_object()) {
                for (cname, item) in obj {
                    let analyzed = analyze_search_snippets(cname, item);
                    out.insert(cname.clone(), analyzed);
                }
            }
        }
    }
    out
}

fn on_line_safe<F: FnMut(&str)>(f: &mut F, msg: &str) {
    f(msg);
}

pub fn make_short_sha1_id(prefix: &str, raw: &str) -> String {
    let mut hasher = Sha1::new();
    hasher.update(raw.as_bytes());
    let hex = format!("{:x}", hasher.finalize());
    let short: String = hex.chars().take(12).collect();
    format!("{prefix}:{short}")
}

pub fn extract_boss_encrypt_job_id(url: &str) -> String {
    let re = Regex::new(r"/job_detail/([A-Za-z0-9_-]+)\.html").unwrap();
    re.captures(url)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().to_string())
        .unwrap_or_default()
}

pub fn build_commute_payload_and_calc(
    raw_items: &[Value],
    home_address: &str,
    home_resolved: &str,
    commute_mode: &str,
) -> Vec<Value> {
    let now = crate::db::now_iso();
    raw_items
        .iter()
        .map(|it| {
            let straight = it.get("straightLineM").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let route = it.get("route");
            let calc = if let Some(r) = route.filter(|v| v.is_object()) {
                let lines = r
                    .get("lines")
                    .and_then(|v| v.as_array())
                    .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                    .unwrap_or_default();
                calculate_commute_metrics(&CommuteInput {
                    distance_m: r.get("distanceM").and_then(|v| v.as_f64()).unwrap_or(0.0),
                    total_sec: r.get("totalSec").and_then(|v| v.as_f64()).unwrap_or(0.0),
                    walk_distance_m: r.get("walkDistanceM").and_then(|v| v.as_f64()).unwrap_or(0.0),
                    walk_sec: r.get("walkSec").and_then(|v| v.as_f64()).unwrap_or(0.0),
                    price_fen: r.get("priceFen").and_then(|v| v.as_f64()).unwrap_or(0.0),
                    straight_line_m: straight,
                    lines,
                }, commute_mode)
            } else {
                calculate_commute_metrics(&CommuteInput {
                    straight_line_m: straight,
                    ..Default::default()
                }, commute_mode)
            };

            let mut item_obj = it.clone();
            let dest_addr = it
                .get("work_address")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .or_else(|| it.get("dest_addr").and_then(|v| v.as_str()))
                .or_else(|| it.get("dest_name").and_then(|v| v.as_str()))
                .unwrap_or("");
            let mut commute = calc;
            if let Some(m) = commute.as_object_mut() {
                m.insert("home_address".to_string(), json!(home_address));
                m.insert("home_resolved".to_string(), json!(home_resolved));
                m.insert("dest_address".to_string(), json!(dest_addr));
                m.insert("computed_at".to_string(), json!(now));
            }
            item_obj["commute"] = commute;
            item_obj
        })
        .collect()
}

pub fn baidu_city_code(city: &str) -> i64 {
    match city.trim().trim_end_matches('市') {
        "广州" => 257,
        "深圳" => 340,
        "北京" => 131,
        "上海" => 289,
        "杭州" => 179,
        "成都" => 75,
        "武汉" => 218,
        "南京" => 315,
        "苏州" => 224,
        "西安" => 233,
        "佛山" => 138,
        "东莞" => 119,
        "珠海" => 140,
        _ => 257,
    }
}

pub fn make_search_intel_placeholder(company_name: &str) -> Value {
    json!({
        "company_name": company_name,
        "query": build_search_query(company_name),
        "search_status": "SKIPPED",
        "hit_background_check": false,
        "matched_vendors": [],
        "matched_signals": [],
        "snippets": [],
        "summary": ""
    })
}
