//! System UI-locale detection & `ui_locale` preference resolution.
//!
//! Resolution order: explicit `ui_locale` setting ("zh-CN" / "en") wins;
//! otherwise ("auto") detect the system locale from POSIX env vars
//! (`LC_ALL` > `LC_MESSAGES` > `LANG`) with an OS-level fallback on
//! Windows/macOS. Chinese locales resolve to "zh-CN"; `C`/`POSIX` and any
//! non-Chinese locale resolve to "en". When detection is undetermined the
//! backend defaults to "zh-CN" (Chinese-first, zero regression) and the
//! frontend re-resolves with `navigator.language` as the tie-breaker.

pub const LOCALE_ZH: &str = "zh-CN";
pub const LOCALE_EN: &str = "en";

/// Parse a single locale tag (`zh_CN.UTF-8`, `zh-Hant-TW`, `C`, `POSIX`, ...).
/// Returns Some("zh-CN") / Some("en") when determined, None when empty.
pub fn parse_locale_tag(tag: &str) -> Option<&'static str> {
    let t = tag.trim();
    if t.is_empty() {
        return None;
    }
    // Strip codeset / modifier: "zh_CN.UTF-8", "en_US@euro"
    let base = t.split(['.', '@']).next().unwrap_or(t).trim();
    if base.is_empty() {
        return None;
    }
    let lower = base.to_ascii_lowercase();
    if lower.starts_with("zh") {
        Some(LOCALE_ZH)
    } else {
        // "C" / "POSIX" / "en_*" / any non-Chinese locale -> English
        Some(LOCALE_EN)
    }
}

/// Walk POSIX env vars in standard order; `lookup` is injectable for tests.
pub fn detect_locale_from_env(lookup: impl Fn(&str) -> Option<String>) -> Option<&'static str> {
    for key in ["LC_ALL", "LC_MESSAGES", "LANG"] {
        if let Some(v) = lookup(key) {
            if let Some(loc) = parse_locale_tag(&v) {
                return Some(loc);
            }
        }
    }
    None
}

/// Normalize the persisted `ui_locale` preference: only "zh-CN"/"en" are
/// explicit choices; anything else (including garbage) is "auto".
pub fn normalize_ui_locale_pref(raw: &str) -> Option<&'static str> {
    match raw.trim() {
        "zh-CN" => Some(LOCALE_ZH),
        "en" => Some(LOCALE_EN),
        _ => None,
    }
}

/// Final backend resolution. `detected` comes from `detect_system_locale()`.
pub fn resolve_ui_locale(pref: &str, detected: Option<&'static str>) -> &'static str {
    if let Some(explicit) = normalize_ui_locale_pref(pref) {
        return explicit;
    }
    detected.unwrap_or(LOCALE_ZH)
}

#[cfg(target_os = "windows")]
fn os_system_locale() -> Option<String> {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetUserDefaultLocaleName(lp_locale_name: *mut u16, cch_locale_name: i32) -> i32;
    }
    let mut buf = [0u16; 85]; // LOCALE_NAME_MAX_LENGTH
    let n = unsafe { GetUserDefaultLocaleName(buf.as_mut_ptr(), buf.len() as i32) };
    if n <= 1 {
        return None;
    }
    let len = (n as usize).min(buf.len() - 1);
    Some(String::from_utf16_lossy(&buf[..len]))
}

#[cfg(target_os = "macos")]
fn os_system_locale() -> Option<String> {
    // GUI apps on macOS rarely inherit LANG; AppleLocale is the user default.
    std::process::Command::new("defaults")
        .args(["read", "-g", "AppleLocale"])
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty())
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn os_system_locale() -> Option<String> {
    None // POSIX env vars are authoritative on Linux
}

/// Full detection: POSIX env order first, then the OS user locale. Cached.
pub fn detect_system_locale() -> Option<&'static str> {
    static CACHE: std::sync::OnceLock<Option<&'static str>> = std::sync::OnceLock::new();
    *CACHE.get_or_init(|| {
        detect_locale_from_env(|k| std::env::var(k).ok())
            .or_else(|| os_system_locale().as_deref().and_then(parse_locale_tag))
    })
}
