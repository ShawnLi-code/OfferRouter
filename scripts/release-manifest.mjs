#!/usr/bin/env node
// Build and refresh the per-tag latest.json manifest, serialized by a GitHub ref lock.
// The ref lock avoids GitHub Actions concurrency groups cancelling pending jobs.
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const LOCK_REF = "refs/heads/__release-manifest-lock";
export const LOCK_REF_PATH = "heads/__release-manifest-lock";
export const LINUX_STANDALONE = "OfferRouter-linux-x64";
export const MACOS_INTEL_TARGET = "x86_64-apple-darwin";

const GROUPS = {
  windows: {
    exact: ["OfferRouter-portable-x64.exe", "OfferRouter-AI-x86_64-pc-windows-msvc.tar.gz"],
    patterns: [/^OfferRouter_.*-setup\.exe$/, /^OfferRouter_.*\.msi$/],
  },
  linux: {
    exact: [LINUX_STANDALONE, "OfferRouter-AI-x86_64-unknown-linux-gnu.tar.gz"],
    patterns: [/^OfferRouter_.*\.deb$/, /^OfferRouter_.*\.AppImage$/],
  },
  "macos-arm64": {
    exact: ["OfferRouter-AI-aarch64-apple-darwin.tar.gz"],
    patterns: [/^OfferRouter_.*_aarch64\.dmg$/],
  },
  "macos-intel": {
    exact: [`OfferRouter-AI-${MACOS_INTEL_TARGET}.tar.gz`],
    patterns: [/^OfferRouter_.*_x64\.dmg$/],
  },
};

export function parseTag(tag) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(tag || ""));
  if (!match) return null;
  return {
    version: `${match[1]}.${match[2]}.${match[3]}`,
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] || "",
  };
}

export function compareTags(left, right) {
  const a = parseTag(left);
  const b = parseTag(right);
  if (!a || !b) throw new Error(`Invalid version tag: ${!a ? left : right}`);
  for (let i = 0; i < 3; i += 1) {
    if (a.core[i] !== b.core[i]) return a.core[i] < b.core[i] ? -1 : 1;
  }
  if (a.prerelease === b.prerelease) return 0;
  if (!a.prerelease) return 1;
  if (!b.prerelease) return -1;
  const as = a.prerelease.split(".");
  const bs = b.prerelease.split(".");
  for (let i = 0; i < Math.max(as.length, bs.length); i += 1) {
    if (as[i] === undefined) return -1;
    if (bs[i] === undefined) return 1;
    if (as[i] === bs[i]) continue;
    const an = /^\d+$/.test(as[i]);
    const bn = /^\d+$/.test(bs[i]);
    if (an && bn) return Number(as[i]) < Number(bs[i]) ? -1 : 1;
    if (an !== bn) return an ? -1 : 1;
    return as[i] < bs[i] ? -1 : 1;
  }
  return 0;
}

export function isOlderTag(tag, thanTag) {
  return compareTags(tag, thanTag) < 0;
}

export function completeAssetGroups(assets, version = "") {
  const names = [...new Set((assets || []).map((a) => a && a.name).filter((n) => n && n !== "latest.json"))];
  const versionPrefix = version ? `OfferRouter_${version}_` : "";
  const matchesPattern = (name, pattern) =>
    pattern.test(name) && (!versionPrefix || name.startsWith(versionPrefix));
  const groups = [];
  for (const [group, rules] of Object.entries(GROUPS)) {
    let complete = rules.exact.every((name) => names.includes(name));
    for (const pattern of rules.patterns) {
      if (names.filter((name) => matchesPattern(name, pattern)).length !== 1) complete = false;
    }
    if (complete) groups.push(group);
  }
  return groups;
}

// Only return assets that belong to a complete platform group on this tag.
// Partial groups, unknown leftovers and latest.json itself are excluded so old files never leak in.
export function selectCompleteAssets(assets, version = "") {
  const list = assets || [];
  const complete = new Set(completeAssetGroups(list, version));
  const versionPrefix = version ? `OfferRouter_${version}_` : "";
  const matchesPattern = (name, pattern) =>
    pattern.test(name) && (!versionPrefix || name.startsWith(versionPrefix));
  const included = new Set();
  for (const group of complete) {
    const rules = GROUPS[group];
    for (const name of rules.exact) included.add(name);
    for (const asset of list) {
      if (
        asset &&
        asset.name &&
        asset.name !== "latest.json" &&
        rules.patterns.some((pattern) => matchesPattern(asset.name, pattern))
      ) {
        included.add(asset.name);
      }
    }
  }
  return list.filter((asset) => asset && included.has(asset.name));
}

export function extractChangelogSection(changelog, version) {
  const text = String(changelog || "").replace(/\r\n/g, "\n");
  const lines = text.split("\n");
  const startIdx = lines.findIndex((line) => line.startsWith(`## [${version}]`));
  if (startIdx < 0) return "";
  let endIdx = lines.length;
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    if (lines[i].startsWith("## [")) {
      endIdx = i;
      break;
    }
  }
  return lines.slice(startIdx + 1, endIdx).join("\n").trim();
}

export function buildReleaseNotes(tag, section) {
  return [
    `## OfferRouter ${tag}`,
    "",
    section,
    "",
    "### 下载对应安装包",
    "- **Windows (x64)**：`*-setup.exe`（安装包）、`*.msi` 或 `OfferRouter-portable-x64.exe`（单文件便携版）",
    "- **macOS (Apple Silicon / Intel)**：`*aarch64.dmg` / `*x64.dmg`（首次打开若提示未签名可执行 `xattr -cr /Applications/OfferRouter.app`）",
    `- **Linux (x64)**：\`*.AppImage\`、\`*.deb\` 或 \`${LINUX_STANDALONE}\``,
  ].join("\n");
}

function normalizeDigest(value) {
  const match = /^sha256:([0-9a-f]{64})$/i.exec(String(value || "").trim());
  return match ? match[1].toLowerCase() : "";
}

export function sha256Buffer(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

export async function buildManifest(release, { repo, tag, changelog = "", hashAsset } = {}) {
  if (!release) throw new Error("release is required");
  const releaseTag = release.tag_name || release.tag;
  if (releaseTag !== tag) throw new Error(`release tag ${releaseTag} does not match requested tag ${tag}`);
  if (release.draft) throw new Error(`release ${tag} is still a draft`);
  const parsed = parseTag(tag);
  if (!parsed) throw new Error(`invalid version tag: ${tag}`);
  const version = parsed.version;
  const section = extractChangelogSection(changelog, version);
  let releaseBody = String(release.body || "");
  if (section) releaseBody = buildReleaseNotes(tag, section);

  const selected = selectCompleteAssets(release.assets || [], version);
  const assets = [];
  for (const asset of selected) {
    let sha256 = normalizeDigest(asset.digest);
    let size = Number(asset.size || 0);
    if (!sha256) {
      if (typeof hashAsset !== "function") {
        throw new Error(`missing sha256 digest for ${asset.name}`);
      }
      const hashed = await hashAsset(asset);
      sha256 = normalizeDigest(`sha256:${hashed?.sha256 || hashed || ""}`);
      if (!size) size = Number(hashed?.size || 0);
    }
    if (!sha256) throw new Error(`could not determine sha256 for ${asset.name}`);
    if (!Number.isFinite(size) || size < 0) throw new Error(`invalid size for ${asset.name}`);
    const downloadUrl = asset.browser_download_url || asset.url;
    if (!downloadUrl) throw new Error(`missing download url for ${asset.name}`);
    assets.push({
      name: asset.name,
      size,
      url: downloadUrl,
      browser_download_url: downloadUrl,
      sha256,
    });
  }

  return {
    repo: repo || process.env.GITHUB_REPOSITORY || "ShawnLi-code/OfferRouter",
    tag,
    version,
    name: release.name || `OfferRouter ${tag}`,
    published_at: release.published_at || release.publishedAt || "",
    html_url: release.html_url || release.url || "",
    body: releaseBody.slice(0, 4000),
    assets,
  };
}

export function createGitHubApi({
  token,
  baseUrl = process.env.GITHUB_API_URL || "https://api.github.com",
  fetchImpl = globalThis.fetch,
} = {}) {
  async function request(method, urlOrPath, { body, headers = {} } = {}) {
    const url = /^https?:\/\//i.test(urlOrPath)
      ? urlOrPath
      : `${String(baseUrl).replace(/\/$/, "")}${urlOrPath}`;
    const finalHeaders = {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "offerrouter-release-manifest",
      ...headers,
    };
    let payload = body;
    if (
      body !== undefined &&
      !(body instanceof Uint8Array) &&
      !(body instanceof ArrayBuffer) &&
      typeof body !== "string"
    ) {
      payload = JSON.stringify(body);
      if (!finalHeaders["Content-Type"]) finalHeaders["Content-Type"] = "application/json";
    }
    const response = await fetchImpl(url, { method, headers: finalHeaders, body: payload, redirect: "follow" });
    const data = Buffer.from(await response.arrayBuffer());
    return { status: response.status, ok: response.ok, headers: response.headers, data };
  }
  return { request, baseUrl };
}

function parseJson(result) {
  try {
    return JSON.parse(result.data.toString("utf8"));
  } catch {
    return null;
  }
}

function errorDetail(result) {
  return `${result.status} ${result.data.toString("utf8").slice(0, 300)}`;
}

async function getLockRef(api, repo) {
  const result = await api.request("GET", `/repos/${repo}/git/ref/${LOCK_REF_PATH}`);
  if (result.status === 404) return null;
  if (!result.ok) throw new Error(`manifest lock lookup failed: ${errorDetail(result)}`);
  const ref = parseJson(result);
  if (!ref?.object?.sha) throw new Error("manifest lock ref returned no sha");
  return ref.object.sha;
}

async function removeLockIfSame(api, repo, expectedSha) {
  const current = await getLockRef(api, repo);
  if (!current) return true;
  if (current !== expectedSha) return false;
  const removed = await api.request("DELETE", `/repos/${repo}/git/refs/${LOCK_REF_PATH}`);
  return removed.ok || removed.status === 404;
}

export async function releaseManifestLock(api, repo, lock, { log = () => {} } = {}) {
  if (!lock?.sha) return;
  const current = await getLockRef(api, repo);
  if (!current) return;
  if (current !== lock.sha) {
    log("manifest lock ownership changed; leaving the new owner's lock intact");
    return;
  }
  const removed = await api.request("DELETE", `/repos/${repo}/git/refs/${LOCK_REF_PATH}`);
  if (!removed.ok && removed.status !== 404) {
    throw new Error(`failed to release manifest lock: ${errorDetail(removed)}`);
  }
}

export async function acquireManifestLock(api, {
  repo,
  owner,
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ttlMs = 10 * 60 * 1000,
  waitMs = 8 * 60 * 1000,
  pollMs = 2000,
  log = () => {},
} = {}) {
  if (!repo) throw new Error("repo is required for manifest lock");
  const lockOwner = owner || `${process.env.GITHUB_RUN_ID || "local"}-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const startedAt = now();

  while (true) {
    const existingSha = await getLockRef(api, repo);
    if (existingSha) {
      const commitResult = await api.request("GET", `/repos/${repo}/git/commits/${existingSha}`);
      let meta = null;
      if (commitResult.ok) {
        const message = String(parseJson(commitResult)?.message || "");
        const prefix = "release-manifest-lock ";
        if (message.startsWith(prefix)) {
          try {
            meta = JSON.parse(message.slice(prefix.length));
          } catch {
            meta = null;
          }
        }
      }
      const acquiredAt = Number(meta?.acquiredAt || 0);
      if (!acquiredAt || !meta?.owner) throw new Error("Unrecognized manifest lock; refusing to delete it");
      if (now() - acquiredAt > ttlMs) {
        log(`removing stale manifest lock ${existingSha}`);
        await removeLockIfSame(api, repo, existingSha);
        continue;
      }
      if (now() - startedAt >= waitMs) {
        throw new Error(`timed out waiting for manifest lock held by ${meta.owner || existingSha}`);
      }
      await sleep(pollMs);
      continue;
    }

    const acquiredAt = now();
    const payload = JSON.stringify({ owner: lockOwner, acquiredAt });
    const blob = await api.request("POST", `/repos/${repo}/git/blobs`, {
      body: { content: payload, encoding: "utf-8" },
    });
    if (!blob.ok) throw new Error(`create lock blob failed: ${errorDetail(blob)}`);
    const blobSha = parseJson(blob)?.sha;
    const tree = await api.request("POST", `/repos/${repo}/git/trees`, {
      body: { tree: [{ path: "lock.json", mode: "100644", type: "blob", sha: blobSha }] },
    });
    if (!tree.ok) throw new Error(`create lock tree failed: ${errorDetail(tree)}`);
    const treeSha = parseJson(tree)?.sha;
    const identity = {
      name: "github-actions[bot]",
      email: "41898282+github-actions[bot]@users.noreply.github.com",
      date: new Date(acquiredAt).toISOString(),
    };
    const commit = await api.request("POST", `/repos/${repo}/git/commits`, {
      body: { message: `release-manifest-lock ${payload}`, tree: treeSha, author: identity, committer: identity },
    });
    if (!commit.ok) throw new Error(`create lock commit failed: ${errorDetail(commit)}`);
    const commitSha = parseJson(commit)?.sha;
    const created = await api.request("POST", `/repos/${repo}/git/refs`, {
      body: { ref: LOCK_REF, sha: commitSha },
    });
    if (created.ok) return { owner: lockOwner, sha: commitSha, acquiredAt };
    if (created.status === 422) {
      if (now() - startedAt >= waitMs) throw new Error("Timed out creating manifest lock");
      await sleep(pollMs);
      continue;
    }
    throw new Error(`create manifest lock failed: ${errorDetail(created)}`);
  }
}

export async function withManifestLock(api, options, callback) {
  const lock = await acquireManifestLock(api, options);
  try {
    return await callback(lock);
  } finally {
    await releaseManifestLock(api, options.repo, lock, { log: options.log });
  }
}

async function getReleaseByTag(api, repo, tag) {
  const result = await api.request("GET", `/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`);
  if (!result.ok) throw new Error(`release ${tag} not found: ${errorDetail(result)}`);
  return parseJson(result);
}

export async function refreshReleaseManifest({
  api,
  repo,
  tag,
  platform,
  changelog = "",
  lock = {},
  log = () => {},
}) {
  return withManifestLock(api, { repo, log, ...lock }, async () => {
    const release = await getReleaseByTag(api, repo, tag);
    const version = (parseTag(tag) || {}).version || tag.replace(/^v/i, "");
    const completeGroups = completeAssetGroups(release.assets || [], version);
    if (platform && !completeGroups.includes(platform)) {
      throw new Error(`refusing to publish latest.json: ${platform} group on ${tag} is incomplete`);
    }

    const hashAsset = async (asset) => {
      const url = asset.url || asset.browser_download_url;
      const result = await api.request("GET", url, { headers: { Accept: "application/octet-stream" } });
      if (!result.ok) throw new Error(`download asset ${asset.name} failed: ${errorDetail(result)}`);
      const data = Buffer.from(result.data);
      return { sha256: sha256Buffer(data), size: data.length };
    };

    const manifest = await buildManifest(release, { repo, tag, changelog, hashAsset });

    const section = extractChangelogSection(changelog, version);
    if (section) {
      const notes = buildReleaseNotes(tag, section);
      if (String(release.body || "") !== notes) {
        const patched = await api.request("PATCH", `/repos/${repo}/releases/${release.id}`, {
          body: { body: notes },
        });
        if (!patched.ok) throw new Error(`update release notes failed: ${errorDetail(patched)}`);
      }
    }

    const content = `${JSON.stringify(manifest, null, 2)}\n`;
    const existing = (release.assets || []).find((a) => a && a.name === "latest.json");
    if (existing) {
      const removed = await api.request("DELETE", `/repos/${repo}/releases/assets/${existing.id}`);
      if (!removed.ok && removed.status !== 404) {
        throw new Error(`remove old latest.json failed: ${errorDetail(removed)}`);
      }
    }
    const uploadBase = String(
      release.upload_url || `https://uploads.github.com/repos/${repo}/releases/${release.id}/assets{?name,label}`,
    ).replace(/\{[^}]*\}$/, "");
    const separator = uploadBase.includes("?") ? "&" : "?";
    const uploaded = await api.request("POST", `${uploadBase}${separator}name=latest.json`, {
      body: Buffer.from(content, "utf8"),
      headers: { "Content-Type": "application/json", Accept: "application/vnd.github+json" },
    });
    if (!uploaded.ok) throw new Error(`upload latest.json failed: ${errorDetail(uploaded)}`);

    const verifyRelease = await getReleaseByTag(api, repo, tag);
    const verifyAsset = (verifyRelease.assets || []).find((a) => a && a.name === "latest.json");
    if (!verifyAsset) throw new Error("latest.json is missing after upload");
    const verifyUrl = verifyAsset.url || verifyAsset.browser_download_url;
    const verified = await api.request("GET", verifyUrl, { headers: { Accept: "application/octet-stream" } });
    if (!verified.ok) throw new Error(`verify latest.json failed: ${errorDetail(verified)}`);
    if (verified.data.toString("utf8") !== content) {
      throw new Error("latest.json verification mismatch after upload");
    }
    log(`latest.json refreshed for ${tag} (${manifest.assets.length} assets, groups: ${completeGroups.join(", ") || "none"})`);
    return manifest;
  });
}

function argumentValue(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : "";
}

export function runGh(args) {
  const result = spawnSync("gh", args, { encoding: "utf8", windowsHide: true });
  return result.status === 0 ? String(result.stdout || "").trim() : "";
}

// Local release scripts (e.g. Windows) can reuse the existing `gh auth login`
// session when GH_TOKEN/GITHUB_TOKEN are not explicitly set.
export function resolveGhToken(env = process.env, gh = runGh) {
  return String(env.GH_TOKEN || env.GITHUB_TOKEN || gh(["auth", "token"]) || "").trim();
}

export function resolveRepo(explicit, env = process.env, gh = runGh) {
  return String(
    explicit ||
      env.GITHUB_REPOSITORY ||
      gh(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]) ||
      "",
  ).trim();
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === "version-lt") {
    const left = args[0];
    const right = args[1];
    if (!left || !right) throw new Error("usage: version-lt <tag> <other-tag>");
    process.exit(isOlderTag(left, right) ? 0 : 1);
  }
  if (command === "refresh") {
    const tag = argumentValue(args, "--tag") || process.env.RELEASE_TAG;
    const repo = resolveRepo(argumentValue(args, "--repo"));
    const platform = argumentValue(args, "--platform") || process.env.RELEASE_PLATFORM || "";
    const token = resolveGhToken();
    if (!tag || !repo) throw new Error("usage: refresh --tag <tag> --repo <owner/repo> [--platform <name>]");
    if (!token) throw new Error("GitHub token is required: set GH_TOKEN/GITHUB_TOKEN or run `gh auth login`");
    if (!parseTag(tag)) throw new Error(`invalid version tag: ${tag}`);
    if (platform && !GROUPS[platform]) throw new Error(`unknown platform: ${platform}`);
    const changelogPath = path.resolve(process.cwd(), "CHANGELOG.md");
    const changelog = fs.existsSync(changelogPath) ? fs.readFileSync(changelogPath, "utf8") : "";
    const api = createGitHubApi({ token });
    await refreshReleaseManifest({
      api,
      repo,
      tag,
      platform: platform || undefined,
      changelog,
      log: (message) => console.log(message),
    });
    return;
  }
  throw new Error(`unknown command: ${command || "(none)"}`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    console.error(error?.stack || String(error));
    process.exit(1);
  });
}
