use futures_util::StreamExt;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

pub const DEFAULT_GITHUB_REPO: &str = "ShawnLi-code/OfferRouter";
pub const OFFICIAL_SITE_MANIFEST_URL: &str = "https://shawnli-code.github.io/offerrouter-site/release.json";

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

pub fn detect_install_mode_for_exe(exe_path: &Path, os_name: &str) -> &'static str {
    match os_name {
        "windows" => {
            if let Some(parent) = exe_path.parent() {
                if parent.join("uninstall.exe").exists() || parent.join("Uninstall.exe").exists() {
                    return "installer";
                }
            }
            let lower = exe_path.to_string_lossy().to_lowercase();
            if lower.contains("\\program files\\")
                || lower.contains("\\program files (x86)\\")
                || lower.contains("\\appdata\\local\\programs\\")
            {
                return "installer";
            }
            "portable"
        }
        "macos" => "dmg",
        _ => {
            if std::env::var_os("APPIMAGE").is_some()
                || exe_path
                    .to_string_lossy()
                    .to_lowercase()
                    .ends_with(".appimage")
            {
                "appimage"
            } else {
                "linux"
            }
        }
    }
}

pub fn detect_current_install_mode() -> &'static str {
    match std::env::current_exe() {
        Ok(p) => detect_install_mode_for_exe(&p, std::env::consts::OS),
        Err(_) => {
            if cfg!(target_os = "windows") {
                "portable"
            } else if cfg!(target_os = "macos") {
                "dmg"
            } else {
                "linux"
            }
        }
    }
}

pub fn select_release_asset_for_platform(assets: &[Value], os_name: &str) -> Option<Value> {
    select_release_asset_for_platform_and_arch(assets, os_name, std::env::consts::ARCH, false)
}

fn normalize_arch_family(arch: &str) -> Option<&'static str> {
    match arch.trim().to_ascii_lowercase().as_str() {
        "x86_64" | "x64" | "amd64" => Some("x64"),
        "aarch64" | "arm64" => Some("arm64"),
        _ => None,
    }
}

fn asset_name_lower(asset: &Value) -> String {
    asset
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_lowercase()
}

fn asset_download_url(asset: &Value) -> Option<&str> {
    ["download_url", "browser_download_url", "url"]
        .iter()
        .find_map(|key| {
            asset
                .get(*key)
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
}

fn macos_name_matches_arch(name: &str, family: &str) -> bool {
    let universal = name.contains("universal");
    match family {
        "arm64" => name.contains("aarch64") || name.contains("arm64") || universal,
        "x64" => {
            (name.contains("x64")
                || name.contains("x86_64")
                || name.contains("intel")
                || universal)
                && !name.contains("aarch64")
                && !name.contains("arm64")
        }
        _ => false,
    }
}

fn is_compatible_asset_name(name: &str, os_name: &str, arch: &str) -> bool {
    let Some(family) = normalize_arch_family(arch) else {
        return false;
    };
    match os_name {
        "windows" => {
            family == "x64"
                && (name.ends_with(".exe") || name.ends_with(".msi"))
                && !name.contains("arm64")
                && !name.contains("aarch64")
                && !name.contains("ia32")
                && !name.contains("offerrouter-ai")
        }
        "macos" => name.ends_with(".dmg") && macos_name_matches_arch(name, family),
        _ => {
            family == "x64"
                && !name.contains("arm64")
                && !name.contains("aarch64")
                && !name.contains("offerrouter-ai")
                && (name.ends_with(".appimage")
                    || name.ends_with(".deb")
                    || name.ends_with("linux-x64"))
        }
    }
}

/// Defense-in-depth for /api/update/apply: reject artifacts for another OS/CPU architecture
/// before downloading or launching them.
pub fn is_asset_compatible_with_platform(file_name: &str, os_name: &str, arch: &str) -> bool {
    let name = file_name.trim().to_lowercase();
    !name.is_empty() && is_compatible_asset_name(&name, os_name, arch)
}

pub fn select_release_asset_for_platform_and_arch(
    assets: &[Value],
    os_name: &str,
    arch: &str,
    prefer_portable: bool,
) -> Option<Value> {
    if assets.is_empty() {
        return None;
    }
    let find_asset = |predicate: &dyn Fn(&str) -> bool| -> Option<Value> {
        assets
            .iter()
            .find(|asset| {
                let name = asset_name_lower(asset);
                name.len() > 0
                    && is_compatible_asset_name(&name, os_name, arch)
                    && predicate(&name)
                    && asset_download_url(asset)
                        .map(|url| validate_update_download_url(url).is_ok())
                        .unwrap_or(false)
            })
            .cloned()
    };

    match os_name {
        "windows" => {
            if normalize_arch_family(arch) != Some("x64") {
                return None;
            }
            let portable = |n: &str| n.ends_with(".exe") && n.contains("portable");
            let setup = |n: &str| n.ends_with(".exe") && n.contains("setup");
            let msi = |n: &str| n.ends_with(".msi");
            let any_exe = |n: &str| n.ends_with(".exe");
            if prefer_portable {
                find_asset(&portable)
                    .or_else(|| find_asset(&setup))
                    .or_else(|| find_asset(&msi))
                    .or_else(|| find_asset(&any_exe))
            } else {
                find_asset(&setup)
                    .or_else(|| find_asset(&msi))
                    .or_else(|| find_asset(&portable))
                    .or_else(|| find_asset(&any_exe))
            }
        }
        "macos" => find_asset(&|n: &str| n.ends_with(".dmg")),
        _ => {
            if normalize_arch_family(arch) != Some("x64") {
                return None;
            }
            let appimage = |n: &str| n.ends_with(".appimage");
            let deb = |n: &str| n.ends_with(".deb");
            let linux_x64 = |n: &str| n.ends_with("linux-x64");
            find_asset(&appimage)
                .or_else(|| find_asset(&deb))
                .or_else(|| find_asset(&linux_x64))
        }
    }
}

pub fn parse_redirect_location_tag(location: &str) -> Option<String> {
    let trimmed = location.trim();
    let idx = trimmed.find("/releases/tag/")?;
    let rest = &trimmed[idx + "/releases/tag/".len()..];
    let tag = rest
        .split(['?', '#', '/'])
        .next()
        .unwrap_or("")
        .trim();
    if tag.is_empty() {
        None
    } else {
        Some(tag.to_string())
    }
}

pub fn synthesize_official_assets_for_tag(repo_name: &str, tag: &str) -> Vec<Value> {
    let ver = tag.trim().trim_start_matches('v').trim_start_matches('V');
    let base = format!("https://github.com/{repo_name}/releases/download/{tag}");
    let names = [
        format!("OfferRouter_{ver}_x64-setup.exe"),
        "OfferRouter-portable-x64.exe".to_string(),
        format!("OfferRouter_{ver}_x64_en-US.msi"),
        format!("OfferRouter_{ver}_aarch64.dmg"),
        format!("OfferRouter_{ver}_x64.dmg"),
        format!("OfferRouter_{ver}_amd64.AppImage"),
        format!("OfferRouter_{ver}_amd64.deb"),
        "OfferRouter-linux-x64".to_string(),
    ];
    names
        .into_iter()
        .map(|name| {
            let url = format!("{base}/{name}");
            json!({
                "name": name,
                "browser_download_url": url,
                "download_url": url,
            })
        })
        .collect()
}

pub fn normalize_asset_json(mut a: Value) -> Value {
    let dl = ["download_url", "browser_download_url", "url"]
        .iter()
        .find_map(|key| {
            a.get(*key)
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
        });
    if let Some(url) = dl {
        a["download_url"] = json!(url.clone());
        if a
            .get("browser_download_url")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_none()
        {
            a["browser_download_url"] = json!(url);
        }
    }
    a
}

pub fn build_update_response(
    repo_name: &str,
    current_version: &str,
    latest_tag: &str,
    release_name: &str,
    release_url: &str,
    published_at: &str,
    body_text: &str,
    assets: &[Value],
    source: &str,
    install_mode: &str,
) -> Value {
    build_update_response_for_platform(
        repo_name,
        current_version,
        latest_tag,
        release_name,
        release_url,
        published_at,
        body_text,
        assets,
        source,
        install_mode,
        std::env::consts::OS,
        std::env::consts::ARCH,
    )
}

pub fn build_update_response_for_platform(
    repo_name: &str,
    current_version: &str,
    latest_tag: &str,
    release_name: &str,
    release_url: &str,
    published_at: &str,
    body_text: &str,
    assets: &[Value],
    source: &str,
    install_mode: &str,
    os_name: &str,
    arch: &str,
) -> Value {
    let latest_version = latest_tag
        .trim()
        .trim_start_matches('v')
        .trim_start_matches('V')
        .to_string();
    let version_newer =
        !latest_version.is_empty() && compare_semver(&latest_version, current_version) > 0;
    let prefer_portable = install_mode == "portable";
    let picked =
        select_release_asset_for_platform_and_arch(assets, os_name, arch, prefer_portable)
            .map(normalize_asset_json);
    // Incremental releases publish only finished platform groups: never advertise an update
    // when this OS/architecture has no verified, downloadable artifact in the manifest yet.
    let has_update = version_newer && picked.is_some();
    let waiting_for_platform = version_newer && picked.is_none();

    let message = if has_update {
        format!("发现新版本 v{latest_version}（当前 v{current_version}）")
    } else if waiting_for_platform {
        format!("新版本 v{latest_version} 尚未提供当前平台安装包，暂不提示更新（当前 v{current_version}）")
    } else {
        format!("当前已是最新版本 v{current_version}")
    };

    json!({
        "ok": true,
        "repo": repo_name,
        "source": source,
        "install_mode": install_mode,
        "can_auto_restart": cfg!(target_os = "windows"),
        "current_version": current_version,
        "latest_version": latest_version,
        "latest_tag": latest_tag,
        "has_update": has_update,
        "platform_asset_ready": picked.is_some(),
        "waiting_for_platform": waiting_for_platform,
        "message": message,
        "release_name": if release_name.is_empty() { latest_tag } else { release_name },
        "release_url": if release_url.is_empty() {
            format!("https://github.com/{repo_name}/releases/tag/{latest_tag}")
        } else {
            release_url.to_string()
        },
        "published_at": published_at,
        "body": body_text,
        "release_notes": body_text,
        "asset": picked,
    })
}

pub fn parse_manifest_release_payload(
    manifest: &Value,
    repo_name: &str,
    current_version: &str,
    source: &str,
    install_mode: &str,
) -> Option<Value> {
    parse_manifest_release_payload_for_platform(
        manifest,
        repo_name,
        current_version,
        source,
        install_mode,
        std::env::consts::OS,
        std::env::consts::ARCH,
    )
}

pub fn parse_manifest_release_payload_for_platform(
    manifest: &Value,
    repo_name: &str,
    current_version: &str,
    source: &str,
    install_mode: &str,
    os_name: &str,
    arch: &str,
) -> Option<Value> {
    let latest_tag = manifest
        .get("tag")
        .or_else(|| manifest.get("tag_name"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    // The manifest is the source of truth for completed platform groups. Never synthesize
    // asset URLs from a tag or fall back to raw release metadata when assets are absent.
    let mut effective_assets = manifest
        .get("assets")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    // A staged site's fallback downloads may still belong to the previous tag.
    if repo_name.eq_ignore_ascii_case(DEFAULT_GITHUB_REPO) {
        let prefix = format!("https://github.com/{DEFAULT_GITHUB_REPO}/releases/download/{latest_tag}/");
        effective_assets.retain(|asset| {
            asset_download_url(asset).and_then(|url| url.strip_prefix(&prefix))
                .is_some_and(|file| !file.contains('/') && Some(file) == asset["name"].as_str())
        });
    }
    let release_name = manifest
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or(latest_tag);
    let release_url = manifest
        .get("html_url")
        .or_else(|| manifest.get("release_url"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let published_at = manifest
        .get("published_at")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let body_text = manifest
        .get("body")
        .or_else(|| manifest.get("release_notes"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    Some(build_update_response_for_platform(
        repo_name,
        current_version,
        latest_tag,
        release_name,
        release_url,
        published_at,
        body_text,
        &effective_assets,
        source,
        install_mode,
        os_name,
        arch,
    ))
}

async fn try_fetch_manifest_json(client: &reqwest::Client, url: &str) -> Option<Value> {
    let resp = client
        .get(url)
        .header("Accept", "application/json")
        .header("Cache-Control", "no-cache")
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    resp.json::<Value>().await.ok()
}

pub async fn check_github_update(repo: Option<&str>) -> Result<Value, String> {
    let repo_name = repo.unwrap_or(DEFAULT_GITHUB_REPO).trim();
    let current = get_current_version();
    let install_mode = detect_current_install_mode();

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .user_agent(format!("OfferRouter-Updater/{current}"))
        .build()
        .map_err(|e| format!("初始化网络客户端失败: {e}"))?;

    // Tier 1A: Release-attached latest.json (zero GitHub REST API quota).
    // It is the authoritative list of finished platform groups for incremental releases.
    let release_manifest_url =
        format!("https://github.com/{repo_name}/releases/latest/download/latest.json");
    if let Some(manifest) = try_fetch_manifest_json(&client, &release_manifest_url).await {
        if let Some(res) = parse_manifest_release_payload(
            &manifest,
            repo_name,
            current,
            "release-manifest",
            install_mode,
        ) {
            return Ok(res);
        }
    }

    // Tier 1B: Official GitHub Pages static release.json (same manifest schema/validation).
    if repo_name.eq_ignore_ascii_case(DEFAULT_GITHUB_REPO) {
        if let Some(manifest) = try_fetch_manifest_json(&client, OFFICIAL_SITE_MANIFEST_URL).await {
            if let Some(res) = parse_manifest_release_payload(
                &manifest,
                repo_name,
                current,
                "site-manifest",
                install_mode,
            ) {
                return Ok(res);
            }
        }
    }

    // Deliberately no raw GitHub Release fallback (302 tag synthesis / REST API assets):
    // those paths bypass latest.json platform-group readiness and manifest checksum data.
    Err(
        "检查更新失败：暂时无法获取发布清单 latest.json（为避免绕过平台资产校验，已停用原始 Release 回退），请稍后重试或前往 GitHub Releases 查看"
            .to_string(),
    )
}

pub fn validate_update_download_url(download_url: &str) -> Result<String, String> {
    let trimmed = download_url.trim();
    let parsed = url::Url::parse(trimmed).map_err(|_| "更新包下载地址格式无效".to_string())?;
    if parsed.scheme() != "https" {
        return Err("仅允许通过 HTTPS 下载更新包".to_string());
    }
    let host = parsed.host_str().unwrap_or("").to_lowercase();
    let allowed = host == "github.com"
        || host == "objects.githubusercontent.com"
        || host == "release-assets.githubusercontent.com"
        || host.ends_with(".githubusercontent.com");
    if !allowed {
        return Err(format!("仅允许从 GitHub 官方域名下载更新包（拒绝 {host}）"));
    }
    Ok(parsed.to_string())
}

// Minimal FIPS 180-4 SHA-256 hasher (zero external crate dependencies)
pub struct Sha256Hasher {
    state: [u32; 8],
    buf: [u8; 64],
    buf_len: usize,
    total_bits: u64,
}

impl Sha256Hasher {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];

    pub fn new() -> Self {
        Self {
            state: [
                0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
                0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
            ],
            buf: [0u8; 64],
            buf_len: 0,
            total_bits: 0,
        }
    }

    fn compress(state: &mut [u32; 8], block: &[u8; 64]) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                block[i * 4],
                block[i * 4 + 1],
                block[i * 4 + 2],
                block[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(Self::K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
        state[5] = state[5].wrapping_add(f);
        state[6] = state[6].wrapping_add(g);
        state[7] = state[7].wrapping_add(h);
    }

    pub fn update(&mut self, data: &[u8]) {
        self.total_bits = self.total_bits.wrapping_add((data.len() as u64) * 8);
        let mut offset = 0;
        if self.buf_len > 0 {
            let take = (64 - self.buf_len).min(data.len());
            self.buf[self.buf_len..self.buf_len + take].copy_from_slice(&data[..take]);
            self.buf_len += take;
            offset += take;
            if self.buf_len == 64 {
                let block = self.buf;
                Self::compress(&mut self.state, &block);
                self.buf_len = 0;
            }
        }
        while offset + 64 <= data.len() {
            let mut block = [0u8; 64];
            block.copy_from_slice(&data[offset..offset + 64]);
            Self::compress(&mut self.state, &block);
            offset += 64;
        }
        if offset < data.len() {
            let rem = data.len() - offset;
            self.buf[..rem].copy_from_slice(&data[offset..]);
            self.buf_len = rem;
        }
    }

    pub fn finalize_hex(mut self) -> String {
        let total_bits = self.total_bits;
        self.buf[self.buf_len] = 0x80;
        self.buf_len += 1;
        if self.buf_len > 56 {
            for b in &mut self.buf[self.buf_len..64] {
                *b = 0;
            }
            let block = self.buf;
            Self::compress(&mut self.state, &block);
            self.buf_len = 0;
        }
        for b in &mut self.buf[self.buf_len..56] {
            *b = 0;
        }
        self.buf[56..64].copy_from_slice(&total_bits.to_be_bytes());
        let block = self.buf;
        Self::compress(&mut self.state, &block);

        let mut out = String::with_capacity(64);
        for word in self.state {
            use std::fmt::Write;
            let _ = write!(&mut out, "{word:08x}");
        }
        out
    }
}

pub fn sha256_hex(data: &[u8]) -> String {
    let mut h = Sha256Hasher::new();
    h.update(data);
    h.finalize_hex()
}

pub async fn download_and_prepare_update<F>(
    download_url: &str,
    file_name: &str,
    data_dir: &Path,
    on_progress: F,
) -> Result<PathBuf, String>
where
    F: FnMut(u64, u64),
{
    download_and_prepare_update_with_sha256(download_url, file_name, data_dir, None, on_progress)
        .await
}

pub async fn download_and_prepare_update_with_sha256<F>(
    download_url: &str,
    file_name: &str,
    data_dir: &Path,
    expected_sha256: Option<&str>,
    mut on_progress: F,
) -> Result<PathBuf, String>
where
    F: FnMut(u64, u64),
{
    let safe_url = validate_update_download_url(download_url)?;
    let expected_hash = expected_sha256
        .map(|s| s.trim().trim_start_matches("sha256:").to_lowercase())
        .filter(|s| !s.is_empty());
    if let Some(ref h) = expected_hash {
        if h.len() != 64 || !h.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err("更新清单中的 SHA-256 校验值格式无效".to_string());
        }
    }

    let updates_dir = data_dir.join("updates");
    fs::create_dir_all(&updates_dir).map_err(|e| format!("创建更新目录失败: {e}"))?;
    let safe_name = file_name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || "._-".contains(c) {
                c
            } else {
                '_'
            }
        })
        .collect::<String>();
    let final_name = if safe_name.is_empty() {
        "OfferRouter-update.bin".to_string()
    } else {
        safe_name
    };
    let target = updates_dir.join(&final_name);
    let part_path = updates_dir.join(format!("{final_name}.part"));
    let _ = fs::remove_file(&part_path);

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(300))
        .user_agent(format!("OfferRouter-Updater/{}", get_current_version()))
        .build()
        .map_err(|e| format!("初始化下载客户端失败: {e}"))?;

    let resp = client
        .get(&safe_url)
        .send()
        .await
        .map_err(|e| format!("下载更新包失败: {e}"))?;

    // Re-validate final URL after following any HTTP 302 redirects (P3-3 defense in depth)
    validate_update_download_url(resp.url().as_str())?;

    if !resp.status().is_success() {
        return Err(format!("下载更新失败 HTTP {}", resp.status().as_u16()));
    }

    let total = resp.content_length().unwrap_or(0);
    let mut downloaded: u64 = 0;
    let mut header_bytes: [u8; 2] = [0; 2];
    let mut header_len: usize = 0;
    let mut hasher = Sha256Hasher::new();

    {
        use std::io::Write;
        let mut file =
            fs::File::create(&part_path).map_err(|e| format!("创建临时安装包失败: {e}"))?;
        let mut stream = resp.bytes_stream();
        while let Some(chunk_res) = stream.next().await {
            let chunk = chunk_res.map_err(|e| format!("下载流中断: {e}"))?;
            if header_len < 2 {
                let take = (2 - header_len).min(chunk.len());
                header_bytes[header_len..header_len + take].copy_from_slice(&chunk[..take]);
                header_len += take;
            }
            if expected_hash.is_some() {
                hasher.update(&chunk);
            }
            file.write_all(&chunk)
                .map_err(|e| format!("写入安装包失败: {e}"))?;
            downloaded += chunk.len() as u64;
            on_progress(downloaded, total);
        }
        file.flush().map_err(|e| format!("刷新安装包失败: {e}"))?;
    }

    if downloaded < 1024 {
        let _ = fs::remove_file(&part_path);
        return Err("下载的更新包体积异常（小于 1 KB），已中止更新".to_string());
    }
    if total > 0 && downloaded != total {
        let _ = fs::remove_file(&part_path);
        return Err(format!(
            "下载不完整（已收到 {downloaded} / 预期 {total} 字节），请重试"
        ));
    }
    if final_name.to_lowercase().ends_with(".exe") && &header_bytes != b"MZ" {
        let _ = fs::remove_file(&part_path);
        return Err("下载的文件不是有效的 Windows 可执行程序（校验失败）".to_string());
    }
    if let Some(ref want_sha) = expected_hash {
        let got_sha = hasher.finalize_hex();
        if got_sha != *want_sha {
            let _ = fs::remove_file(&part_path);
            return Err(format!(
                "更新包 SHA-256 完整性校验不通过（预期 {want_sha}，实际 {got_sha}），已中止安装"
            ));
        }
    }

    let _ = fs::remove_file(&target);
    fs::rename(&part_path, &target).map_err(|e| format!("保存更新包失败: {e}"))?;
    on_progress(downloaded, downloaded);
    Ok(target)
}

pub fn build_portable_replace_ps1() -> &'static str {
    concat!(
        "param([int]$ParentPid, [string]$SourceExe, [string]$TargetExe)\r\n",
        "$ErrorActionPreference = 'Stop'\r\n",
        "for ($i = 0; $i -lt 60; $i++) {\r\n",
        "  if (-not (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue)) { break }\r\n",
        "  Start-Sleep -Milliseconds 500\r\n",
        "}\r\n",
        "Start-Sleep -Milliseconds 350\r\n",
        "$backup = \"$TargetExe.bak\"\r\n",
        "$staged = \"$TargetExe.new\"\r\n",
        "$errLog = \"$TargetExe.update-error.log\"\r\n",
        "$backupCreated = $false\r\n",
        "try {\r\n",
        "  if (-not (Test-Path -LiteralPath $SourceExe)) { throw \"Source exe missing: $SourceExe\" }\r\n",
        "  if (Test-Path -LiteralPath $TargetExe) {\r\n",
        "    Copy-Item -LiteralPath $TargetExe -Destination $backup -Force\r\n",
        "    if (-not (Test-Path -LiteralPath $backup)) { throw \"Backup verification failed: $backup\" }\r\n",
        "    $backupCreated = $true\r\n",
        "  }\r\n",
        "  $stagedOk = $false\r\n",
        "  $lastErr = $null\r\n",
        "  for ($try = 0; $try -lt 4; $try++) {\r\n",
        "    try {\r\n",
        "      Copy-Item -LiteralPath $SourceExe -Destination $staged -Force\r\n",
        "      $stagedOk = $true\r\n",
        "      break\r\n",
        "    } catch {\r\n",
        "      $lastErr = $_\r\n",
        "      Start-Sleep -Milliseconds 350\r\n",
        "    }\r\n",
        "  }\r\n",
        "  if (-not $stagedOk) { throw $lastErr }\r\n",
        "  $replacedOk = $false\r\n",
        "  for ($try = 0; $try -lt 4; $try++) {\r\n",
        "    try {\r\n",
        "      Move-Item -LiteralPath $staged -Destination $TargetExe -Force\r\n",
        "      $replacedOk = $true\r\n",
        "      break\r\n",
        "    } catch {\r\n",
        "      $lastErr = $_\r\n",
        "      Start-Sleep -Milliseconds 350\r\n",
        "    }\r\n",
        "  }\r\n",
        "  if (-not $replacedOk) { throw $lastErr }\r\n",
        "  if (-not (Test-Path -LiteralPath $TargetExe)) { throw \"Target missing after replace\" }\r\n",
        "  Remove-Item -LiteralPath $SourceExe -Force -ErrorAction SilentlyContinue\r\n",
        "  Remove-Item -LiteralPath $errLog -Force -ErrorAction SilentlyContinue\r\n",
        "  $workDir = Split-Path -Parent $TargetExe\r\n",
        "  Start-Process -FilePath $TargetExe -WorkingDirectory $workDir\r\n",
        "  Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue\r\n",
        "  exit 0\r\n",
        "} catch {\r\n",
        "  $errMsg = $_.Exception.Message\r\n",
        "  Remove-Item -LiteralPath $staged -Force -ErrorAction SilentlyContinue\r\n",
        "  if ($backupCreated -and (-not (Test-Path -LiteralPath $TargetExe)) -and (Test-Path -LiteralPath $backup)) {\r\n",
        "    try {\r\n",
        "      Copy-Item -LiteralPath $backup -Destination $TargetExe -Force\r\n",
        "    } catch {\r\n",
        "      $errMsg = \"$errMsg; rollback failed: $($_.Exception.Message)\"\r\n",
        "    }\r\n",
        "  }\r\n",
        "  try {\r\n",
        "    [IO.File]::WriteAllText($errLog, \"$(Get-Date -Format o) $errMsg`r`n\", [Text.Encoding]::UTF8)\r\n",
        "  } catch {}\r\n",
        "  [Console]::Error.WriteLine(\"OfferRouter update rollback: $errMsg\")\r\n",
        "  exit 1\r\n",
        "}\r\n"
    )
}

pub fn launch_update_installer(file_path: &Path) -> Result<Value, String> {
    let install_mode = detect_current_install_mode();
    let current_exe = std::env::current_exe().ok();
    launch_update_installer_for_mode(file_path, install_mode, current_exe.as_deref())
}

pub fn launch_update_installer_for_mode(
    file_path: &Path,
    install_mode: &str,
    current_exe: Option<&Path>,
) -> Result<Value, String> {
    if !file_path.exists() {
        return Err("安装包文件不存在".to_string());
    }
    let path_str = file_path.to_string_lossy().to_string();
    let lower_name = file_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_lowercase();

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;

        let is_setup_or_msi = lower_name.contains("setup") || lower_name.ends_with(".msi");
        if install_mode == "portable" && lower_name.ends_with(".exe") && !is_setup_or_msi {
            let target_exe = current_exe
                .map(PathBuf::from)
                .or_else(|| std::env::current_exe().ok())
                .ok_or_else(|| "无法定位当前运行的可执行文件路径".to_string())?;
            let script_dir = file_path
                .parent()
                .map(PathBuf::from)
                .unwrap_or_else(std::env::temp_dir);
            let ps1_path = script_dir.join("apply-offerrouter-update.ps1");
            // Write UTF-8 with BOM so Windows PowerShell 5.1 preserves non-ASCII paths cleanly.
            let mut bytes = vec![0xEF, 0xBB, 0xBF];
            bytes.extend_from_slice(build_portable_replace_ps1().as_bytes());
            fs::write(&ps1_path, &bytes).map_err(|e| format!("写入便携版替换脚本失败: {e}"))?;

            let pid = std::process::id().to_string();
            Command::new("powershell.exe")
                .args([
                    "-NoProfile",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-File",
                    &ps1_path.to_string_lossy(),
                    "-ParentPid",
                    &pid,
                    "-SourceExe",
                    &path_str,
                    "-TargetExe",
                    &target_exe.to_string_lossy(),
                ])
                .creation_flags(CREATE_NO_WINDOW)
                .spawn()
                .map_err(|e| format!("启动便携版替换脚本失败: {e}"))?;

            return Ok(json!({
                "ok": true,
                "launched": true,
                "mode": "portable_replace",
                "should_exit": true,
                "target_exe": target_exe.to_string_lossy(),
                "installer_path": path_str,
                "message": "已下载新版便携程序，正在退出并原地替换重启（旧版已保留 .bak 备份）...",
            }));
        }

        if lower_name.ends_with(".msi") {
            Command::new("msiexec.exe")
                .args(["/i", &path_str])
                .spawn()
                .map_err(|e| format!("启动 MSI 安装程序失败: {e}"))?;
        } else if lower_name.ends_with(".exe") {
            Command::new(file_path)
                .spawn()
                .map_err(|e| format!("启动安装程序失败: {e}"))?;
        } else {
            Command::new("explorer.exe")
                .arg(&path_str)
                .spawn()
                .map_err(|e| format!("打开更新文件失败: {e}"))?;
        }

        return Ok(json!({
            "ok": true,
            "launched": true,
            "mode": "installer",
            "should_exit": true,
            "installer_path": path_str,
            "message": "安装程序已启动，当前窗口将自动退出以完成升级...",
        }));
    }

    #[cfg(target_os = "macos")]
    {
        let _ = (install_mode, current_exe, lower_name);
        Command::new("open")
            .arg(&path_str)
            .spawn()
            .map_err(|e| format!("打开安装包失败: {e}"))?;
        return Ok(json!({
            "ok": true,
            "launched": true,
            "mode": "dmg_open",
            "should_exit": false,
            "installer_path": path_str,
            "message": "已打开新版安装包，请拖入「应用程序」覆盖更新后重新打开。",
        }));
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = (install_mode, current_exe);
        if lower_name.ends_with(".appimage") {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(file_path, fs::Permissions::from_mode(0o755));
        }
        let open_target = if lower_name.ends_with(".deb") {
            path_str.clone()
        } else {
            file_path
                .parent()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_else(|| path_str.clone())
        };
        let _ = Command::new("xdg-open").arg(&open_target).spawn();
        return Ok(json!({
            "ok": true,
            "launched": true,
            "mode": "linux_open",
            "should_exit": false,
            "installer_path": path_str,
            "message": "新版更新包已下载，已为你打开所在目录。",
        }));
    }
}
