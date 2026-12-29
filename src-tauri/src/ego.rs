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
pub const REAP_CLOSE_SPACE_JS: &str = include_str!("../ego_scripts/reap_close_space.js");
pub const REAP_LIST_SPACES_JS: &str = include_str!("../ego_scripts/reap_list_spaces.js");
pub const SEARCH_COMPANIES_JS: &str = include_str!("../ego_scripts/search_companies.js");
pub const SYNC_RESUME_JS: &str = include_str!("../ego_scripts/sync_resume.js");
pub const SCRAPE_BOSS_JS: &str = include_str!("../ego_scripts/scrape_boss.js");
pub const OPEN_BOSS_JOB_JS: &str = include_str!("../ego_scripts/open_boss_job.js");
pub const OPEN_BOSS_CHAT_JS: &str = include_str!("../ego_scripts/open_boss_chat.js");
pub const DELIVER_BOSS_JS: &str = include_str!("../ego_scripts/deliver_boss.js");
pub const FETCH_PHONE_JS: &str = include_str!("../ego_scripts/fetch_phone.js");
pub const SYNC_BOSS_CHATS_JS: &str = concat!(include_str!("../ego_scripts/boss_thread.js"), "\n", include_str!("../ego_scripts/sync_boss_chats.js"));
pub const FETCH_CHAT_MSGS_JS: &str = concat!(include_str!("../ego_scripts/boss_thread.js"), "\n", include_str!("../ego_scripts/fetch_chat_msgs.js"));
pub const SEND_BOSS_REPLY_JS: &str = include_str!("../ego_scripts/send_boss_reply.js");
pub const RENDER_RESUME_IMAGE_JS: &str = include_str!("../ego_scripts/render_resume_image.js");
pub const RENDER_RESUME_PDF_JS: &str = include_str!("../ego_scripts/render_resume_pdf.js");
pub const ENRICH_COMMUTE_JS: &str = include_str!("../ego_scripts/enrich_commute.js");
pub const SYNC_LIEPIN_JS: &str = include_str!("../ego_scripts/sync_liepin.js");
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
         const __OR_TRACK_SPACES = !__ARGS__.__orInternalReaper;\n\
         const __OR_TRACE_FILE = typeof __ARGS__.__orSpaceTraceFile === \"string\" ? __ARGS__.__orSpaceTraceFile : \"\";\n\
         const __OR_HOST_PID = Number(__ARGS__.__orHostPid || 0);\n\
         let __OR_FS = null;\n\
         if (__OR_TRACK_SPACES && __OR_TRACE_FILE) {{ try {{ __OR_FS = await import(\"node:fs\"); }} catch (_) {{}} }}\n\
         const __OR_ORIG_TASK_SPACE = typeof taskSpace === \"function\" ? taskSpace : null;\n\
         const __OR_ORIG_CREATE_SPACE = typeof createTaskSpace === \"function\" ? createTaskSpace : null;\n\
         const __OR_ORIG_USE_SPACE = typeof useTaskSpace === \"function\" ? useTaskSpace : null;\n\
         function __orEmitSpaceEvent(event, id, name) {{\n\
           if (!__OR_TRACK_SPACES) return;\n\
           try {{\n\
             const n = Number(id);\n\
             const payload = JSON.stringify({{ pid: __OR_HOST_PID, event, id: Number.isFinite(n) && n > 0 ? n : null, name: String(name || \"\"), ts: Date.now() }});\n\
             if (__OR_FS && __OR_TRACE_FILE) {{ try {{ __OR_FS.appendFileSync(__OR_TRACE_FILE, payload + \"\\n\", \"utf8\"); }} catch (_) {{}} }}\n\
             console.log(\"OR_EGO_SPACE_EVENT:\" + payload);\n\
           }} catch (_) {{}}\n\
         }}\n\
         function __orWrapTrackedTask(t, spaceName) {{\n\
           if (!__OR_TRACK_SPACES || !t || (typeof t !== \"object\" && typeof t !== \"function\")) return t;\n\
           const sid = t.spaceId != null ? Number(t.spaceId) : null;\n\
           const sname = String(spaceName || t.name || \"\");\n\
           __orEmitSpaceEvent(\"open\", sid, sname);\n\
           return new Proxy(t, {{\n\
             get(target, prop, receiver) {{\n\
               const val = Reflect.get(target, prop, target);\n\
               if (prop === \"handOff\" && typeof val === \"function\") {{\n\
                 return async (...a) => {{\n\
                   const r = await val.apply(target, a);\n\
                   __orEmitSpaceEvent(\"handoff\", target.spaceId != null ? Number(target.spaceId) : sid, sname);\n\
                   return r;\n\
                 }};\n\
               }}\n\
               if (prop === \"finish\" && typeof val === \"function\") {{\n\
                 return async (...a) => {{\n\
                   const r = await val.apply(target, a);\n\
                   __orEmitSpaceEvent(\"finish\", target.spaceId != null ? Number(target.spaceId) : sid, sname);\n\
                   return r;\n\
                 }};\n\
               }}\n\
               return typeof val === \"function\" ? val.bind(target) : val;\n\
             }},\n\
           }});\n\
         }}\n\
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
         async function main() {{\n\
           const taskSpace = __OR_ORIG_TASK_SPACE ? async (nameOrId, opts) => __orWrapTrackedTask(await __OR_ORIG_TASK_SPACE(nameOrId, opts), typeof nameOrId === \"string\" ? nameOrId : \"\") : undefined;\n\
           const createTaskSpace = __OR_ORIG_CREATE_SPACE ? async (name, opts) => __orWrapTrackedTask(await __OR_ORIG_CREATE_SPACE(name, opts), typeof name === \"string\" ? name : \"\") : undefined;\n\
           const useTaskSpace = __OR_ORIG_USE_SPACE ? async (nameOrId) => __orWrapTrackedTask(await __OR_ORIG_USE_SPACE(nameOrId), typeof nameOrId === \"string\" ? nameOrId : \"\") : undefined;\n\
           async function __orAcquireReusableSpace(prefix, profileId) {{\n\
             if (__OR_TRACK_SPACES && typeof listTaskSpaces === \"function\" && useTaskSpace) {{\n\
               try {{\n\
                 const activeIds = new Set((Array.isArray(__ARGS__.__orActiveSpaceIds) ? __ARGS__.__orActiveSpaceIds : []).map(Number).filter((n) => n > 0));\n\
                 const activeNames = new Set((Array.isArray(__ARGS__.__orActiveSpaceNames) ? __ARGS__.__orActiveSpaceNames : []).map(String).filter(Boolean));\n\
                 const list = await listTaskSpaces().catch(() => []);\n\
                 const cand = (Array.isArray(list) ? list : []).find((s) => {{\n\
                   if (!s || s.createdBy !== \"agent\" || s.ownership !== \"agent\") return false;\n\
                   const n = String(s.name || \"\");\n\
                   if (!n.startsWith(prefix)) return false;\n\
                   if (profileId && s.profileId && s.profileId !== profileId) return false;\n\
                   if (activeIds.has(Number(s.id)) || activeNames.has(n)) return false;\n\
                   const titles = Array.isArray(s.recentTabTitles) ? s.recentTabTitles.join(\" \") : \"\";\n\
                   if (/zenithqa|testflow|学信|chsi|notion|验证|安全|登录|扫码/i.test(titles)) return false;\n\
                   return true;\n\
                 }});\n\
                 if (cand) {{\n\
                   const reused = await useTaskSpace(cand.id);\n\
                   const tabs = typeof reused.tabs === \"function\" ? await reused.tabs().catch(() => []) : [];\n\
                   const hasForeign = (Array.isArray(tabs) ? tabs : []).some((tb) => tb && ((tb.openedBy && tb.openedBy !== \"agent\") || /127\\.0\\.0\\.1|localhost|zenithqa|testflow|chsi|notion/i.test(String(tb.url || \"\") + \" \" + String(tb.title || \"\"))));\n\
                   if (!hasForeign) {{\n\
                     const pages = typeof reused.pages === \"function\" ? await reused.pages().catch(() => []) : [];\n\
                     for (let i = 1; i < pages.length; i++) {{ try {{ await pages[i].close(); }} catch (_) {{}} }}\n\
                     return reused;\n\
                   }}\n\
                 }}\n\
               }} catch (_) {{}}\n\
             }}\n\
             return await taskSpace(prefix + Date.now(), {{ profileId }});\n\
           }}\n\
{script_body}\n}}\n\
         main().catch((e) => {{ console.error(e?.stack || String(e)); process.exit(1); }});\n"
    )
}

fn ego_active_spaces_dir() -> PathBuf {
    if let Ok(d) = std::env::var("OFFERROUTER_DATA_DIR") {
        if !d.trim().is_empty() {
            return PathBuf::from(d).join("ego-active-spaces");
        }
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        if !local.trim().is_empty() {
            return PathBuf::from(local).join("OfferRouter").join("data").join("ego-active-spaces");
        }
    }
    std::env::temp_dir().join("offerrouter-ego-active-spaces")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrackedSpaceRef {
    pub id: Option<i64>,
    pub name: String,
}

struct ActiveSpaceLeaseFile {
    path: PathBuf,
}

impl ActiveSpaceLeaseFile {
    fn new(dir: &Path) -> Self {
        let _ = std::fs::create_dir_all(dir);
        let name = format!("pid-{}-{:016x}.json", std::process::id(), rand::random::<u64>());
        Self { path: dir.join(name) }
    }

    fn sync(&self, ids: &HashSet<i64>, names: &HashSet<String>) {
        if ids.is_empty() && names.is_empty() {
            let _ = std::fs::remove_file(&self.path);
            return;
        }
        let payload = json!({
            "pid": std::process::id(),
            "ids": ids.iter().copied().collect::<Vec<_>>(),
            "names": names.iter().cloned().collect::<Vec<_>>(),
            "updatedAt": chrono::Utc::now().timestamp_millis(),
        });
        let _ = std::fs::write(&self.path, payload.to_string());
    }
}

impl Drop for ActiveSpaceLeaseFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

fn read_live_active_spaces(dir: &Path) -> (HashSet<i64>, HashSet<String>) {
    let mut ids = HashSet::new();
    let mut names = HashSet::new();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return (ids, names);
    };
    let now_ms = chrono::Utc::now().timestamp_millis();
    for entry in entries.flatten() {
        let path = entry.path();
        let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("");
        if ext == "ndjson" {
            let Ok(raw) = std::fs::read_to_string(&path) else { continue };
            let mut file_pid: u32 = 0;
            let mut last_ts: i64 = 0;
            let mut open_ids: HashSet<i64> = HashSet::new();
            let mut open_names: HashSet<String> = HashSet::new();
            for line in raw.lines() {
                let Ok(v) = serde_json::from_str::<Value>(line.trim()) else { continue };
                if let Some(p) = v.get("pid").and_then(Value::as_u64) {
                    if p > 0 { file_pid = p as u32; }
                }
                if let Some(t) = v.get("ts").and_then(Value::as_i64) {
                    last_ts = last_ts.max(t);
                }
                let ev = v.get("event").and_then(Value::as_str).unwrap_or("");
                let id = v.get("id").and_then(Value::as_i64).filter(|n| *n > 0);
                let name = v.get("name").and_then(Value::as_str).unwrap_or("").trim().to_string();
                match ev {
                    "open" => {
                        if let Some(i) = id { open_ids.insert(i); }
                        if !name.is_empty() { open_names.insert(name); }
                    }
                    "finish" | "handoff" => {
                        if let Some(i) = id { open_ids.remove(&i); }
                        if !name.is_empty() { open_names.remove(&name); }
                    }
                    _ => {}
                }
            }
            let alive = file_pid > 0
                && cross_lock_process_alive(file_pid)
                && (last_ts == 0 || now_ms.saturating_sub(last_ts) < 30 * 60 * 1000);
            if !alive {
                if file_pid > 0 {
                    let _ = std::fs::remove_file(&path);
                }
                continue;
            }
            ids.extend(open_ids);
            names.extend(open_names);
            continue;
        }
        if ext != "json" {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(v) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let pid = v.get("pid").and_then(Value::as_u64).unwrap_or(0) as u32;
        let updated = v.get("updatedAt").and_then(Value::as_i64).unwrap_or(0);
        let alive = cross_lock_process_alive(pid) && now_ms.saturating_sub(updated) < 30 * 60 * 1000;
        if !alive {
            let _ = std::fs::remove_file(&path);
            continue;
        }
        if let Some(arr) = v.get("ids").and_then(Value::as_array) {
            for x in arr {
                if let Some(id) = x.as_i64() {
                    if id > 0 {
                        ids.insert(id);
                    }
                }
            }
        }
        if let Some(arr) = v.get("names").and_then(Value::as_array) {
            for x in arr {
                if let Some(n) = x.as_str() {
                    if !n.is_empty() {
                        names.insert(n.to_string());
                    }
                }
            }
        }
    }
    (ids, names)
}

#[derive(Default)]
struct RunSpaceTracker {
    opened: Vec<TrackedSpaceRef>,
    active_ids: HashSet<i64>,
    active_names: HashSet<String>,
    handed_off_ids: HashSet<i64>,
    handed_off_names: HashSet<String>,
    finished_ids: HashSet<i64>,
    finished_names: HashSet<String>,
}

impl RunSpaceTracker {
    fn record_line(&mut self, line: &str, lease: &ActiveSpaceLeaseFile) -> bool {
        let Some(idx) = line.find("OR_EGO_SPACE_EVENT:") else {
            return false;
        };
        let rest = &line[idx + "OR_EGO_SPACE_EVENT:".len()..];
        let Ok(v) = serde_json::from_str::<Value>(rest.trim()) else {
            return true;
        };
        let ev = v.get("event").and_then(Value::as_str).unwrap_or("");
        let id = v.get("id").and_then(Value::as_i64).filter(|n| *n > 0);
        let name = v.get("name").and_then(Value::as_str).unwrap_or("").trim().to_string();
        match ev {
            "open" => {
                if let Some(i) = id {
                    self.active_ids.insert(i);
                }
                if !name.is_empty() {
                    self.active_names.insert(name.clone());
                }
                if id.is_some() || !name.is_empty() {
                    let exists = self.opened.iter().any(|s| {
                        (id.is_some() && s.id == id) || (!name.is_empty() && s.name == name)
                    });
                    if !exists {
                        self.opened.push(TrackedSpaceRef { id, name });
                    }
                }
                lease.sync(&self.active_ids, &self.active_names);
            }
            "handoff" => {
                if let Some(i) = id {
                    self.handed_off_ids.insert(i);
                    self.active_ids.remove(&i);
                }
                if !name.is_empty() {
                    self.handed_off_names.insert(name.clone());
                    self.active_names.remove(&name);
                }
                lease.sync(&self.active_ids, &self.active_names);
            }
            "finish" => {
                if let Some(i) = id {
                    self.finished_ids.insert(i);
                    self.active_ids.remove(&i);
                }
                if !name.is_empty() {
                    self.finished_names.insert(name.clone());
                    self.active_names.remove(&name);
                }
                lease.sync(&self.active_ids, &self.active_names);
            }
            _ => {}
        }
        true
    }

    fn unclosed_temp_spaces(&self) -> Vec<TrackedSpaceRef> {
        self.opened
            .iter()
            .filter(|s| {
                let is_finished = s.id.is_some_and(|i| self.finished_ids.contains(&i))
                    || (!s.name.is_empty() && self.finished_names.contains(&s.name));
                let is_handed = s.id.is_some_and(|i| self.handed_off_ids.contains(&i))
                    || (!s.name.is_empty() && self.handed_off_names.contains(&s.name));
                if is_finished || is_handed {
                    return false;
                }
                // Only auto-reclaim spaces with known OfferRouter temporary names (or tracked numeric IDs when name is empty from useTaskSpace(id)).
                if s.name.is_empty() {
                    return s.id.is_some();
                }
                is_reclaimable_offerrouter_space_name(&s.name)
            })
            .cloned()
            .collect()
    }
}

fn ego_cross_lock_dir() -> PathBuf {
    if let Ok(d) = std::env::var("OFFERROUTER_DATA_DIR") {
        if !d.trim().is_empty() {
            return PathBuf::from(d).join("ego-cross-locks");
        }
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        if !local.trim().is_empty() {
            return PathBuf::from(local).join("OfferRouter").join("data").join("ego-cross-locks");
        }
    }
    std::env::temp_dir().join("offerrouter-ego-cross-locks")
}

#[cfg(windows)]
fn cross_lock_process_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    unsafe extern "system" {
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut std::ffi::c_void;
        fn GetExitCodeProcess(h: *mut std::ffi::c_void, code: *mut u32) -> i32;
        fn CloseHandle(h: *mut std::ffi::c_void) -> i32;
    }
    unsafe {
        let h = OpenProcess(0x1000, 0, pid); // PROCESS_QUERY_LIMITED_INFORMATION
        if h.is_null() {
            return false;
        }
        let mut code: u32 = 0;
        let ok = GetExitCodeProcess(h, &mut code);
        CloseHandle(h);
        ok != 0 && code == 259 // STILL_ACTIVE
    }
}

#[cfg(not(windows))]
fn cross_lock_process_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    PathBuf::from(format!("/proc/{}", pid)).exists()
}

struct CrossProcessEgoLock {
    path: PathBuf,
    token: String,
}

impl Drop for CrossProcessEgoLock {
    fn drop(&mut self) {
        if let Ok(raw) = std::fs::read_to_string(&self.path) {
            if raw.lines().next().unwrap_or("") == self.token {
                let _ = std::fs::remove_file(&self.path);
            }
        }
    }
}

fn try_acquire_cross_ego_lock(
    dir: &Path,
    scope: &str,
    label: &str,
    stale_after_secs: u64,
) -> Result<Option<CrossProcessEgoLock>, String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("创建跨进程锁目录失败: {e}"))?;
    let mut hasher = Sha1::new();
    hasher.update(scope.as_bytes());
    let hex: String = format!("{:x}", hasher.finalize());
    let path = dir.join(format!("scope-{}.lock", &hex[..16]));
    let token = format!("{:x}", rand::random::<u128>());
    let payload = format!(
        "{}\n{}\n{}\n{}",
        token,
        std::process::id(),
        chrono::Utc::now().timestamp(),
        label.chars().take(60).collect::<String>()
    );
    match std::fs::OpenOptions::new().write(true).create_new(true).open(&path) {
        Ok(mut f) => {
            use std::io::Write;
            if f.write_all(payload.as_bytes()).is_err() {
                let _ = std::fs::remove_file(&path);
                return Err("写入跨进程锁文件失败".to_string());
            }
            return Ok(Some(CrossProcessEgoLock { path, token }));
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            // Inspect holder pid & age; reclaim stale locks from dead or timed-out processes.
            let raw = std::fs::read_to_string(&path).unwrap_or_default();
            let mut lines = raw.lines();
            let _tok = lines.next().unwrap_or("");
            let pid: u32 = lines.next().and_then(|s| s.trim().parse().ok()).unwrap_or(0);
            let ts: i64 = lines.next().and_then(|s| s.trim().parse().ok()).unwrap_or(0);
            let now_ts = chrono::Utc::now().timestamp();
            let age = now_ts.saturating_sub(ts).unsigned_abs();
            let stale = if raw.is_empty() {
                // Brand-new lock mid-write: never delete it on sight.
                false
            } else {
                !cross_lock_process_alive(pid) || age > stale_after_secs.max(300)
            };
            if stale {
                // Avoid deleting an empty file being written right now: check modified age > 3s when empty.
                if raw.is_empty() {
                    let mtime_old = std::fs::metadata(&path)
                        .and_then(|m| m.modified())
                        .ok()
                        .and_then(|t| t.elapsed().ok())
                        .map(|d| d.as_secs() > 3)
                        .unwrap_or(false);
                    if !mtime_old {
                        return Ok(None);
                    }
                }
                let _ = std::fs::remove_file(&path);
                return try_acquire_cross_ego_lock(dir, scope, label, stale_after_secs);
            }
            Ok(None)
        }
        Err(e) => Err(format!("跨进程锁文件异常: {e}")),
    }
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
    let start_epoch = slots.cancel_epoch();
    let (lease_opt, notices, cancelled) = slots.acquire_slot(scope, label, kind).await?;
    for n in notices {
        on_line(&n);
    }
    if cancelled || lease_opt.is_none() {
        return Ok((String::new(), false, true));
    }
    let _lease = lease_opt.unwrap();

    // Cross-process mutex for the same Ego account/platform scope. In-process SlotManager
    // alone cannot coordinate desktop Tauri and standalone CLI/MCP processes.
    let cross_dir = ego_cross_lock_dir();
    let stale_after = timeout_secs.saturating_mul(2).max(120);
    let is_interactive = kind == "INTERACTIVE";
    let wait_budget_secs = if is_interactive { 20u64 } else { 0u64 };
    let wait_start = std::time::Instant::now();
    let mut announced_wait = false;
    let cross_guard = loop {
        match try_acquire_cross_ego_lock(&cross_dir, scope, label, stale_after)? {
            Some(g) => break Some(g),
            None => {
                if !is_interactive || wait_start.elapsed() >= Duration::from_secs(wait_budget_secs) {
                    break None;
                }
                if !announced_wait {
                    on_line(&format!("等待另一进程的同一 Ego 任务释放槽位（最多 {wait_budget_secs}s）…"));
                    announced_wait = true;
                }
                tokio::time::sleep(Duration::from_millis(400)).await;
            }
        }
    };
    if cross_guard.is_none() {
        if !is_interactive {
            on_line(&format!("⏸ 后台任务本轮跳过（同一 Ego 槽位正被另一进程占用）：{label}"));
            return Ok((
                "RESULT_JSON:{\"status\":\"NOT_READY\",\"message\":\"另一进程占用同一 Ego 槽位，本轮后台同步安全跳过\",\"jobs\":[],\"platform\":\"\"}"
                    .to_string(),
                false,
                false,
            ));
        }
        return Err(format!(
            "同一账号的 Ego 浏览器操作正在另一进程执行（{}），为避免并发串会话请几秒后再试。",
            label.chars().take(30).collect::<String>()
        ));
    }
    let _cross_guard = cross_guard;

    let is_internal_reaper = script_body == FINISH_SPACE_JS
        || script_body == REAP_CLOSE_SPACE_JS
        || script_body == REAP_LIST_SPACES_JS;
    let mut run_args = args;
    if !is_internal_reaper {
        let (live_ids, live_names) = read_live_active_spaces(&ego_active_spaces_dir());
        if let Some(obj) = run_args.as_object_mut() {
            obj.insert(
                "__orActiveSpaceIds".to_string(),
                json!(live_ids.into_iter().collect::<Vec<_>>()),
            );
            obj.insert(
                "__orActiveSpaceNames".to_string(),
                json!(live_names.into_iter().collect::<Vec<_>>()),
            );
        }
    }

    let (raw_res, leaked_from_this_run) = run_ego_script_raw_tracked(
        slots,
        scope,
        custom_bin,
        script_body,
        run_args,
        timeout_secs,
        &mut on_line,
    )
    .await;

    // Release in-process and cross-process locks BEFORE space reaping so cleanup
    // never blocks another process's slot acquisition or deadlocks with slot mutexes.
    drop(_cross_guard);
    drop(_lease);
    if !is_internal_reaper {
        // 1) Unconditionally reclaim any temporary spaces opened by THIS run that were not
        //    finished or handed off (covers normal leak, script error, timeout kill, AND cancel/abort).
        if !leaked_from_this_run.is_empty() {
            reclaim_specific_spaces(slots, custom_bin, &leaked_from_this_run).await;
        }
        // 2) Best-effort sweep of older orphaned OfferRouter spaces when not globally cancelled.
        if slots.cancel_epoch() == start_epoch {
            let combined = raw_res.as_ref().map(|r| r.0.as_str()).unwrap_or("");
            reap_offerrouter_temp_spaces(slots, custom_bin, combined).await;
        }
    }
    raw_res
}

const OFFERROUTER_TEMP_SPACE_PREFIXES: &[&str] = &[
    "zhaopin-deliver-",
    "boss-deliver-",
    "job51-deliver-",
    "liepin-deliver-",
    "nowcoder-deliver-",
    "boss-sync-chats-",
    "zhaopin-sync-",
    "job51-sync-",
    "liepin-sync-",
    "nowcoder-sync-",
    "email163-sync-",
    "boss-scrape-jobs-",
    "zhaopin-scrape-jobs-",
    "job51-scrape-jobs-",
    "liepin-scrape-jobs-",
    "nowcoder-scrape-jobs-",
    "boss-read-chat-",
    "boss-reply-",
    "boss-phone-",
    "boss-sync-resume-",
    "boss-resume-img-",
    "boss-pdf-",
    "boss-commute-",
    "boss-intel-search-",
    "official-contact-",
    "probe-platforms-",
    "auto-greet-",
];

pub fn is_reclaimable_offerrouter_space_name(name: &str) -> bool {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return false;
    }
    // Never auto-reclaim user interactive workbench / manual open spaces.
    if trimmed.starts_with("boss-open-") || trimmed.starts_with("boss-chat-workbench") {
        return false;
    }
    OFFERROUTER_TEMP_SPACE_PREFIXES
        .iter()
        .any(|p| trimmed.starts_with(p))
}

fn temp_space_name_timestamp_ms(name: &str) -> Option<i64> {
    if !is_reclaimable_offerrouter_space_name(name) {
        return None;
    }
    let tail = name.rsplit('-').next()?;
    if tail.len() >= 10 && tail.chars().all(|c| c.is_ascii_digit()) {
        return tail.parse::<i64>().ok();
    }
    // auto-greet-<runId>-<idx> has no millisecond suffix; return Some(0) only if age-agnostic fallback needed.
    None
}

fn title_has_protected_keyword(titles: &str) -> bool {
    let low = titles.to_lowercase();
    ["zenithqa", "testflow", "学信", "chsi", "notion", "localhost", "127.0.0.1"]
        .iter()
        .any(|kw| low.contains(kw))
}

/// Select only OfferRouter-created temporary spaces that are safe to reclaim now.
/// Hard boundaries:
/// - Never touch user-owned or user-created spaces, or non-OfferRouter prefixes (incl. boss-open / workbench)
/// - Never touch spaces held by any live process in `active_ids`/`active_names`
/// - Never touch spaces with protected titles (ZenithQA / TestFlow / 学信 / Notion / localhost)
/// - Never touch current run's kept handoff spaces
/// - Agent-owned spaces require a 90s grace window in general sweeps (preventing concurrent start races)
/// - Delegated spaces require `include_delegated`, non-verification title, and a 10-min grace window
fn collect_reapable_temp_space_ids_with_context(
    list: &Value,
    keep_ids: &[i64],
    active_ids: &HashSet<i64>,
    active_names: &HashSet<String>,
    now_ms: i64,
    include_delegated: bool,
) -> Vec<(i64, String)> {
    let mut out = Vec::new();
    let Some(arr) = list.as_array() else { return out };
    for item in arr {
        if out.len() >= 6 {
            break;
        }
        let Some(id) = item.get("id").and_then(Value::as_i64) else { continue };
        if keep_ids.contains(&id) || active_ids.contains(&id) {
            continue;
        }
        if item.get("createdBy").and_then(Value::as_str) != Some("agent") {
            continue;
        }
        let own = item.get("ownership").and_then(Value::as_str).unwrap_or("");
        if own != "agent" && own != "agentDelegatedToUser" {
            continue;
        }
        if own == "agentDelegatedToUser" && !include_delegated {
            continue;
        }
        let name = item.get("name").and_then(Value::as_str).unwrap_or("");
        if active_names.contains(name) {
            continue;
        }
        let Some(ts) = temp_space_name_timestamp_ms(name) else { continue };
        let titles = item
            .get("recentTabTitles")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" "))
            .unwrap_or_default();
        if title_has_protected_keyword(&titles) {
            continue;
        }
        if own == "agent" {
            if now_ms.saturating_sub(ts) < 90 * 1000 {
                continue;
            }
        } else if own == "agentDelegatedToUser" {
            if ["验证", "安全", "登录", "扫码", "认证"].iter().any(|kw| titles.contains(kw)) {
                continue;
            }
            if now_ms.saturating_sub(ts) < 10 * 60 * 1000 {
                continue;
            }
        }
        out.push((id, own.to_string()));
    }
    out
}

#[cfg(test)]
fn collect_reapable_temp_space_ids(list: &Value, keep_ids: &[i64], now_ms: i64) -> Vec<i64> {
    collect_reapable_temp_space_ids_with_context(
        list,
        keep_ids,
        &HashSet::new(),
        &HashSet::new(),
        now_ms,
        true,
    )
    .into_iter()
    .map(|(id, _)| id)
    .collect()
}

fn extract_result_task_space_ids(combined: &str) -> Vec<i64> {
    let mut ids = Vec::new();
    for line in combined.lines() {
        if let Some(rest) = line.trim_start().strip_prefix("RESULT_JSON:") {
            if let Ok(v) = serde_json::from_str::<Value>(rest.trim()) {
                if let Some(n) = v.get("taskSpaceId").and_then(Value::as_i64) {
                    ids.push(n);
                } else if let Some(s) = v.get("taskSpaceId").and_then(Value::as_str).and_then(|s| s.parse::<i64>().ok()) {
                    ids.push(s);
                }
            }
        }
    }
    ids
}

async fn reclaim_specific_spaces(slots: &SlotManager, custom_bin: &str, targets: &[TrackedSpaceRef]) {
    let (live_ids, live_names) = read_live_active_spaces(&ego_active_spaces_dir());
    for target in targets {
        if target.id.is_some_and(|i| live_ids.contains(&i))
            || (!target.name.is_empty() && live_names.contains(&target.name))
        {
            continue;
        }
        for attempt in 0..2 {
            let res = run_ego_script_raw(
                slots,
                "__space_reaper_close",
                custom_bin,
                REAP_CLOSE_SPACE_JS,
                json!({
                    "__orInternalReaper": true,
                    "taskSpaceId": target.id.unwrap_or(0),
                    "taskSpaceName": target.name,
                    "explicitTarget": true,
                    "ownership": "agent",
                }),
                10,
                &mut |_| {},
            )
            .await;
            let done = res
                .ok()
                .and_then(|(out, to, ab)| if !to && !ab { parse_marked_json(&out).ok() } else { None })
                .map(|v| v["closed"] == true || v["skipped"] == true)
                .unwrap_or(false);
            if done || attempt == 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    }
}

pub async fn reap_idle_offerrouter_spaces(
    slots: &SlotManager,
    custom_bin: &str,
    include_delegated: bool,
    dry_run: bool,
) -> Value {
    let cross_dir = ego_cross_lock_dir();
    let Ok(Some(_reaper_lock)) = try_acquire_cross_ego_lock(&cross_dir, "__space_reaper_sweep", "reaper", 120) else {
        return json!({ "ok": true, "skipped": true, "reason": "REAPER_BUSY", "closedCount": 0, "closed": [] });
    };
    let listed = run_ego_script_raw(
        slots,
        "__space_reaper_list",
        custom_bin,
        REAP_LIST_SPACES_JS,
        json!({ "__orInternalReaper": true }),
        10,
        &mut |_| {},
    )
    .await;
    let Ok((raw, false, false)) = listed else {
        return json!({ "ok": false, "reason": "LIST_FAILED", "closedCount": 0, "closed": [] });
    };
    let Ok(list) = parse_marked_json(&raw) else {
        return json!({ "ok": false, "reason": "PARSE_FAILED", "closedCount": 0, "closed": [] });
    };
    let before_count = list.as_array().map(|a| a.len()).unwrap_or(0);
    let (active_ids, active_names) = read_live_active_spaces(&ego_active_spaces_dir());
    let targets = collect_reapable_temp_space_ids_with_context(
        &list,
        &[],
        &active_ids,
        &active_names,
        chrono::Utc::now().timestamp_millis(),
        include_delegated,
    );
    let mut closed = Vec::new();
    let mut skipped = Vec::new();
    if dry_run {
        for (sid, own) in targets {
            closed.push(json!({ "id": sid, "ownership": own, "dryRun": true }));
        }
        return json!({
            "ok": true,
            "dryRun": true,
            "beforeCount": before_count,
            "afterCount": before_count,
            "closedCount": closed.len(),
            "closed": closed,
        });
    }
    for (sid, own) in targets {
        let res = run_ego_script_raw(
            slots,
            "__space_reaper_close",
            custom_bin,
            REAP_CLOSE_SPACE_JS,
            json!({
                "__orInternalReaper": true,
                "taskSpaceId": sid,
                "ownership": own,
                "explicitTarget": false,
            }),
            10,
            &mut |_| {},
        )
        .await;
        if let Ok((out, false, false)) = res {
            if let Ok(parsed) = parse_marked_json(&out) {
                if parsed["closed"] == true {
                    closed.push(json!({ "id": sid, "ownership": own }));
                } else {
                    skipped.push(json!({ "id": sid, "reason": parsed["reason"] }));
                }
                continue;
            }
        }
        skipped.push(json!({ "id": sid, "reason": "CLOSE_ERROR" }));
    }
    let after_count = if closed.is_empty() {
        before_count
    } else {
        tokio::time::sleep(Duration::from_millis(180)).await;
        match run_ego_script_raw(
            slots,
            "__space_reaper_list",
            custom_bin,
            REAP_LIST_SPACES_JS,
            json!({ "__orInternalReaper": true }),
            10,
            &mut |_| {},
        )
        .await
        {
            Ok((raw2, false, false)) => parse_marked_json(&raw2)
                .ok()
                .and_then(|v| v.as_array().map(|a| a.len()))
                .unwrap_or(before_count.saturating_sub(closed.len())),
            _ => before_count.saturating_sub(closed.len()),
        }
    };
    json!({
        "ok": true,
        "beforeCount": before_count,
        "afterCount": after_count,
        "closedCount": closed.len(),
        "closed": closed,
        "skipped": skipped,
    })
}

async fn reap_offerrouter_temp_spaces(slots: &SlotManager, custom_bin: &str, combined: &str) {
    // Non-blocking cross-process reaper lock so concurrent desktop/CLI runs never sweep over each other.
    let cross_dir = ego_cross_lock_dir();
    let Ok(Some(_reaper_lock)) = try_acquire_cross_ego_lock(&cross_dir, "__space_reaper_sweep", "reaper", 120) else {
        return;
    };
    let listed = run_ego_script_raw(
        slots,
        "__space_reaper_list",
        custom_bin,
        REAP_LIST_SPACES_JS,
        json!({ "__orInternalReaper": true }),
        10,
        &mut |_| {},
    )
    .await;
    let Ok((raw, false, false)) = listed else { return };
    let Ok(list) = parse_marked_json(&raw) else { return };
    let keep_ids = extract_result_task_space_ids(combined);
    let (active_ids, active_names) = read_live_active_spaces(&ego_active_spaces_dir());
    let targets = collect_reapable_temp_space_ids_with_context(
        &list,
        &keep_ids,
        &active_ids,
        &active_names,
        chrono::Utc::now().timestamp_millis(),
        true,
    );
    for (sid, own) in targets {
        let _ = run_ego_script_raw(
            slots,
            "__space_reaper_close",
            custom_bin,
            REAP_CLOSE_SPACE_JS,
            json!({
                "__orInternalReaper": true,
                "taskSpaceId": sid,
                "ownership": own,
                "explicitTarget": false,
            }),
            10,
            &mut |_| {},
        )
        .await;
    }
}

#[cfg(test)]
mod cross_process_ego_lock_tests {
    use super::*;

    #[test]
    fn cross_lock_excludes_live_holder_and_reclaims_dead_and_releases_on_drop() {
        let dir = std::env::temp_dir().join(format!("or-cross-ego-test-{}", rand::random::<u64>()));
        std::fs::create_dir_all(&dir).unwrap();
        let g1 = try_acquire_cross_ego_lock(&dir, "zhaopin:Profile Test", "test1", 600).unwrap();
        assert!(g1.is_some());
        let g2 = try_acquire_cross_ego_lock(&dir, "zhaopin:Profile Test", "test2", 600).unwrap();
        assert!(g2.is_none(), "live holder must block second process acquisition");
        let other_scope = try_acquire_cross_ego_lock(&dir, "boss:Profile Test", "other scope", 600).unwrap();
        assert!(other_scope.is_some(), "different scope must not block");
        drop(other_scope);
        drop(g1);
        let g3 = try_acquire_cross_ego_lock(&dir, "zhaopin:Profile Test", "test3", 600).unwrap();
        assert!(g3.is_some(), "released lock must be acquirable");

        drop(g3);
        // Stale lock from a dead PID must be reclaimed immediately.
        let hex: String = format!("{:x}", Sha1::digest("dead:scope".as_bytes()));
        let stale_path = dir.join(format!("scope-{}.lock", &hex[..16]));
        std::fs::write(&stale_path, format!("oldtok\n99999999\n{}\nold", chrono::Utc::now().timestamp())).unwrap();
        let g4 = try_acquire_cross_ego_lock(&dir, "dead:scope", "reclaim", 600).unwrap();
        assert!(g4.is_some(), "dead holder lock must be reclaimed");
        drop(g4);
        assert!(!stale_path.exists(), "drop after reclaim must remove stale file");
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn temp_space_reaper_preserves_user_verification_and_fresh_handoffs() {
        let now_ms: i64 = 1_800_000_000_000;
        let list = json!([
            { "id": 1, "name": "zhaopin-deliver-1700000000000", "createdBy": "agent", "ownership": "user", "recentTabTitles": ["职位页"] },
            { "id": 2, "name": "zhaopin-deliver-1700000000000", "createdBy": "user", "ownership": "agent", "recentTabTitles": ["职位页"] },
            { "id": 3, "name": "zhaopin-deliver-1700000000000", "createdBy": "agent", "ownership": "agent", "recentTabTitles": ["职位页"] },
            { "id": 4, "name": "boss-deliver-1700000000000", "createdBy": "agent", "ownership": "agentDelegatedToUser", "recentTabTitles": ["职位页"] },
            { "id": 5, "name": "zhaopin-deliver-1700000000000", "createdBy": "agent", "ownership": "agentDelegatedToUser", "recentTabTitles": ["智联安全验证"] },
            { "id": 6, "name": "zhaopin-deliver-1700000000000", "createdBy": "agent", "ownership": "agentDelegatedToUser", "recentTabTitles": ["扫码登录"] },
            { "id": 7, "name": format!("zhaopin-deliver-{}", now_ms - 60_000), "createdBy": "agent", "ownership": "agentDelegatedToUser", "recentTabTitles": ["职位详情"] },
            { "id": 8, "name": "boss-chat-workbench", "createdBy": "agent", "ownership": "agent", "recentTabTitles": ["BOSS直聘"] },
            { "id": 9, "name": "boss-open-1700000000000", "createdBy": "agent", "ownership": "agent", "recentTabTitles": ["BOSS直聘"] }
        ]);
        // id 4 is also in keep_ids for this run's active handoff, so it must be preserved too.
        let ids = collect_reapable_temp_space_ids(&list, &[4], now_ms);
        assert_eq!(ids, vec![3], "only leaked agent-owned temp space without keep must be selected, got {ids:?}");
        // Without keep_ids and after grace expiry, non-verification handoff id 4 becomes eligible.
        let ids2 = collect_reapable_temp_space_ids(&list, &[], now_ms);
        assert!(ids2.contains(&3) && ids2.contains(&4) && !ids2.contains(&5) && !ids2.contains(&1) && !ids2.contains(&7));
    }

    #[test]
    fn extract_keep_task_space_ids_from_result_lines() {
        let s = "noise\nRESULT_JSON:{\"status\":\"SENT\",\"taskSpaceId\":null}\nRESULT_JSON:{\"status\":\"VERIFICATION_REQUIRED\",\"taskSpaceId\":658}\nRESULT_JSON:{\"taskSpaceId\":\"612\"}";
        assert_eq!(extract_result_task_space_ids(s), vec![658, 612]);
    }

    #[test]
    fn reaper_respects_active_leases_agent_grace_and_protected_titles() {
        let now_ms: i64 = 1_800_000_000_000;
        let old_ts = now_ms - 15 * 60 * 1000;
        let fresh_ts = now_ms - 15 * 1000;
        let list = json!([
            { "id": 101, "name": format!("zhaopin-deliver-{old_ts}"), "createdBy": "agent", "ownership": "agent", "recentTabTitles": ["智联招聘"] },
            { "id": 102, "name": format!("zhaopin-deliver-{old_ts}"), "createdBy": "agent", "ownership": "agent", "recentTabTitles": ["智联招聘"] },
            { "id": 103, "name": format!("zhaopin-deliver-{fresh_ts}"), "createdBy": "agent", "ownership": "agent", "recentTabTitles": ["智联招聘"] },
            { "id": 104, "name": format!("zhaopin-deliver-{old_ts}"), "createdBy": "agent", "ownership": "agentDelegatedToUser", "recentTabTitles": ["ZenithQA - 现代测试质量保证中枢平台"] },
            { "id": 105, "name": format!("boss-sync-chats-{old_ts}"), "createdBy": "agent", "ownership": "agent", "recentTabTitles": ["BOSS直聘"] }
        ]);
        let mut active_ids = HashSet::new();
        active_ids.insert(102);
        let picked = collect_reapable_temp_space_ids_with_context(
            &list,
            &[],
            &active_ids,
            &HashSet::new(),
            now_ms,
            true,
        );
        let ids: Vec<i64> = picked.into_iter().map(|(id, _)| id).collect();
        assert_eq!(
            ids,
            vec![101, 105],
            "must skip active lease 102, fresh agent 103 (<90s), and ZenithQA title 104; got {ids:?}"
        );
    }

    #[test]
    fn active_space_lease_registry_tracks_live_and_cleans_dead_pids() {
        let dir = std::env::temp_dir().join(format!("or-active-space-test-{}", rand::random::<u64>()));
        std::fs::create_dir_all(&dir).unwrap();
        // Write a dead PID lease
        let dead_path = dir.join("pid-99999999-dead.json");
        std::fs::write(
            &dead_path,
            json!({"pid": 99999999u32, "ids": [555], "names": ["zhaopin-deliver-1"], "updatedAt": chrono::Utc::now().timestamp_millis()}).to_string(),
        )
        .unwrap();
        // Live lease for current PID
        let lease = ActiveSpaceLeaseFile::new(&dir);
        let mut ids = HashSet::new();
        ids.insert(777);
        let mut names = HashSet::new();
        names.insert("zhaopin-deliver-live".to_string());
        lease.sync(&ids, &names);

        let (live_ids, live_names) = read_live_active_spaces(&dir);
        assert!(live_ids.contains(&777));
        assert!(live_names.contains("zhaopin-deliver-live"));
        assert!(!live_ids.contains(&555), "dead pid lease must be ignored and purged");
        assert!(!dead_path.exists(), "dead pid lease file must be deleted");

        drop(lease);
        let (after_ids, _) = read_live_active_spaces(&dir);
        assert!(after_ids.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn run_space_tracker_identifies_unclosed_and_excludes_finished_or_handed_off() {
        let dir = std::env::temp_dir().join(format!("or-tracker-test-{}", rand::random::<u64>()));
        let lease = ActiveSpaceLeaseFile::new(&dir);
        let mut t = RunSpaceTracker::default();
        assert!(t.record_line(
            "OR_EGO_SPACE_EVENT:{\"event\":\"open\",\"id\":10,\"name\":\"zhaopin-deliver-1798450000000\"}",
            &lease
        ));
        assert!(t.record_line(
            "OR_EGO_SPACE_EVENT:{\"event\":\"open\",\"id\":11,\"name\":\"zhaopin-deliver-1798450000001\"}",
            &lease
        ));
        assert!(t.record_line(
            "OR_EGO_SPACE_EVENT:{\"event\":\"open\",\"id\":12,\"name\":\"zhaopin-deliver-1798450000002\"}",
            &lease
        ));
        assert!(t.record_line(
            "OR_EGO_SPACE_EVENT:{\"event\":\"finish\",\"id\":10,\"name\":\"zhaopin-deliver-1798450000000\"}",
            &lease
        ));
        assert!(t.record_line(
            "OR_EGO_SPACE_EVENT:{\"event\":\"handoff\",\"id\":11,\"name\":\"zhaopin-deliver-1798450000001\"}",
            &lease
        ));
        assert!(!t.record_line("RESULT_JSON:{\"ok\":true}", &lease));
        let leaked = t.unclosed_temp_spaces();
        assert_eq!(leaked.len(), 1);
        assert_eq!(leaked[0].id, Some(12));
        drop(lease);
        let _ = std::fs::remove_dir_all(&dir);
    }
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
    let (res, _) = run_ego_script_raw_tracked(
        slots,
        scope,
        custom_bin,
        script_body,
        args,
        timeout_secs,
        on_line,
    )
    .await;
    res
}

async fn run_ego_script_raw_tracked<F>(
    slots: &SlotManager,
    scope: &str,
    custom_bin: &str,
    script_body: &str,
    args: Value,
    timeout_secs: u64,
    on_line: &mut F,
) -> (Result<(String, bool, bool), String>, Vec<TrackedSpaceRef>)
where
    F: FnMut(&str),
{
    let resolved = resolve_ego_browser_binary(custom_bin);
    if !resolved.exists {
        return (Err(get_ego_install_hint().to_string()), Vec::new());
    }

    let active_dir = ego_active_spaces_dir();
    let _ = std::fs::create_dir_all(&active_dir);
    let trace_path = active_dir.join(format!(
        "run-{}-{:016x}.ndjson",
        std::process::id(),
        rand::random::<u64>()
    ));
    let mut run_args = args;
    if run_args["__orInternalReaper"] != true {
        if let Some(obj) = run_args.as_object_mut() {
            obj.insert(
                "__orSpaceTraceFile".to_string(),
                json!(trace_path.to_string_lossy().to_string()),
            );
            obj.insert("__orHostPid".to_string(), json!(std::process::id()));
        }
    }

    let greeting = script_body == crate::auto_greet::AUTO_GREET_JS || run_args["autoApply"]==true;
    // ego-browser 2.3.1 routes nodejs output (even stdout.write) to stderr.
    // Bind the result to this invocation so diagnostics cannot act as receipts.
    let greeting_tag = greeting.then(|| format!("OR_RESULT_{:032x}:", rand::random::<u128>()));
    let wrapped = match &greeting_tag {
        Some(tag) => wrap_ego_script(&script_body.replace("RESULT_JSON:", tag), &run_args),
        None => wrap_ego_script(script_body, &run_args),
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

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return (Err(format!("启动 ego-browser 失败: {e}")), Vec::new()),
    };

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

    let lease_file = ActiveSpaceLeaseFile::new(&ego_active_spaces_dir());
    let mut tracker = RunSpaceTracker::default();
    let deadline = Instant::now() + Duration::from_secs(timeout_secs);
    let mut combined_lines: Vec<String> = Vec::new();
    let mut timed_out = false;

    loop {
        tokio::select! {
            maybe = rx.recv() => {
                match maybe {
                    Some((line, _is_err)) => {
                        if tracker.record_line(&line, &lease_file) {
                            continue;
                        }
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
    if let Ok(trace_raw) = std::fs::read_to_string(&trace_path) {
        for tl in trace_raw.lines() {
            let trimmed = tl.trim();
            if !trimmed.is_empty() {
                tracker.record_line(&format!("OR_EGO_SPACE_EVENT:{trimmed}"), &lease_file);
            }
        }
    }
    let _ = std::fs::remove_file(&trace_path);
    let leaked = tracker.unclosed_temp_spaces();
    drop(lease_file);

    if aborted {
        return (Ok((combined, timed_out, true)), leaked);
    }
    if timed_out {
        return (Ok((combined, true, false)), leaked);
    }
    let exit_ok = status.map(|s| s.success()).unwrap_or(false);
    if greeting && !exit_ok {
        return (Err("首招呼脚本异常退出，结果未确认".into()), leaked);
    }
    if !exit_ok && !combined.contains("RESULT_JSON:") {
        let code = status.and_then(|s| s.code()).unwrap_or(-1);
        return (Err(format!("ego-browser exited with code {code}\n{combined}")), leaked);
    }

    (Ok((combined, false, false)), leaked)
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
