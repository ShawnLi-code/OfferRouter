use futures_util::StreamExt;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

pub const DEFAULT_GITHUB_REPO: &str = "ShawnLi-code/boss-ai-router";

pub fn get_current_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

pub fn compare_semver(a: &str, b: &str) -> i32 {
    let parse = |s: &str| -> [i64; 3] {
        let clean = s.trim().trim_start_matches('v').trim_start_matches('V');
        let main = clean.split('-').next().unwrap_or(clean);
        let mut parts = [0i64; 3];
        for (i, seg) in main.split('.').take(3).enumerate() {
            parts[i] = seg.parse::<i64>().unwrap_or(0);
        }
        parts
    };
    let pa = parse(a);
    let pb = parse(b);
    for i in 0..3 {
        if pa[i] > pb[i] {
            return 1;
        }
        if pa[i] < pb[i] {
            return -1;
        }
    }
    0
}

pub fn select_release_asset_for_platform(assets: &[Value], os_name: &str) -> Option<Value> {
    if assets.is_empty() {
        return None;
    }
    let find_ext = |exts: &[&str], contains: Option<&str>| -> Option<Value> {
        for ext in exts {
            if let Some(found) = assets.iter().find(|a| {
                let name = a
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_lowercase();
                let ext_ok = name.ends_with(ext);
                let contains_ok = match contains {
                    Some(c) => name.contains(c),
                    None => true,
                };
                ext_ok && contains_ok
            }) {
                return Some(found.clone());
            }
        }
        None
    };

    match os_name {
        "windows" => find_ext(&[".exe"], Some("setup"))
            .or_else(|| find_ext(&[".msi"], None))
            .or_else(|| find_ext(&[".exe"], None)),
        "macos" => find_ext(&[".dmg"], None)
            .or_else(|| find_ext(&[".app.tar.gz", ".zip"], None)),
        _ => find_ext(&[".appimage"], None)
            .or_else(|| find_ext(&[".deb"], None))
            .or_else(|| find_ext(&[".tar.gz"], None)),
    }
}

pub async fn check_github_update(repo: Option<&str>) -> Result<Value, String> {
    let repo_name = repo.unwrap_or(DEFAULT_GITHUB_REPO).trim();
    let url = format!("https://api.github.com/repos/{repo_name}/releases/latest");
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .user_agent("OfferRouter-Updater/1.0")
        .build()
        .map_err(|e| format!("http client init failed: {e}"))?;

    let resp = client
        .get(&url)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("检查更新失败: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!("GitHub API HTTP {}", resp.status().as_u16()));
    }

    let rel: Value = resp
        .json()
        .await
        .map_err(|e| format!("解析 Release JSON 失败: {e}"))?;

    let latest_tag = rel.get("tag_name").and_then(|v| v.as_str()).unwrap_or("");
    let latest_version = latest_tag.trim().trim_start_matches('v').to_string();
    let current = get_current_version();
    let has_update = !latest_version.is_empty() && compare_semver(&latest_version, current) > 0;

    let empty = Vec::new();
    let assets = rel
        .get("assets")
        .and_then(|v| v.as_array())
        .unwrap_or(&empty);
    let picked = select_release_asset_for_platform(assets, std::env::consts::OS);

    let body_text = rel.get("body").and_then(|v| v.as_str()).unwrap_or("");
    let message = if has_update {
        format!("发现新版本 v{latest_version}（当前 v{current}）")
    } else {
        format!("当前已是最新版本 v{current}")
    };

    Ok(json!({
        "ok": true,
        "repo": repo_name,
        "current_version": current,
        "latest_version": latest_version,
        "latest_tag": latest_tag,
        "has_update": has_update,
        "message": message,
        "release_name": rel.get("name").and_then(|v| v.as_str()).unwrap_or(latest_tag),
        "release_url": rel.get("html_url").and_then(|v| v.as_str()).unwrap_or(""),
        "published_at": rel.get("published_at").and_then(|v| v.as_str()).unwrap_or(""),
        "body": body_text,
        "release_notes": body_text,
        "asset": picked.map(|mut a| {
            if let Some(dl) = a.get("browser_download_url").and_then(|v| v.as_str()).map(String::from) {
                if a.get("download_url").is_none() {
                    a["download_url"] = json!(dl);
                }
            }
            a
        }),
    }))
}

pub async fn download_and_prepare_update<F>(
    download_url: &str,
    file_name: &str,
    data_dir: &Path,
    mut on_progress: F,
) -> Result<PathBuf, String>
where
    F: FnMut(u64, u64),
{
    let updates_dir = data_dir.join("updates");
    fs::create_dir_all(&updates_dir).map_err(|e| format!("create updates dir failed: {e}"))?;
    let safe_name = file_name
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || "._-".contains(c) { c } else { '_' })
        .collect::<String>();
    let target = updates_dir.join(if safe_name.is_empty() { "OfferRouter-update.bin" } else { &safe_name });

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(300))
        .user_agent("OfferRouter-Updater/1.0")
        .build()
        .map_err(|e| format!("http client init failed: {e}"))?;

    let resp = client
        .get(download_url)
        .send()
        .await
        .map_err(|e| format!("下载更新包失败: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!("下载更新失败 HTTP {}", resp.status().as_u16()));
    }

    let total = resp.content_length().unwrap_or(0);
    let mut downloaded: u64 = 0;
    let mut file = fs::File::create(&target).map_err(|e| format!("创建临时安装包失败: {e}"))?;
    use std::io::Write;
    let mut stream = resp.bytes_stream();
    while let Some(chunk_res) = stream.next().await {
        let chunk = chunk_res.map_err(|e| format!("下载流中断: {e}"))?;
        file.write_all(&chunk)
            .map_err(|e| format!("写入安装包失败: {e}"))?;
        downloaded += chunk.len() as u64;
        on_progress(downloaded, total);
    }

    Ok(target)
}

pub fn launch_update_installer(file_path: &Path) -> Result<Value, String> {
    if !file_path.exists() {
        return Err("安装包文件不存在".to_string());
    }
    let path_str = file_path.to_string_lossy().to_string();

    #[cfg(target_os = "windows")]
    {
        if path_str.to_lowercase().ends_with(".exe") {
            Command::new(file_path)
                .spawn()
                .map_err(|e| format!("启动安装程序失败: {e}"))?;
        } else {
            Command::new("cmd")
                .args(["/C", "start", "", &path_str])
                .spawn()
                .map_err(|e| format!("打开更新文件失败: {e}"))?;
        }
    }

    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(&path_str)
            .spawn()
            .map_err(|e| format!("打开安装包失败: {e}"))?;
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = Command::new("xdg-open").arg(&path_str).spawn();
    }

    let mode = if cfg!(target_os = "windows") && path_str.to_lowercase().ends_with(".exe") {
        "installer"
    } else {
        "open"
    };

    Ok(json!({
        "ok": true,
        "launched": true,
        "mode": mode,
        "installer_path": path_str,
    }))
}
