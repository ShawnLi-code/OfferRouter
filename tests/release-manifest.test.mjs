import test from "node:test";
import assert from "node:assert/strict";
import {
  buildManifest,
  completeAssetGroups,
  extractChangelogSection,
  refreshReleaseManifest,
  releaseManifestLock,
  resolveGhToken,
  resolveRepo,
  selectCompleteAssets,
  sha256Buffer,
  withManifestLock,
  isOlderTag,
} from "../scripts/release-manifest.mjs";

const digestOf = (text) => `sha256:${sha256Buffer(Buffer.from(text))}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class FakeGitHub {
  constructor() {
    this.refs = new Map();
    this.commits = new Map();
    this.releases = new Map();
    this.assetData = new Map();
    this.counter = 0;
    this.activeLockHolders = 0;
    this.maxLockHolders = 0;
  }

  seedRelease(release) {
    this.releases.set(release.tag_name, release);
    for (const asset of release.assets) {
      if (!this.assetData.has(asset.id) && asset._content !== undefined) {
        this.assetData.set(asset.id, Buffer.from(asset._content));
      }
    }
  }

  async request(method, url, options = {}) {
    const parsed = new URL(url, "https://api.github.com");
    const path = parsed.pathname;
    const json = (status, value) => ({
      status,
      ok: status >= 200 && status < 300,
      data: Buffer.from(JSON.stringify(value)),
    });
    const raw = (status, value) => ({
      status,
      ok: status >= 200 && status < 300,
      data: Buffer.isBuffer(value) ? value : Buffer.from(value || ""),
    });
    const body = options.body && !Buffer.isBuffer(options.body) && typeof options.body === "object"
      ? options.body
      : null;

    if (method === "GET" && path === "/repos/o/r/git/ref/heads/__release-manifest-lock") {
      if (!this.refs.has("refs/heads/__release-manifest-lock")) return json(404, { message: "Not Found" });
      return json(200, { object: { sha: this.refs.get("refs/heads/__release-manifest-lock") } });
    }
    if (method === "POST" && path === "/repos/o/r/git/blobs") {
      this.counter += 1;
      const sha = `blob-${this.counter}`;
      this.commits.set(sha, { blob: body });
      return json(201, { sha });
    }
    if (method === "POST" && path === "/repos/o/r/git/trees") {
      this.counter += 1;
      const sha = `tree-${this.counter}`;
      this.commits.set(sha, { tree: body });
      return json(201, { sha });
    }
    if (method === "POST" && path === "/repos/o/r/git/commits") {
      this.counter += 1;
      const sha = `commit-${this.counter}`;
      this.commits.set(sha, { message: body.message, tree: body.tree });
      return json(201, { sha });
    }
    if (method === "POST" && path === "/repos/o/r/git/refs") {
      if (this.refs.has(body.ref)) return json(422, { message: "Reference already exists" });
      this.refs.set(body.ref, body.sha);
      return json(201, { ref: body.ref, object: { sha: body.sha } });
    }
    if (method === "GET" && path.startsWith("/repos/o/r/git/commits/")) {
      const sha = path.split("/").pop();
      if (!this.commits.has(sha)) return json(404, { message: "Not Found" });
      return json(200, { sha, message: this.commits.get(sha).message });
    }
    if (method === "DELETE" && path === "/repos/o/r/git/refs/heads/__release-manifest-lock") {
      if (!this.refs.has("refs/heads/__release-manifest-lock")) return raw(404, "");
      this.refs.delete("refs/heads/__release-manifest-lock");
      return raw(204, "");
    }
    if (method === "GET" && path.startsWith("/repos/o/r/releases/tags/")) {
      const tag = decodeURIComponent(path.split("/").pop());
      if (!this.releases.has(tag)) return json(404, { message: "Not Found" });
      const release = this.releases.get(tag);
      return json(200, { ...release, assets: release.assets.map((a) => ({ ...a })) });
    }
    if (method === "PATCH" && path.startsWith("/repos/o/r/releases/")) {
      const id = Number(path.split("/").pop());
      for (const release of this.releases.values()) {
        if (release.id === id) {
          release.body = body.body;
          return json(200, release);
        }
      }
      return json(404, { message: "Not Found" });
    }
    if (method === "DELETE" && path.startsWith("/repos/o/r/releases/assets/")) {
      const id = Number(path.split("/").pop());
      for (const release of this.releases.values()) {
        const index = release.assets.findIndex((a) => a.id === id);
        if (index >= 0) {
          release.assets.splice(index, 1);
          this.assetData.delete(id);
          return raw(204, "");
        }
      }
      return raw(404, "");
    }
    if (method === "POST" && path === "/repos/o/r/releases/1/assets") {
      const name = parsed.searchParams.get("name");
      this.counter += 1;
      const id = 9000 + this.counter;
      const data = Buffer.from(options.body);
      this.assetData.set(id, data);
      const release = this.releases.get("v1.2.6");
      release.assets = release.assets.filter((a) => a.name !== name);
      release.assets.push({
        id,
        name,
        size: data.length,
        url: `https://api.github.com/repos/o/r/releases/assets/${id}`,
        browser_download_url: `https://github.com/o/r/releases/download/v1.2.6/${name}`,
        digest: `sha256:${sha256Buffer(data)}`,
      });
      return json(201, { id, name });
    }
    if (method === "GET" && path.startsWith("/repos/o/r/releases/assets/")) {
      const id = Number(path.split("/").pop());
      if (!this.assetData.has(id)) return raw(404, "");
      return raw(200, this.assetData.get(id));
    }
    return json(500, { message: `unhandled fake request ${method} ${url}` });
  }
}

const fullAssets = () => [
  { id: 1, name: "OfferRouter_1.2.6_x64-setup.exe", size: 10, digest: digestOf("setup"), url: "https://api.github.com/repos/o/r/releases/assets/1", browser_download_url: "https://github.com/o/r/releases/download/v1.2.6/setup.exe" },
  { id: 2, name: "OfferRouter_1.2.6_x64_en-US.msi", size: 11, digest: digestOf("msi"), url: "https://api.github.com/repos/o/r/releases/assets/2", browser_download_url: "https://github.com/o/r/releases/download/v1.2.6/app.msi" },
  { id: 3, name: "OfferRouter-portable-x64.exe", size: 12, digest: digestOf("portable"), url: "https://api.github.com/repos/o/r/releases/assets/3", browser_download_url: "https://github.com/o/r/releases/download/v1.2.6/portable.exe" },
  { id: 4, name: "OfferRouter-AI-x86_64-pc-windows-msvc.tar.gz", size: 13, digest: digestOf("win-ai"), url: "https://api.github.com/repos/o/r/releases/assets/4", browser_download_url: "https://github.com/o/r/releases/download/v1.2.6/win-ai.tar.gz" },
  { id: 5, name: "OfferRouter_1.2.6_amd64.deb", size: 14, digest: digestOf("deb"), url: "https://api.github.com/repos/o/r/releases/assets/5", browser_download_url: "https://github.com/o/r/releases/download/v1.2.6/app.deb" },
  { id: 6, name: "OfferRouter_1.2.6_amd64.AppImage", size: 15, digest: digestOf("appimage"), url: "https://api.github.com/repos/o/r/releases/assets/6", browser_download_url: "https://github.com/o/r/releases/download/v1.2.6/app.AppImage" },
  { id: 7, name: "OfferRouter-linux-x64", size: 16, digest: digestOf("linux-bin"), url: "https://api.github.com/repos/o/r/releases/assets/7", browser_download_url: "https://github.com/o/r/releases/download/v1.2.6/linux" },
  { id: 8, name: "OfferRouter-AI-x86_64-unknown-linux-gnu.tar.gz", size: 17, digest: digestOf("linux-ai"), url: "https://api.github.com/repos/o/r/releases/assets/8", browser_download_url: "https://github.com/o/r/releases/download/v1.2.6/linux-ai.tar.gz" },
  { id: 9, name: "OfferRouter_1.2.6_aarch64.dmg", size: 18, digest: digestOf("arm-dmg"), url: "https://api.github.com/repos/o/r/releases/assets/9", browser_download_url: "https://github.com/o/r/releases/download/v1.2.6/arm.dmg" },
  { id: 10, name: "OfferRouter-AI-aarch64-apple-darwin.tar.gz", size: 19, digest: digestOf("arm-ai"), url: "https://api.github.com/repos/o/r/releases/assets/10", browser_download_url: "https://github.com/o/r/releases/download/v1.2.6/arm-ai.tar.gz" },
  { id: 11, name: "OfferRouter_1.2.6_x64.dmg", size: 20, digest: digestOf("intel-dmg"), url: "https://api.github.com/repos/o/r/releases/assets/11", browser_download_url: "https://github.com/o/r/releases/download/v1.2.6/intel.dmg" },
  { id: 12, name: "OfferRouter-AI-x86_64-apple-darwin.tar.gz", size: 21, digest: digestOf("intel-ai"), url: "https://api.github.com/repos/o/r/releases/assets/12", browser_download_url: "https://github.com/o/r/releases/download/v1.2.6/intel-ai.tar.gz" },
  { id: 13, name: "latest.json", size: 5, digest: digestOf("{}"), url: "https://api.github.com/repos/o/r/releases/assets/13", browser_download_url: "https://github.com/o/r/releases/download/v1.2.6/latest.json", _content: "{}" },
  { id: 14, name: "old-unexpected.txt", size: 3, digest: digestOf("old"), url: "https://api.github.com/repos/o/r/releases/assets/14", browser_download_url: "https://github.com/o/r/releases/download/v1.2.6/old.txt" },
];

test("selectCompleteAssets keeps only complete groups on the current tag", () => {
  const assets = fullAssets();
  assert.deepEqual(completeAssetGroups(assets).sort(), ["linux", "macos-arm64", "macos-intel", "windows"]);
  const selected = selectCompleteAssets(assets).map((a) => a.name);
  assert.equal(selected.length, 12);
  assert.ok(!selected.includes("latest.json"));
  assert.ok(!selected.includes("old-unexpected.txt"));

  // A partial Windows group (missing msi) is excluded as a whole, never leaked half-built.
  const partial = assets.filter((a) => !a.name.endsWith(".msi"));
  const partialNames = selectCompleteAssets(partial).map((a) => a.name);
  assert.ok(!partialNames.some((name) => name.includes("windows") || name.includes("portable") || name.endsWith("-setup.exe")));
  assert.ok(partialNames.includes("OfferRouter_1.2.6_aarch64.dmg"));

  // Installers from an older version never satisfy or leak into the current tag's group.
  const withOld = [...assets, { name: "OfferRouter_1.1.0_x64.dmg", size: 1, digest: digestOf("old") }];
  assert.ok(completeAssetGroups(withOld, "1.2.6").includes("macos-intel"));
  const withOldNames = selectCompleteAssets(withOld, "1.2.6").map((a) => a.name);
  assert.ok(withOldNames.includes("OfferRouter_1.2.6_x64.dmg"));
  assert.ok(!withOldNames.includes("OfferRouter_1.1.0_x64.dmg"));
  const onlyOldDmg = assets.filter((a) => a.name !== "OfferRouter_1.2.6_x64.dmg")
    .concat([{ name: "OfferRouter_1.1.0_x64.dmg", size: 1, digest: digestOf("old") }]);
  assert.ok(!completeAssetGroups(onlyOldDmg, "1.2.6").includes("macos-intel"));
  assert.ok(!selectCompleteAssets(onlyOldDmg, "1.2.6").some((a) => a.name === "OfferRouter_1.1.0_x64.dmg"));
});

test("buildManifest keeps the existing manifest format with sha256 and size", async () => {
  const changelog = "# Changelog\n\n## [1.2.6] - 2026-12-23\n\n- Fix release flow\n\n## [1.2.5]\n\n- Old\n";
  const release = {
    tag_name: "v1.2.6",
    name: "OfferRouter v1.2.6",
    published_at: "2026-12-23T00:00:00Z",
    html_url: "https://github.com/o/r/releases/tag/v1.2.6",
    body: "old body",
    assets: fullAssets(),
  };
  const manifest = await buildManifest(release, { repo: "o/r", tag: "v1.2.6", changelog });
  assert.equal(manifest.repo, "o/r");
  assert.equal(manifest.tag, "v1.2.6");
  assert.equal(manifest.version, "1.2.6");
  assert.equal(manifest.published_at, release.published_at);
  assert.equal(manifest.html_url, release.html_url);
  assert.equal(manifest.assets.length, 12);
  assert.ok(manifest.body.startsWith("## OfferRouter v1.2.6"));
  assert.ok(manifest.body.includes("- Fix release flow"));
  assert.ok(!manifest.body.includes("- Old"));
  for (const asset of manifest.assets) {
    assert.match(asset.sha256, /^[0-9a-f]{64}$/);
    assert.ok(asset.size > 0);
    assert.equal(asset.url, asset.browser_download_url);
  }
});

test("manifest hashes assets when the API digest is absent", async () => {
  const release = {
    tag_name: "v1.2.6",
    body: "",
    assets: fullAssets().map(({ digest, ...rest }) => rest),
  };
  const hashed = [];
  const manifest = await buildManifest(release, {
    repo: "o/r",
    tag: "v1.2.6",
    hashAsset: async (asset) => {
      hashed.push(asset.name);
      return { sha256: sha256Buffer(Buffer.from(asset.name)), size: asset.size };
    },
  });
  assert.equal(hashed.length, 12);
  assert.ok(manifest.assets.every((a) => /^[0-9a-f]{64}$/.test(a.sha256)));
});

test("tag comparison prevents older releases from taking latest", () => {
  assert.equal(isOlderTag("v1.2.5", "v1.2.6"), true);
  assert.equal(isOlderTag("v1.2.6", "v1.2.5"), false);
  assert.equal(isOlderTag("v1.2.6", "v1.2.6"), false);
  assert.equal(isOlderTag("v1.2.6-beta.1", "v1.2.6"), true);
  assert.throws(() => isOlderTag("nope", "v1.2.6"));
});

test("ref lock serializes concurrent manifest writers without cancellation", async () => {
  const api = new FakeGitHub();
  const events = [];
  const lockOptions = {
    repo: "o/r",
    sleep: () => sleep(2),
    pollMs: 2,
    waitMs: 3000,
  };
  await Promise.all(
    ["windows", "linux", "macos-arm64", "macos-intel"].map((platform) =>
      withManifestLock(api, { ...lockOptions, owner: platform }, async () => {
        api.activeLockHolders += 1;
        api.maxLockHolders = Math.max(api.maxLockHolders, api.activeLockHolders);
        events.push(`enter:${platform}`);
        await sleep(12);
        events.push(`exit:${platform}`);
        api.activeLockHolders -= 1;
      }),
    ),
  );
  assert.equal(api.maxLockHolders, 1);
  assert.equal(events.filter((e) => e.startsWith("enter:")).length, 4);
  assert.equal(events.filter((e) => e.startsWith("exit:")).length, 4);
  assert.equal(api.refs.has("refs/heads/__release-manifest-lock"), false);
});

test("ref lock recovers a stale lock and never deletes a new owner's lock", async () => {
  const api = new FakeGitHub();
  api.commits.set("dead-lock", { message: `release-manifest-lock ${JSON.stringify({ owner: "dead", acquiredAt: 1 })}` });
  api.refs.set("refs/heads/__release-manifest-lock", "dead-lock");
  let ran = false;
  await withManifestLock(api, { repo: "o/r", ttlMs: 1000, pollMs: 2, waitMs: 1000 }, async (lock) => {
    ran = true;
    assert.notEqual(lock.sha, "dead-lock");
  });
  assert.equal(ran, true);
  assert.equal(api.refs.has("refs/heads/__release-manifest-lock"), false);

  // Simulate another owner replacing our lock before release.
  await releaseManifestLock(api, "o/r", { sha: "our-old-sha" });
  api.commits.set("new-owner", { message: `release-manifest-lock ${JSON.stringify({ owner: "new", acquiredAt: Date.now() })}` });
  api.refs.set("refs/heads/__release-manifest-lock", "new-owner");
  await releaseManifestLock(api, "o/r", { sha: "our-old-sha" });
  assert.equal(api.refs.get("refs/heads/__release-manifest-lock"), "new-owner");
});

test("refreshReleaseManifest updates release notes and latest.json under the lock", async () => {
  const api = new FakeGitHub();
  api.seedRelease({
    id: 1,
    tag_name: "v1.2.6",
    name: "OfferRouter v1.2.6",
    published_at: "2026-12-23T00:00:00Z",
    html_url: "https://github.com/o/r/releases/tag/v1.2.6",
    body: "old",
    upload_url: "https://uploads.github.com/repos/o/r/releases/1/assets{?name,label}",
    assets: fullAssets(),
  });
  const changelog = "# Changelog\n\n## [1.2.6]\n\n- Concurrent-safe manifest refresh\n";
  const manifest = await refreshReleaseManifest({
    api,
    repo: "o/r",
    tag: "v1.2.6",
    platform: "windows",
    changelog,
    lock: { owner: "test", sleep: () => sleep(2), pollMs: 2, waitMs: 1000 },
  });
  assert.equal(manifest.assets.length, 12);
  const release = api.releases.get("v1.2.6");
  assert.ok(release.body.includes("- Concurrent-safe manifest refresh"));
  const latest = release.assets.find((a) => a.name === "latest.json");
  assert.ok(latest);
  const saved = JSON.parse(api.assetData.get(latest.id).toString("utf8"));
  assert.equal(saved.tag, "v1.2.6");
  assert.equal(saved.assets.length, 12);
  assert.ok(saved.assets.every((a) => a.sha256 && a.size > 0));
  assert.equal(api.refs.has("refs/heads/__release-manifest-lock"), false);
});

test("refreshReleaseManifest refuses an incomplete expected platform group", async () => {
  const api = new FakeGitHub();
  const assets = fullAssets().filter((a) => !a.name.endsWith(".msi"));
  api.seedRelease({
    id: 1,
    tag_name: "v1.2.6",
    name: "OfferRouter v1.2.6",
    published_at: "2026-12-23T00:00:00Z",
    html_url: "https://github.com/o/r/releases/tag/v1.2.6",
    body: "old",
    upload_url: "https://uploads.github.com/repos/o/r/releases/1/assets{?name,label}",
    assets,
  });
  await assert.rejects(
    refreshReleaseManifest({
      api,
      repo: "o/r",
      tag: "v1.2.6",
      platform: "windows",
      changelog: "",
      lock: { owner: "test", sleep: () => sleep(2), pollMs: 2, waitMs: 1000 },
    }),
    /incomplete/,
  );
  assert.equal(api.releases.get("v1.2.6").assets.some((a) => a.name === "latest.json" && a.id >= 9000), false);
  assert.equal(api.refs.has("refs/heads/__release-manifest-lock"), false);
});

test("local Windows refresh can reuse existing gh login token and repo", () => {
  const calls = [];
  const fakeGh = (args) => {
    calls.push(args.join(" "));
    if (args[0] === "auth") return "local-gh-token\n";
    if (args[0] === "repo") return "ShawnLi-code/OfferRouter\n";
    return "";
  };
  assert.equal(resolveGhToken({}, fakeGh), "local-gh-token");
  assert.equal(resolveGhToken({ GH_TOKEN: "env-token" }, fakeGh), "env-token");
  assert.equal(resolveGhToken({ GITHUB_TOKEN: "actions-token" }, fakeGh), "actions-token");
  assert.equal(resolveRepo("", {}, fakeGh), "ShawnLi-code/OfferRouter");
  assert.equal(resolveRepo("explicit/repo", {}, fakeGh), "explicit/repo");
  assert.ok(calls.includes("auth token"));
  assert.ok(calls.includes("repo view --json nameWithOwner --jq .nameWithOwner"));
});

test("extractChangelogSection keeps exact section slicing", () => {
  const ch = "## [1.2.0]\n\n- first\n\n## [1.2.6]\n\n- target\nline 2\n\n## [1.3.0]\n\n- next\n";
  assert.equal(extractChangelogSection(ch, "1.2.6"), "- target\nline 2");
});
