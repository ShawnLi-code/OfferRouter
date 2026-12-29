import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8").replace(/\r\n/g, "\n");
const release = read(".github/workflows/release.yml");
const buildWorkflow = read(".github/workflows/release-build.yml");
const publishWorkflow = read(".github/workflows/release-publish.yml");
const script = read("scripts/release-manifest.mjs");

const section = (text, start, end) => {
  const from = text.indexOf(start);
  assert.ok(from >= 0, `missing section ${start}`);
  const to = end ? text.indexOf(end, from + start.length) : -1;
  return text.slice(from, to >= 0 ? to : undefined);
};

const topJob = (name) => {
  const match = new RegExp(`\\n  ${name}:[\\s\\S]*?(?=\\n  [a-z][a-z0-9-]*:|$)`).exec(release);
  assert.ok(match, `missing top-level job ${name}`);
  return match[0];
};

test("top-level test job runs common tests once on Ubuntu and is directly queryable as test", () => {
  const testJob = topJob("test");
  assert.match(testJob, /name: test/);
  assert.match(testJob, /runs-on: ubuntu-latest/);
  assert.doesNotMatch(testJob, /^\s*needs:/m);
  assert.ok(testJob.includes("npm ci"));
  assert.ok(testJob.includes("npm test"));
  assert.ok(testJob.includes("node --check public/app.js"));
  assert.ok(testJob.includes("cargo test --locked --manifest-path src-tauri/Cargo.toml"));
  assert.ok(testJob.includes("cargo test --locked --manifest-path src-tauri/Cargo.toml --example offerrouter"));
  assert.ok(testJob.includes("swatinem/rust-cache@v2"));
  assert.ok(testJob.includes("key: linux-test"));
  assert.doesNotMatch(testJob, /cargo build|tauri build|test-ai|gh release/);
});

test("release.yml fans out to three independent build calls and three publish calls, no Windows", () => {
  assert.equal((release.match(/uses: \.\/\.github\/workflows\/release-build\.yml/g) || []).length, 3);
  assert.equal((release.match(/uses: \.\/\.github\/workflows\/release-publish\.yml/g) || []).length, 3);

  const buildLinux = topJob("build-linux");
  const buildArm = topJob("build-macos-arm64");
  const buildIntel = topJob("build-macos-intel");
  assert.match(buildLinux, /runner: ubuntu-22\.04[\s\S]*?target: x86_64-unknown-linux-gnu[\s\S]*?bundles: deb,appimage/);
  assert.match(buildArm, /runner: macos-latest[\s\S]*?target: aarch64-apple-darwin[\s\S]*?bundles: dmg/);
  assert.match(buildIntel, /runner: macos-15-intel[\s\S]*?bundles: dmg/);
  for (const job of [buildLinux, buildArm, buildIntel]) {
    assert.doesNotMatch(job, /^\s*needs:/m, "builds must run in parallel with test");
  }

  assert.match(topJob("publish-linux"), /needs: \[test, build-linux\]/);
  assert.match(topJob("publish-macos-arm64"), /needs: \[test, build-macos-arm64\]/);
  assert.match(topJob("publish-macos-intel"), /needs: \[test, build-macos-intel\]/);
  assert.match(topJob("publish-linux"), /inputs\.platform == 'linux'/);
  assert.match(topJob("publish-macos-arm64"), /inputs\.platform == 'macos-arm64'/);
  assert.match(topJob("publish-macos-intel"), /inputs\.platform == 'macos-intel'/);
  assert.match(release, /manual: \$\{\{ github\.event_name == 'workflow_dispatch' \}\}/);
  assert.ok(release.includes("inputs.release_tag"));
  assert.match(release, /- linux/);
  assert.match(release, /- macos-arm64/);
  assert.match(release, /- macos-intel/);

  assert.doesNotMatch(release, /windows-latest|x86_64-pc-windows|platform: windows|- windows\b|inputs\.platform == 'windows'/);
  assert.doesNotMatch(buildWorkflow + publishWorkflow, /windows-latest|x86_64-pc-windows|platform: windows|\*-setup\.exe|\*\.msi|\bnsis\b/i);
  assert.doesNotMatch(release + buildWorkflow + publishWorkflow, /^\s*concurrency:/m);
  assert.doesNotMatch(release + buildWorkflow + publishWorkflow, /tauri-action/);
});

test("write permission is limited to publish jobs and secrets inherit is not used", () => {
  assert.match(release, /^permissions:\n  contents: read$/m);
  for (const jobName of ["build-linux", "build-macos-arm64", "build-macos-intel"]) {
    assert.match(topJob(jobName), /permissions:\n      contents: read/);
  }
  for (const jobName of ["publish-linux", "publish-macos-arm64", "publish-macos-intel"]) {
    assert.match(topJob(jobName), /permissions:\n      contents: write/);
  }
  assert.doesNotMatch(release + buildWorkflow + publishWorkflow, /secrets:\s*inherit/);
  assert.doesNotMatch(release + buildWorkflow + publishWorkflow, /secrets\./);
  assert.match(buildWorkflow, /^permissions:\n  contents: read$/m);
  assert.match(publishWorkflow, /^permissions:\n  contents: write$/m);
  assert.ok(publishWorkflow.includes("GH_TOKEN: ${{ github.token }}"));
  assert.ok(buildWorkflow.includes("GH_TOKEN: ${{ github.token }}"));
});

test("each build reusable workflow uses one native runner and reuses the release cache for desktop and AI", () => {
  assert.equal((buildWorkflow.match(/^  [a-z][a-z0-9-]*:$/gm) || []).length, 1, "build workflow must contain a single job");
  const buildJob = section(buildWorkflow, "\n  build:", undefined);
  assert.ok(buildJob.includes("runs-on: ${{ inputs.runner }}"));
  assert.ok(buildJob.includes("swatinem/rust-cache@v2"));
  assert.ok(buildJob.includes("key: ${{ inputs.target }}-release"));
  assert.ok(buildJob.includes("npm run desktop:build -- --target \"$TARGET\" --bundles \"$BUNDLES\""));
  assert.ok(buildJob.includes("cargo build --locked --manifest-path src-tauri/Cargo.toml --release --target \"$TARGET\" --example offerrouter"));
  assert.ok(buildJob.includes("node scripts/test-ai.mjs \"./$stage/offerrouter\""));
  assert.ok(buildJob.includes("OfferRouter-AI-$TARGET.tar.gz"));
  assert.ok(buildJob.includes("actions/upload-artifact@v4"));
  assert.ok(buildJob.includes("name: release-${{ inputs.platform }}"));
  assert.ok(!/gh release (upload|create)/.test(buildWorkflow));
  assert.ok(!buildWorkflow.includes("release-manifest.mjs refresh"));
});

test("build stages and verifies complete Linux and macOS artifacts", () => {
  const buildJob = section(buildWorkflow, "\n  build:", undefined);
  for (const token of ["*.deb", "*.AppImage", "*.dmg", "macos-arm64|macos-intel"]) {
    assert.ok(buildJob.includes(token), `build missing ${token}`);
  }
  assert.ok(buildJob.includes("OfferRouter-linux-x64"));
  assert.match(buildJob, /\*_aarch64\.dmg/);
  assert.match(buildJob, /\*_x64\.dmg/);
  assert.ok(buildJob.includes("incomplete Linux artifact set"));
  assert.ok(buildJob.includes("incomplete macOS artifact set"));
});

test("manual runs must target an existing tag and published release with matching source versions", () => {
  const buildJob = section(buildWorkflow, "\n  build:", undefined);
  assert.ok(buildJob.includes("refs/tags/$tag"));
  assert.ok(buildJob.includes("git tag $tag does not exist"));
  assert.ok(buildJob.includes("source versions"));
  assert.ok(buildJob.includes("package.json"));
  assert.ok(buildJob.includes("tauri.conf.json"));
  assert.ok(buildJob.includes("isDraft"));
  assert.ok(buildJob.includes("publishedAt"));
  assert.ok(buildJob.includes("manual retry only allows an existing tag/release"));
});

test("publish reusable workflow only verifies, uploads and refreshes latest.json for its platform", () => {
  assert.equal((publishWorkflow.match(/^  [a-z][a-z0-9-]*:$/gm) || []).length, 1, "publish workflow must contain a single job");
  const publishJob = section(publishWorkflow, "\n  publish:", undefined);
  assert.ok(publishJob.includes("actions/download-artifact@v4"));
  assert.ok(publishJob.includes("name: release-${{ inputs.platform }}"));
  assert.ok(publishJob.includes("Verify complete platform artifact set"));
  assert.ok(publishJob.includes('gh release upload "$TAG" "${files[@]}"'));
  assert.ok(publishJob.includes("release-manifest.mjs refresh"));
  assert.match(publishJob, /version-lt "\$TAG" "\$latest"/);
  assert.match(publishJob, /--latest=false/);
  assert.doesNotMatch(publishJob, /npm ci|npm test|cargo |tauri build|test-ai/);
  assert.ok(publishJob.includes("incomplete Linux artifact set"));
  assert.ok(publishJob.includes("incomplete macOS artifact set"));
});

test("manifest refresh is serialized by a ref lock and preserves CHANGELOG format", () => {
  assert.ok(script.includes("refs/heads/__release-manifest-lock"));
  assert.ok(script.includes("withManifestLock"));
  assert.ok(script.includes("stale manifest lock"));
  assert.ok(script.includes("refusing to publish latest.json"));
  assert.ok(script.includes("extractChangelogSection"));
  assert.ok(script.includes("browser_download_url"));
  assert.ok(script.includes("sha256"));
});
