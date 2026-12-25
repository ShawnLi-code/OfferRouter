//! Settings-backed mail configuration and local DPAPI credential storage.
//!
//! Security invariants:
//! - The authorization code is NEVER stored in SQLite/settings/logs/frontend.
//! - It is encrypted with Windows DPAPI CurrentUser using the exact same entropy
//!   (`OfferRouterMail.dpapi.v1`) and file location contract as the previously
//!   shipped `data/private-mail/OfferRouter-Mail.ps1` helper:
//!   `%LOCALAPPDATA%\OfferRouterMail\smtp_pass.dpapi` (raw DPAPI bytes).
//! - SMTP host/port are fixed server-side (`smtp.163.com:465`, SMTP_SSL with
//!   certificate verification); no arbitrary host setting is accepted.
//! - Secret decryption happens only on demand by the backend send path.

use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use crate::db::Database;

pub const SMTP_HOST: &str = "smtp.163.com";
pub const SMTP_PORT: u16 = 465;
pub const SECRET_ENTROPY: &[u8] = b"OfferRouterMail.dpapi.v1";
pub const DEFAULT_ORDINARY_INTERVAL_MIN: i64 = 30;
pub const DEFAULT_DAILY_TIME: &str = "21:30";
pub const MIN_ORDINARY_INTERVAL_MIN: i64 = 1;
pub const MAX_ORDINARY_INTERVAL_MIN: i64 = 1440;

pub const SETTING_ENABLED: &str = "email_notify_enabled";
pub const SETTING_USER: &str = "email_smtp_user";
pub const SETTING_TO: &str = "email_smtp_to";
pub const SETTING_INTERVAL: &str = "email_ordinary_interval_min";
pub const SETTING_DAILY_TIME: &str = "email_daily_time";

pub const EMAIL_PUBLIC_KEYS: [&str; 5] = [
    SETTING_ENABLED,
    SETTING_USER,
    SETTING_TO,
    SETTING_INTERVAL,
    SETTING_DAILY_TIME,
];

const CREDENTIAL_SUBDIR: &str = "OfferRouterMail";
const CREDENTIAL_FILE: &str = "smtp_pass.dpapi";

#[derive(Debug, Clone)]
pub struct PublicMailConfig {
    pub enabled: bool,
    pub active: bool,
    pub configured: bool,
    pub credential_saved: bool,
    pub secret_available: bool,
    pub user: String,
    pub from: String,
    pub to: String,
    pub host: &'static str,
    pub port: u16,
    pub ssl: bool,
    pub ordinary_interval_min: i64,
    pub daily_time: String,
}

#[derive(Debug, Clone)]
pub struct RuntimeMailConfig {
    pub user: String,
    pub from: String,
    pub to: String,
    pub host: &'static str,
    pub port: u16,
    pub secret: String,
    pub ordinary_interval_min: i64,
    pub daily_time: String,
}

fn setting_value<'a>(settings: &'a HashMap<String, String>, key: &str) -> &'a str {
    settings.get(key).map(|s| s.trim()).unwrap_or("")
}

fn env_nonempty(name: &str) -> String {
    std::env::var(name)
        .map(|v| v.trim().to_string())
        .unwrap_or_default()
}

pub fn normalize_interval(raw: Option<&str>) -> i64 {
    raw.and_then(|s| s.trim().parse::<i64>().ok())
        .unwrap_or(DEFAULT_ORDINARY_INTERVAL_MIN)
        .clamp(MIN_ORDINARY_INTERVAL_MIN, MAX_ORDINARY_INTERVAL_MIN)
}

pub fn interval_from_settings(settings: &HashMap<String, String>) -> i64 {
    normalize_interval(settings.get(SETTING_INTERVAL).map(|s| s.as_str()))
}

pub fn parse_hhmm_minutes(raw: &str) -> Option<i64> {
    let (h, m) = raw.trim().split_once(':')?;
    let h: i64 = h.trim().parse().ok()?;
    let m: i64 = m.trim().parse().ok()?;
    if (0..=23).contains(&h) && (0..=59).contains(&m) {
        Some(h * 60 + m)
    } else {
        None
    }
}

pub fn normalize_daily_time(raw: Option<&str>) -> String {
    let candidate = raw.map(|s| s.trim()).unwrap_or("");
    if let Some(mins) = parse_hhmm_minutes(candidate) {
        format!("{:02}:{:02}", mins / 60, mins % 60)
    } else {
        DEFAULT_DAILY_TIME.to_string()
    }
}

pub fn daily_time_from_settings(settings: &HashMap<String, String>) -> String {
    normalize_daily_time(settings.get(SETTING_DAILY_TIME).map(|s| s.as_str()))
}

pub fn valid_email(raw: &str) -> bool {
    let addr = raw.trim();
    if addr.is_empty() || addr.len() > 254 {
        return false;
    }
    if addr.chars().any(|c| {
        c.is_whitespace() || c.is_control() || matches!(c, '\r' | '\n' | '\0' | ',' | ';')
    }) {
        return false;
    }
    let mut parts = addr.split('@');
    let Some(local) = parts.next() else { return false };
    let Some(domain) = parts.next() else { return false };
    if parts.next().is_some() {
        return false;
    }
    if local.is_empty() || domain.is_empty() || local.len() > 64 {
        return false;
    }
    if domain.starts_with('.') || domain.ends_with('.') || domain.contains("..") {
        return false;
    }
    domain.contains('.')
        && domain
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-'))
        && local.chars().all(|c| {
            c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '%' | '+' | '-' | '\'')
        })
}

pub fn recipients_valid(raw: &str) -> bool {
    let parts: Vec<&str> = raw
        .split(|c| c == ',' || c == ';')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    !parts.is_empty() && parts.len() <= 20 && parts.iter().all(|p| valid_email(p))
}

pub fn local_app_data_dir() -> Option<PathBuf> {
    let raw = std::env::var("LOCALAPPDATA").ok()?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(PathBuf::from(trimmed))
}

pub fn credential_path_in(local_app_data: &Path) -> PathBuf {
    local_app_data
        .join(CREDENTIAL_SUBDIR)
        .join(CREDENTIAL_FILE)
}

pub fn default_credential_path() -> Result<PathBuf, String> {
    let base = local_app_data_dir().ok_or_else(|| "LOCALAPPDATA_UNAVAILABLE".to_string())?;
    Ok(credential_path_in(&base))
}

#[cfg(windows)]
fn dpapi_with_entropy(data: &[u8], protect: bool) -> Option<Vec<u8>> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::Cryptography::{
            CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        },
    };
    if data.is_empty() {
        return None;
    }
    let input = CRYPT_INTEGER_BLOB {
        cbData: data.len().try_into().ok()?,
        pbData: data.as_ptr().cast_mut(),
    };
    let entropy = CRYPT_INTEGER_BLOB {
        cbData: SECRET_ENTROPY.len().try_into().ok()?,
        pbData: SECRET_ENTROPY.as_ptr().cast_mut(),
    };
    let mut out = CRYPT_INTEGER_BLOB::default();
    unsafe {
        let ok = if protect {
            CryptProtectData(
                &input,
                null(),
                &entropy,
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        } else {
            CryptUnprotectData(
                &input,
                null_mut(),
                &entropy,
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        };
        if ok == 0 || out.pbData.is_null() {
            return None;
        }
        let bytes = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
        if !protect {
            for i in 0..out.cbData as usize {
                out.pbData.add(i).write_volatile(0);
            }
        }
        LocalFree(out.pbData.cast());
        Some(bytes)
    }
}

#[cfg(not(windows))]
fn dpapi_with_entropy(_data: &[u8], _protect: bool) -> Option<Vec<u8>> {
    None
}

fn validate_secret(secret: &str) -> Result<String, String> {
    let trimmed = secret.trim();
    if trimmed.is_empty() {
        return Err("授权码不能为空".to_string());
    }
    if trimmed.chars().count() > 512 {
        return Err("授权码长度无效".to_string());
    }
    if trimmed
        .chars()
        .any(|c| c.is_control() || matches!(c, '\r' | '\n' | '\0'))
    {
        return Err("授权码包含无效字符".to_string());
    }
    Ok(trimmed.to_string())
}

pub fn save_secret_to_path(path: &Path, secret: &str) -> Result<(), String> {
    let cleaned = validate_secret(secret)?;
    let protected = dpapi_with_entropy(cleaned.as_bytes(), true)
        .ok_or_else(|| "本机加密保存失败".to_string())?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|_| "本机加密目录创建失败".to_string())?;
    }
    let tmp = path.with_file_name(format!(
        "smtp_pass.{}.{}.tmp",
        std::process::id(),
        rand::random::<u64>()
    ));
    let write_result = (|| -> Result<(), String> {
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|_| "本机加密文件写入失败".to_string())?;
        f.write_all(&protected)
            .map_err(|_| "本机加密文件写入失败".to_string())?;
        f.sync_all()
            .map_err(|_| "本机加密文件写入失败".to_string())?;
        drop(f);
        fs::rename(&tmp, path).map_err(|_| "本机加密文件替换失败".to_string())?;
        Ok(())
    })();
    if write_result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    write_result
}

pub fn load_secret_from_path(path: &Path) -> Result<String, String> {
    if !path.is_file() {
        return Err("SECRET_NOT_SAVED".to_string());
    }
    let metadata = fs::metadata(path).map_err(|_| "SECRET_READ_FAILED".to_string())?;
    if metadata.len() == 0 || metadata.len() > 64 * 1024 {
        return Err("SECRET_INVALID".to_string());
    }
    let encrypted = fs::read(path).map_err(|_| "SECRET_READ_FAILED".to_string())?;
    let plain_bytes =
        dpapi_with_entropy(&encrypted, false).ok_or_else(|| "SECRET_DECRYPT_FAILED".to_string())?;
    let plain = String::from_utf8(plain_bytes).map_err(|_| "SECRET_INVALID".to_string())?;
    if plain.trim().is_empty() {
        return Err("SECRET_INVALID".to_string());
    }
    Ok(plain)
}

pub fn save_default_secret(secret: &str) -> Result<(), String> {
    let path = default_credential_path()?;
    save_secret_to_path(&path, secret)
}

pub fn load_default_secret() -> Result<String, String> {
    let path = default_credential_path()?;
    load_secret_from_path(&path)
}

fn legacy_env_secret_available() -> bool {
    std::env::var(super::ENV_PASS)
        .map(|v| !v.is_empty())
        .unwrap_or(false)
}

fn public_config_from(settings: &HashMap<String, String>) -> PublicMailConfig {
    let env_user = env_nonempty(super::ENV_USER);
    let env_from = env_nonempty(super::ENV_FROM);
    let env_to = env_nonempty(super::ENV_TO);

    let setting_user = setting_value(settings, SETTING_USER);
    let user = if !setting_user.is_empty() {
        setting_user.to_string()
    } else if !env_user.is_empty() {
        env_user
    } else {
        env_from
    };

    let setting_to = setting_value(settings, SETTING_TO);
    let to = if !setting_to.is_empty() {
        setting_to.to_string()
    } else {
        env_to
    };

    let from = user.clone();
    let credential_saved = default_credential_path()
        .map(|p| p.is_file())
        .unwrap_or(false);
    let env_secret = legacy_env_secret_available();
    let secret_available = credential_saved || env_secret;
    let addresses_ok = valid_email(&user) && valid_email(&from) && recipients_valid(&to);
    let configured = addresses_ok && secret_available;
    let enabled = match settings.get(SETTING_ENABLED).map(|s| s.trim()) {
        Some("true") => true,
        Some("false") => false,
        _ => configured,
    };
    PublicMailConfig {
        enabled,
        active: enabled && configured,
        configured,
        credential_saved,
        secret_available,
        user,
        from,
        to,
        host: SMTP_HOST,
        port: SMTP_PORT,
        ssl: true,
        ordinary_interval_min: interval_from_settings(settings),
        daily_time: daily_time_from_settings(settings),
    }
}

pub fn public_config(db: &Database) -> PublicMailConfig {
    public_config_from(&db.get_settings())
}

pub fn is_active(db: &Database) -> bool {
    public_config(db).active
}

pub fn resolve_runtime_config(db: &Database) -> Result<RuntimeMailConfig, String> {
    let settings = db.get_settings();
    let public = public_config_from(&settings);
    if !valid_email(&public.user) {
        return Err("发件邮箱格式无效".to_string());
    }
    if !valid_email(&public.from) {
        return Err("发件邮箱格式无效".to_string());
    }
    if !recipients_valid(&public.to) {
        return Err("收件邮箱格式无效".to_string());
    }
    let secret = match load_default_secret() {
        Ok(secret) => secret,
        Err(code) if code == "SECRET_NOT_SAVED" => {
            let env_secret = env_nonempty(super::ENV_PASS);
            if env_secret.is_empty() {
                return Err("授权码未保存".to_string());
            }
            env_secret
        }
        Err(code) => return Err(code),
    };
    Ok(RuntimeMailConfig {
        user: public.user,
        from: public.from,
        to: public.to,
        host: SMTP_HOST,
        port: SMTP_PORT,
        secret,
        ordinary_interval_min: public.ordinary_interval_min,
        daily_time: public.daily_time,
    })
}

/// Validate/normalize email-related keys in a `/api/settings` patch. Returns a
/// safe error message without echoing any secret-like value.
pub fn normalize_settings_patch(
    patch: &mut serde_json::Map<String, serde_json::Value>,
) -> Result<(), String> {
    for key in patch.keys() {
        let lower = key.to_ascii_lowercase();
        if key == "email_smtp_host" || key == "email_smtp_port" || lower == "smtp_host" || lower == "smtp_port" {
            return Err("SMTP 主机固定为 smtp.163.com:465（SSL），不支持自定义主机或端口".to_string());
        }
        if lower.contains("smtp_pass")
            || lower.contains("smtp_secret")
            || lower.contains("authorization_code")
            || lower == "email_secret"
        {
            return Err("授权码请使用设置页的本机加密保存入口，不会写入明文设置".to_string());
        }
    }

    if let Some(v) = patch.get(SETTING_ENABLED).cloned() {
        let enabled = match &v {
            serde_json::Value::Bool(b) => Some(*b),
            serde_json::Value::String(s) if s.trim().eq_ignore_ascii_case("true") => Some(true),
            serde_json::Value::String(s) if s.trim().eq_ignore_ascii_case("false") => Some(false),
            _ => None,
        };
        let Some(on) = enabled else {
            return Err("邮件通知开关值无效".to_string());
        };
        patch.insert(SETTING_ENABLED.to_string(), serde_json::json!(if on { "true" } else { "false" }));
    }

    if let Some(v) = patch.get(SETTING_USER).cloned() {
        let raw = v.as_str().unwrap_or("").trim().to_string();
        if !raw.is_empty() && !valid_email(&raw) {
            return Err("发件邮箱格式无效".to_string());
        }
        patch.insert(SETTING_USER.to_string(), serde_json::json!(raw));
    }

    if let Some(v) = patch.get(SETTING_TO).cloned() {
        let raw = v.as_str().unwrap_or("").trim().to_string();
        if !raw.is_empty() && !recipients_valid(&raw) {
            return Err("收件邮箱格式无效（多个请用逗号分隔）".to_string());
        }
        patch.insert(SETTING_TO.to_string(), serde_json::json!(raw));
    }

    if let Some(v) = patch.get(SETTING_INTERVAL).cloned() {
        let parsed = match &v {
            serde_json::Value::Number(n) => n.as_i64(),
            serde_json::Value::String(s) => s.trim().parse::<i64>().ok(),
            _ => None,
        };
        let Some(mins) = parsed else {
            return Err("普通回复合并间隔应为 1–1440 分钟".to_string());
        };
        if !(MIN_ORDINARY_INTERVAL_MIN..=MAX_ORDINARY_INTERVAL_MIN).contains(&mins) {
            return Err("普通回复合并间隔应为 1–1440 分钟".to_string());
        }
        patch.insert(SETTING_INTERVAL.to_string(), serde_json::json!(mins.to_string()));
    }

    if let Some(v) = patch.get(SETTING_DAILY_TIME).cloned() {
        let raw = v.as_str().unwrap_or("").trim();
        let Some(mins) = parse_hhmm_minutes(raw) else {
            return Err("每日汇总时间格式应为 HH:MM".to_string());
        };
        let normalized = format!("{:02}:{:02}", mins / 60, mins % 60);
        patch.insert(SETTING_DAILY_TIME.to_string(), serde_json::json!(normalized));
    }

    Ok(())
}

pub fn format_public_status(public: &PublicMailConfig) -> serde_json::Value {
    serde_json::json!({
        "enabled": public.enabled,
        "active": public.active,
        "configured": public.configured,
        "credential_saved": public.credential_saved,
        "secret_available": public.secret_available,
        "user": public.user,
        "from": public.from,
        "to": public.to,
        "host": public.host,
        "port": public.port,
        "ssl": public.ssl,
        "ordinary_interval_min": public.ordinary_interval_min,
        "daily_time": public.daily_time,
    })
}
