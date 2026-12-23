import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const indexHtml = fs.readFileSync(path.join(ROOT, "public/index.html"), "utf8");
const appJs = fs.readFileSync(path.join(ROOT, "public/app.js"), "utf8");
const stylesCss = fs.readFileSync(path.join(ROOT, "public/styles.css"), "utf8");
const i18nCore = fs.readFileSync(path.join(ROOT, "public/i18n-core.js"), "utf8");

function extractFunction(name) {
  const re = new RegExp(`(?:async\\s+)?function\\s+${name}\\b[\\s\\S]*?\\r?\\n\\}`);
  const m = appJs.match(re);
  assert.ok(m, `missing function ${name}`);
  return m[0];
}

test("1. 手动搜索与手动巡检各自有一个默认关闭、不持久化的一次性自动首招呼勾选框", () => {
  assert.match(indexHtml, /<input[^>]*id="scrape-query"[^>]*>/);
  assert.match(indexHtml, /<button[^>]*id="btn-scrape"[^>]*>/);
  for (const id of ["scrape-auto-greet", "patrol-auto-greet"]) {
    const tagMatch = indexHtml.match(new RegExp(`<input[^>]*id="${id}"[^>]*>`));
    assert.ok(tagMatch, `missing checkbox #${id}`);
    assert.equal(/\bchecked\b/.test(tagMatch[0]), false, `#${id} must be off by default`);
    assert.equal(/\bdisabled\b/.test(tagMatch[0]), false, `#${id} must be usable`);
  }
  // One-time state only: no localStorage/settings persistence for either checkbox.
  assert.doesNotMatch(appJs, /localStorage[^\n]*(?:autoGreet|AutoGreet|scrape-auto-greet|patrol-auto-greet)/);
  assert.doesNotMatch(appJs, /(?:scrapeAutoGreet|patrolAutoGreet)[^\n]*(?:localStorage|saveSettings|api\("\/api\/settings)/);
  // Manual search and patrol both wire their own checkbox.
  assert.match(appJs, /confirmAutoGreetOnce\(els\.scrapeAutoGreet\)/);
  assert.match(appJs, /confirmAutoGreetOnce\(els\.patrolAutoGreet\)/);
});

test("2. 勾选后必须明确确认；文案覆盖范围与外发风险；取消不发且清空授权", async () => {
  const src = extractFunction("confirmAutoGreetOnce");
  assert.match(src, /checkbox\.checked = false/);
  assert.match(src, /appConfirm\(/);
  const terms = ["仅本轮", "新增", "符合当前筛选条件", "BOSS", "文字", "Node.js", "OfferRouter AI CLI", "group/free", "立即沟通", "可能外发", "180秒间隔", "不附简历", "取消不发"];
  for (const term of terms) {
    assert.ok(src.includes(term), `confirmation text missing: ${term}`);
  }
  assert.doesNotMatch(src, /广深|广州|深圳|测试岗/);
  assert.match(i18nCore, /"autoGreet\.confirmMessage": "[^"]*Node\.js[^"]*OfferRouter AI CLI[^"]*group\/free/);
  assert.doesNotMatch(i18nCore.match(/"autoGreet\.confirmMessage": "[^"]*"/)?.[0] || "", /Guangzhou|Shenzhen|test jobs/i);

  async function run(checked, confirmResult) {
    const calls = [];
    const checkbox = { checked };
    const ctx = {
      checkbox,
      t: (_key, zh) => zh,
      appConfirm: async (message, opts) => {
        calls.push({ message, opts });
        return confirmResult;
      },
    };
    const fn = vm.runInNewContext(`(${src})`, ctx);
    const result = await fn(checkbox);
    return { result: { ...result }, calls, checkbox };
  }

  const off = await run(false, true);
  assert.equal(off.result.proceed, true);
  assert.equal(off.result.autoGreet, false);
  assert.equal(off.calls.length, 0, "unchecked must not ask for auto-greet consent");

  const ok = await run(true, true);
  assert.equal(ok.result.proceed, true);
  assert.equal(ok.result.autoGreet, true);
  assert.equal(ok.checkbox.checked, false, "authorization must be cleared after use");
  assert.equal(ok.calls.length, 1);
  assert.equal(ok.calls[0].opts.danger, true);

  const cancel = await run(true, false);
  assert.equal(cancel.result.proceed, false);
  assert.equal(cancel.result.autoGreet, false);
  assert.equal(cancel.checkbox.checked, false, "authorization must be cleared after cancel");
  assert.equal(cancel.calls.length, 1);
});

test("3. 原请求仅在明确同意时携带 autoGreet:true，其余字段与流程保持不变", () => {
  const patrolBlock = appJs.slice(appJs.indexOf('api("/api/jobs/patrol"') - 160, appJs.indexOf('api("/api/jobs/patrol"') + 520);
  const scrapeBlock = appJs.slice(appJs.indexOf('api("/api/jobs/scrape"') - 160, appJs.indexOf('api("/api/jobs/scrape"') + 480);
  for (const block of [patrolBlock, scrapeBlock]) {
    assert.match(block, /\.\.\.\(consent\.autoGreet \? \{ autoGreet: true \} : \{\}\)/);
  }
  // Existing body fields stay intact.
  for (const field of ["keywords", "platforms", "city", "minHrActive", "maxPerKeyword", "scanMode", "profileId"]) {
    assert.ok(patrolBlock.includes(field), `patrol body lost ${field}`);
  }
  for (const field of ["query", "city", "minHrActive", "maxJobs", "profileId"]) {
    assert.ok(scrapeBlock.includes(field), `scrape body lost ${field}`);
  }
  assert.match(appJs, /if \(!consent\.proceed\) return;/);
});

test("4. 同请求等待期间轮询状态并展示日志；跳过/停止调用 stop 且不被 busy 禁用", async () => {
  assert.match(appJs, /api\("\/api\/auto-greet\/status"\)/);
  assert.match(appJs, /api\("\/api\/auto-greet\/stop",\s*\{\s*method:\s*"POST"/);
  const runner = extractFunction("runRequestWithAutoGreet");
  assert.ok(runner.indexOf("startAutoGreetPolling()") < runner.indexOf("await runRequest()"));
  assert.ok(runner.indexOf("await stopAutoGreetPolling()") > runner.indexOf("await runRequest()"));
  assert.match(extractFunction("startAutoGreetPolling"), /setInterval\(pollAutoGreetStatus/);

  // Both skip and stop buttons post to /api/auto-greet/stop.
  assert.match(appJs, /btnAutoGreetSkip\?\.addEventListener\("click", \(\) => requestAutoGreetStop\("skip"\)\)/);
  assert.match(appJs, /btnAutoGreetStop\?\.addEventListener\("click", \(\) => requestAutoGreetStop\("stop"\)\)/);
  assert.match(indexHtml, /<button[^>]*id="btn-auto-greet-skip"[^>]*>/);
  assert.match(indexHtml, /<button[^>]*id="btn-auto-greet-stop"[^>]*>/);
  for (const id of ["btn-auto-greet-skip", "btn-auto-greet-stop"]) {
    const tag = indexHtml.match(new RegExp(`<button[^>]*id="${id}"[^>]*>`))[0];
    assert.equal(/\bdisabled\b/.test(tag), false, `#${id} must not start disabled`);
  }
  const busy = extractFunction("setWorkerBusy");
  assert.match(busy, /btnAutoGreetSkip[^\n]*disabled = false/);
  assert.match(busy, /btnAutoGreetStop[^\n]*disabled = false/);

  // Rendering logs and keeping controls enabled even if a prior state disabled them.
  const renderSrc = extractFunction("keepAutoGreetButtonsEnabled") + "\n" + extractFunction("renderAutoGreetStatus");
  const panel = { hidden: true };
  const status = { textContent: "" };
  const logs = { textContent: "", innerHTML: "", scrollTop: 0, scrollHeight: 42 };
  const skip = { disabled: true };
  const stop = { disabled: true };
  const ctx = {
    els: {
      autoGreetPanel: panel,
      autoGreetStatus: status,
      autoGreetLogs: logs,
      btnAutoGreetSkip: skip,
      btnAutoGreetStop: stop,
    },
    t: (_key, zh) => zh,
    esc: (v) => String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
  };
  vm.runInNewContext(`${renderSrc}\nrenderAutoGreetStatus({ running: true, stopped: false, logs: ["step 1", "<b>x</b>"] });`, ctx);
  assert.equal(panel.hidden, false);
  assert.ok(status.textContent.includes("进行中"));
  assert.ok(logs.innerHTML.includes("step 1"));
  assert.ok(logs.innerHTML.includes("&lt;b&gt;x&lt;/b&gt;"));
  assert.equal(skip.disabled, false);
  assert.equal(stop.disabled, false);

  vm.runInNewContext(`renderAutoGreetStatus({ running: false, stopped: true, logs: [] });`, ctx);
  assert.ok(status.textContent.includes("停止") || status.textContent.includes("跳过"));
  assert.equal(skip.disabled, false);
  assert.equal(stop.disabled, false);
});

test("5. 新界面文案具备中英文词条且样式存在", () => {
  const keys = [
    "autoGreet.title",
    "autoGreet.skip",
    "autoGreet.stop",
    "autoGreet.searchTitle",
    "autoGreet.searchHint",
    "autoGreet.searchPlaceholder",
    "autoGreet.searchBtn",
    "autoGreet.scrapeOpt",
    "autoGreet.patrolOpt",
    "autoGreet.running",
    "autoGreet.stopped",
    "autoGreet.done",
    "autoGreet.logsEmpty",
    "autoGreet.confirmTitle",
    "autoGreet.confirmMessage",
    "autoGreet.confirmOk",
    "autoGreet.confirmCancel",
    "autoGreet.stopRequested",
  ];
  for (const key of keys) {
    assert.ok(i18nCore.includes(`"${key}"`), `missing i18n key ${key}`);
  }
  for (const cls of [".auto-greet-panel", ".auto-greet-opt", ".patrol-manual-search"]) {
    assert.ok(stylesCss.includes(cls), `missing style ${cls}`);
  }
});
