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
  const terms = ["仅本轮", "新增", "BOSS", "广深", "测试岗", "文字", "立即沟通", "可能外发", "180秒间隔", "不附简历", "取消不发"];
  for (const term of terms) {
    assert.ok(src.includes(term), `confirmation text missing: ${term}`);
  }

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

function loadAutoGreetUi({ apiImpl, stateData } = {}) {
  const start = appJs.indexOf("// One-time auto-greet consent");
  const end = appJs.indexOf("// Compact patrol drawer");
  assert.ok(start > 0 && end > start, "missing auto-greet UI section");
  const section = appJs.slice(start, end);
  const calls = { api: [], alerts: [], toasts: [], timers: [] };
  const makeEl = () => {
    const classes = new Set();
    const listeners = {};
    return {
      hidden: true, disabled: true, checked: false, value: "", textContent: "", innerHTML: "", scrollTop: 0, scrollHeight: 42, title: "",
      classList: {
        add: (name) => classes.add(name),
        remove: (name) => classes.delete(name),
        toggle: (name, force) => {
          const on = force === undefined ? !classes.has(name) : Boolean(force);
          if (on) classes.add(name); else classes.delete(name);
        },
        contains: (name) => classes.has(name),
      },
      setAttribute: () => {},
      addEventListener: (type, fn) => { listeners[type] = fn; },
      click: () => listeners.click?.({ preventDefault() {} }),
      change: () => listeners.change?.(),
    };
  };
  const els = {
    autoGreetPanel: makeEl(),
    autoGreetHead: makeEl(),
    autoGreetStatus: makeEl(),
    autoGreetLogs: makeEl(),
    autoGreetResult: makeEl(),
    autoGreetResultText: makeEl(),
    btnAutoGreetStop: makeEl(),
    btnAutoGreetResultClose: makeEl(),
    liveLogLatest: makeEl(),
    patrolAutoGreet: makeEl(),
    patrolGreetWrap: makeEl(),
    patrolGreetNote: makeEl(),
    scrapeAutoGreet: makeEl(),
    scrapeGreetWrap: makeEl(),
    scrapeGreetNote: makeEl(),
    patrolAutoGreetMax: makeEl(),
    scrapeAutoGreetMax: makeEl(),
    patrolImageFirst: makeEl(),
    scrapeImageFirst: makeEl(),
    patrolImageFirstWrap: makeEl(),
    scrapeImageFirstWrap: makeEl(),
    patrolImageFirstNote: makeEl(),
    scrapeImageFirstNote: makeEl(),
  };
  const ctx = {
    els,
    state: { data: stateData || {} },
    t: (_key, zh, vars) => String(zh).replace(/\{(\w+)\}/g, (_m, k) => String(vars?.[k] ?? "")),
    esc: (v) => String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
    api: async (url, opts) => {
      calls.api.push({ url, opts });
      if (apiImpl) return apiImpl(url, opts);
      return { running: false, stopped: false, logs: [] };
    },
    showToast: (msg, opts) => calls.toasts.push({ msg, opts }),
    appAlert: (msg, opts) => calls.alerts.push({ msg, opts }),
    appConfirm: async () => true,
    setInterval: (fn, ms) => { calls.timers.push({ fn, ms }); return 9001; },
    clearInterval: () => {},
    document: { getElementById: () => null },
  };
  vm.runInNewContext(section + `
    __exports = {
      renderAutoGreetStatus, pollAutoGreetStatus, startAutoGreetPolling,
      stopAutoGreetPolling, runRequestWithAutoGreet, requestAutoGreetStop,
      keepAutoGreetButtonsEnabled, autoGreetTerminalFailure, formatRunResultLine,
      autoGreetPartialPending, syncAutoGreetUi, resetAutoGreetConsent,
      autoGreetMaxFor, confirmAutoGreetOnce,
      refreshAutoGreetResultRow,
      setLastResponse: (r) => { _autoGreetLastRunResponse = r; refreshAutoGreetResultRow(); },
      getState: () => ({ timer: _autoGreetPollTimer, finalized: _autoGreetTerminalFinalized, dismissed: _autoGreetResultDismissed }),
      getLastStatus: () => _autoGreetLastStatus,
    };`, ctx);
  return { els, calls, ...ctx.__exports, ctx };
}

test("4. 同请求等待期间轮询状态并展示日志；仅保留停止本轮按钮", async () => {
  assert.match(appJs, /api\("\/api\/auto-greet\/status"\)/);
  assert.match(appJs, /api\("\/api\/auto-greet\/stop",\s*\{\s*method:\s*"POST"/);
  const runner = extractFunction("runRequestWithAutoGreet");
  assert.ok(runner.indexOf("startAutoGreetPolling()") < runner.indexOf("await runRequest()"));
  assert.ok(runner.indexOf("await stopAutoGreetPolling()") > runner.indexOf("await runRequest()"));
  assert.match(extractFunction("startAutoGreetPolling"), /setInterval\(pollAutoGreetStatus/);

  assert.doesNotMatch(appJs, /btnAutoGreetSkip|autoGreet\.skip/);
  assert.match(appJs, /btnAutoGreetStop\?\.addEventListener\("click", \(\) => requestAutoGreetStop\("stop"\)\)/);
  assert.doesNotMatch(indexHtml, /btn-auto-greet-skip/);
  const tag = indexHtml.match(/<button[^>]*id="btn-auto-greet-stop"[^>]*>/)[0];
  assert.equal(/\bdisabled\b/.test(tag), false, "#btn-auto-greet-stop must not start disabled");
  assert.match(indexHtml, /id="btn-auto-greet-stop"[^>]*title="[^"]*停止本轮自动首招呼[^"]*"[^>]*>停止本轮</);
  const busy = extractFunction("setWorkerBusy");
  assert.match(busy, /keepAutoGreetButtonsEnabled\(\)/);
  assert.doesNotMatch(busy, /btnAutoGreetStop[^\n]*disabled = false/);
});

test("4b. 运行态显示按钮；终态隐藏按钮并保留紧凑可关闭结果行直到下一轮", async () => {
  const ui = loadAutoGreetUi();
  const { els } = ui;

  ui.renderAutoGreetStatus({ running: true, stopped: false, logs: ["step 1", "<b>x</b>"] });
  assert.equal(els.autoGreetPanel.hidden, false);
  assert.equal(els.autoGreetHead.hidden, false);
  assert.equal(els.autoGreetResult.hidden, true);
  assert.equal(els.autoGreetLogs.hidden, false);
  assert.match(els.autoGreetStatus.textContent, /进行中/);
  assert.match(els.autoGreetLogs.innerHTML, /step 1/);
  assert.match(els.autoGreetLogs.innerHTML, /&lt;b&gt;x&lt;\/b&gt;/);
  assert.equal(els.btnAutoGreetStop.hidden, false);
  assert.equal(els.btnAutoGreetStop.disabled, false);

  // Running with stop requested: button disabled while stopping, still no stale terminal display.
  ui.renderAutoGreetStatus({ running: true, stopped: true, logs: ["step 1"] });
  assert.match(els.autoGreetStatus.textContent, /停止/);
  assert.equal(els.btnAutoGreetStop.disabled, true);

  const summary = {
    mode: "SINGLE",
    limit: 30,
    returned: 2,
    filtered: 1,
    kept: 1,
    inserted: 1,
    updated: 1,
    scrape: { scannedCards: 30, skippedExisting: 20, skippedPreFilter: 8, earlyStoppedKeywords: 0 },
    earlyStops: [],
    earlyStopKnown: true,
  };
  // Normal terminal with no newly inserted jobs: compact result row remains; buttons hidden.
  ui.renderAutoGreetStatus({
    running: false,
    stopped: false,
    sentCount: 0,
    zeroSendReason: "本轮没有新插入岗位，跳过首招呼",
    runSummary: summary,
    logs: ["本轮没有新插入岗位，跳过首招呼"],
  });
  assert.equal(els.autoGreetPanel.hidden, false);
  assert.equal(els.autoGreetPanel.classList.contains("is-result"), true);
  assert.equal(els.autoGreetHead.hidden, true);
  assert.equal(els.autoGreetLogs.hidden, true);
  assert.equal(els.autoGreetLogs.innerHTML, "");
  assert.equal(els.btnAutoGreetStop.hidden, true);
  assert.equal(els.btnAutoGreetStop.disabled, true);
  assert.equal(els.autoGreetResult.hidden, false);
  const resultText = els.autoGreetResultText.textContent;
  for (const expected of [
    /上限 30/, /采集返回 2/, /过滤 1/, /保留 1/, /新增 1/, /更新已有 1/,
    /实际招呼 0/, /零发送原因：本轮没有新插入岗位/,
    /实际浏览 30/, /跳过 已存 20 \/ 预筛 8/, /提前停止原因：未提前停止/,
  ]) assert.match(resultText, expected);
  assert.match(els.liveLogLatest.textContent, /没有新插入岗位/);
  assert.equal(ui.calls.toasts.length, 0);
  // Stale stop click after terminal is ignored.
  const apiCount = ui.calls.api.length;
  await ui.requestAutoGreetStop("stop");
  assert.equal(ui.calls.api.length, apiCount);

  // Close hides the result row; it stays dismissed until the next round starts.
  els.btnAutoGreetResultClose.click();
  assert.equal(els.autoGreetPanel.hidden, true);
  assert.equal(els.autoGreetResult.hidden, true);
  assert.equal(ui.getState().dismissed, true);

  // Same-round polling / terminal refresh after close must not resurrect the row.
  await ui.pollAutoGreetStatus();
  assert.equal(els.autoGreetPanel.hidden, true);
  assert.equal(els.autoGreetResult.hidden, true);
  ui.renderAutoGreetStatus({
    running: false,
    stopped: false,
    sentCount: 0,
    zeroSendReason: "本轮没有新插入岗位，跳过首招呼",
    runSummary: summary,
    logs: ["本轮没有新插入岗位，跳过首招呼"],
  });
  assert.equal(els.autoGreetPanel.hidden, true);
  assert.equal(els.autoGreetResult.hidden, true);
  assert.equal(ui.getState().dismissed, true);

  // Next round resets dismissed state, clears old result text and restores running controls.
  ui.renderAutoGreetStatus({ running: true, stopped: false, logs: ["下一轮开始"] });
  assert.equal(els.autoGreetPanel.hidden, false);
  assert.equal(els.autoGreetPanel.classList.contains("is-result"), false);
  assert.equal(els.autoGreetHead.hidden, false);
  assert.equal(els.autoGreetLogs.hidden, false);
  assert.equal(els.autoGreetResult.hidden, true);
  assert.equal(els.autoGreetResultText.textContent, "");
  assert.equal(els.btnAutoGreetStop.hidden, false);
  assert.equal(els.btnAutoGreetStop.disabled, false);
  assert.match(els.autoGreetLogs.innerHTML, /下一轮开始/);
  assert.equal(ui.getState().finalized, false);
  assert.equal(ui.getState().dismissed, false);
  // New round must not display the previous round's summary text.
  ui.renderAutoGreetStatus({ running: false, stopped: false, sentCount: 1, zeroSendReason: null, logs: [] });
  assert.doesNotMatch(els.autoGreetResultText.textContent, /上限 30/);
});

test("4b2. 结果行展示实际招呼、提前停止原因、未知字段不猜测，并能合并本轮响应", () => {
  const ui = loadAutoGreetUi();
  const { els } = ui;

  // Early stop reason + sent count > 0.
  ui.renderAutoGreetStatus({
    running: false,
    stopped: false,
    sentCount: 2,
    zeroSendReason: null,
    runSummary: {
      mode: "SINGLE",
      limit: 30,
      returned: 2,
      filtered: 0,
      kept: 2,
      inserted: 2,
      updated: 0,
      scrape: { scannedCards: 15, skippedExisting: 15, skippedPreFilter: 0, earlyStoppedKeywords: 1 },
      earlyStops: [{ keyword: "测试开发", knownStreak: 15, threshold: 15, scanned: 15 }],
      earlyStopKnown: true,
    },
  });
  const text = els.autoGreetResultText.textContent;
  assert.match(text, /实际招呼 2/);
  assert.match(text, /零发送原因：无（已发送）/);
  assert.match(text, /实际浏览 15/);
  assert.match(text, /跳过 已存 15 \/ 预筛 0/);
  assert.match(text, /关键词「测试开发」连续命中 15 个已知岗位（阈值 15，浏览 15 张）/);

  // Zero-send reason falls back to real logs when explicit status field is absent;
  // missing early-stop keyword falls back to the run keyword instead of "未知".
  const fallback = ui.formatRunResultLine(
    {
      mode: "SINGLE",
      keyword: "测试",
      limit: 30,
      returned: 1,
      filtered: 0,
      kept: 1,
      inserted: 0,
      updated: 1,
      scrape: { scannedCards: 23, skippedExisting: 22, skippedPreFilter: 0 },
      earlyStops: [{ keyword: "", knownStreak: 15, threshold: 15, scanned: 23 }],
      earlyStopKnown: true,
    },
    { sentCount: 0, zeroSendReason: null, logs: ["本轮没有新插入岗位，跳过首招呼"] },
  );
  assert.match(fallback, /零发送原因：本轮没有新插入岗位，跳过首招呼/);
  assert.match(fallback, /关键词「测试」连续命中 15 个已知岗位（阈值 15，浏览 23 张）/);
  assert.doesNotMatch(fallback, /关键词「未知」/);

  // Missing data stays Unknown, never fabricated zeros.
  const unknown = ui.formatRunResultLine({}, { sentCount: 0, zeroSendReason: null });
  assert.match(unknown, /上限 未知/);
  assert.match(unknown, /采集返回 未知/);
  assert.match(unknown, /过滤 未知/);
  assert.match(unknown, /保留 未知/);
  assert.match(unknown, /新增 未知/);
  assert.match(unknown, /更新已有 未知/);
  assert.match(unknown, /实际招呼 0/);
  assert.match(unknown, /零发送原因：未记录明确原因/);
  assert.doesNotMatch(unknown, /上限 0/);

  // Response runSummary is merged into the current rounded result row.
  ui.setLastResponse({ runSummary: {
    mode: "SINGLE", limit: 30, returned: 2, filtered: 1, kept: 1, inserted: 1, updated: 1,
    scrape: { scannedCards: 30, skippedExisting: 20, skippedPreFilter: 8, earlyStoppedKeywords: 0 },
    earlyStops: [], earlyStopKnown: true,
  } });
  assert.match(els.autoGreetResultText.textContent, /上限 30/);
  assert.match(els.autoGreetResultText.textContent, /采集返回 2/);
});

test("4e. runRequestWithAutoGreet 将本轮响应摘要与终态招呼统计合并到结果行", async () => {
  let statusCalls = 0;
  const ui = loadAutoGreetUi({
    apiImpl: async () => {
      statusCalls += 1;
      if (statusCalls === 1) return { running: true, stopped: false, logs: ["处理中"] };
      return {
        running: false,
        stopped: false,
        sentCount: 0,
        zeroSendReason: "本轮没有新插入岗位，跳过首招呼",
        logs: ["本轮没有新插入岗位，跳过首招呼"],
      };
    },
  });
  const res = await ui.runRequestWithAutoGreet(async () => ({
    runSummary: {
      mode: "SINGLE", limit: 30, returned: 2, filtered: 1, kept: 1, inserted: 1, updated: 1,
      scrape: { scannedCards: 30, skippedExisting: 20, skippedPreFilter: 8, earlyStoppedKeywords: 0 },
      earlyStops: [], earlyStopKnown: true,
    },
  }), true);
  assert.equal(res.runSummary.limit, 30);
  assert.equal(ui.els.autoGreetPanel.hidden, false);
  assert.equal(ui.els.autoGreetResult.hidden, false);
  assert.match(ui.els.autoGreetResultText.textContent, /上限 30/);
  assert.match(ui.els.autoGreetResultText.textContent, /采集返回 2/);
  assert.match(ui.els.autoGreetResultText.textContent, /实际招呼 0/);
  assert.match(ui.els.autoGreetResultText.textContent, /零发送原因：本轮没有新插入岗位/);
  assert.match(ui.els.autoGreetResultText.textContent, /跳过 已存 20 \/ 预筛 8/);
});

test("4c. 终态停止/异常保留真实异常反馈，下一轮重新显示并可操作", async () => {
  const ui = loadAutoGreetUi();
  const { els } = ui;

  // User stop terminal: cleanup + compact result row + friendly feedback, not error toast.
  ui.renderAutoGreetStatus({ running: false, stopped: true, sentCount: 0, zeroSendReason: "用户停止", logs: ["已停止，不再处理后续岗位"] });
  assert.equal(els.autoGreetPanel.hidden, false);
  assert.equal(els.autoGreetPanel.classList.contains("is-result"), true);
  assert.equal(els.autoGreetResult.hidden, false);
  assert.equal(els.btnAutoGreetStop.hidden, true);
  assert.match(els.liveLogLatest.textContent, /已停止本轮自动首招呼/);
  assert.equal(ui.calls.toasts.length, 0);

  // Next round can start cleanly after a stopped terminal.
  ui.renderAutoGreetStatus({ running: true, stopped: false, logs: ["新一轮开始"] });
  assert.equal(els.autoGreetPanel.hidden, false);
  assert.equal(els.autoGreetResult.hidden, true);
  assert.equal(ui.getState().finalized, false);

  // Backend logs a real failure while request itself resolved 200: keep understandable error feedback.
  ui.renderAutoGreetStatus({ running: false, stopped: false, sentCount: 0, zeroSendReason: "probe 超时", logs: ["开始处理岗位", "停止: probe 超时"] });
  assert.equal(els.autoGreetPanel.hidden, false);
  assert.equal(els.autoGreetResult.hidden, false);
  assert.match(els.autoGreetResultText.textContent, /零发送原因：probe 超时/);
  assert.match(els.liveLogLatest.textContent, /自动首招呼异常停止：probe 超时/);
  assert.equal(ui.calls.toasts.length, 1);
  assert.equal(ui.calls.toasts[0].opts.type, "error");

  // Next round starts clean: header/logs/stop restored, result hidden.
  ui.renderAutoGreetStatus({ running: true, stopped: false, logs: ["新一轮开始"] });
  assert.equal(els.autoGreetPanel.hidden, false);
  assert.equal(els.autoGreetHead.hidden, false);
  assert.equal(els.autoGreetLogs.hidden, false);
  assert.equal(els.autoGreetResult.hidden, true);
  assert.equal(els.btnAutoGreetStop.hidden, false);
  assert.equal(els.btnAutoGreetStop.disabled, false);
  assert.match(els.autoGreetLogs.innerHTML, /新一轮开始/);
  assert.equal(ui.getState().finalized, false);

  // Request rejection must still propagate to caller (real exception feedback); terminal result row remains.
  const failing = loadAutoGreetUi({ apiImpl: async () => ({ running: false, stopped: false, sentCount: 0, zeroSendReason: null, logs: [] }) });
  await assert.rejects(
    () => failing.runRequestWithAutoGreet(async () => { throw new Error("真实网络异常"); }, true),
    /真实网络异常/,
  );
  assert.equal(failing.els.autoGreetPanel.hidden, false);
  assert.equal(failing.els.autoGreetResult.hidden, false);
  assert.equal(failing.els.btnAutoGreetStop.hidden, true);
  assert.equal(failing.els.btnAutoGreetStop.disabled, true);
});

test("4d. 终态错误识别不会把正常跳过/结束日志误报成异常", () => {
  const ui = loadAutoGreetUi();
  assert.equal(ui.autoGreetTerminalFailure(["本轮没有新插入岗位，跳过首招呼"]), "");
  assert.equal(ui.autoGreetTerminalFailure(["已停止，不再处理后续岗位"]), "");
  assert.equal(ui.autoGreetTerminalFailure(["跳过岗位 9：重复或非目标 (DUPLICATE)", "本轮首招呼流程结束"]), "");
  assert.equal(ui.autoGreetTerminalFailure(["跳过岗位 12：生成招呼语失败（timeout），未发送", "岗位 id=13 首招呼 SENT"]), "");
  assert.equal(ui.autoGreetTerminalFailure(["开始处理", "停止: send 未确认发送(UNKNOWN)，已锁停"]), "send 未确认发送(UNKNOWN)，已锁停");
  assert.match(ui.autoGreetTerminalFailure(["检测到风控信号，写入 gate risk 并锁停"]), /风控信号/);
  assert.match(ui.autoGreetTerminalFailure(["搜索中断或入库结果不完整，已停发"]), /已停发/);
});

test("5. 新界面文案具备中英文词条且样式存在", () => {
  const keys = [
    "autoGreet.title",
    "autoGreet.stop",
    "autoGreet.stopTitle",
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
    "autoGreet.finishedHint",
    "autoGreet.noNewHint",
    "autoGreet.cancelledHint",
    "autoGreet.failedHint",
    "autoGreet.resultTitle",
    "autoGreet.resultCloseTitle",
    "autoGreet.resultCloseAria",
    "autoGreet.resultLimit",
    "autoGreet.resultReturned",
    "autoGreet.resultFiltered",
    "autoGreet.resultKept",
    "autoGreet.resultInserted",
    "autoGreet.resultUpdated",
    "autoGreet.resultSent",
    "autoGreet.resultZeroReason",
    "autoGreet.resultZeroNA",
    "autoGreet.resultZeroUnknown",
    "autoGreet.resultBrowsed",
    "autoGreet.resultSkipped",
    "autoGreet.resultEarlyReason",
    "autoGreet.resultEarlyStopped",
    "autoGreet.resultEarlyNone",
    "autoGreet.resultEarlyUnknown",
    "autoGreet.imageFirstLabel",
    "autoGreet.imageFirstOpt",
    "autoGreet.imageFirstFileTitle",
    "autoGreet.imageFirstMissing",
    "autoGreet.imageFirstNotUploaded",
    "autoGreet.imageFirstReady",
    "autoGreet.confirmTitleImageFirst",
    "autoGreet.confirmMessageImageFirst",
    "autoGreet.resultPartialPending",
    "deliv.badge.partialPending",
    "patrolReview.partialBoxTitle",
    "patrolReview.bucket.receiptPending",
    "patrolReview.metricReceiptPending",
    "patrolReview.receiptPendingNote",
  ];
  for (const key of keys) {
    assert.ok(i18nCore.includes(`"${key}"`), `missing i18n key ${key}`);
  }
  for (const cls of [".auto-greet-panel", ".auto-greet-opt", ".patrol-manual-search", ".auto-greet-image-first"]) {
    assert.ok(stylesCss.includes(cls), `missing style ${cls}`);
  }
});

test("6. 图片优先开关默认关、仅本轮、未上传禁用并提示、显示已上传文件名", () => {
  for (const id of ["patrol-image-first", "scrape-image-first"]) {
    const tagMatch = indexHtml.match(new RegExp(`<input[^>]*id="${id}"[^>]*>`));
    assert.ok(tagMatch, `missing checkbox #${id}`);
    assert.equal(/\bchecked\b/.test(tagMatch[0]), false, `#${id} must be off by default`);
    assert.equal(/\bdisabled\b/.test(tagMatch[0]), true, `#${id} must start disabled until uploaded`);
  }
  assert.match(indexHtml, /id="patrol-image-first-wrap"/);
  assert.match(indexHtml, /id="scrape-image-first-wrap"/);
  assert.match(indexHtml, /data-i18n="autoGreet\.imageFirstLabel"/);
  for (const key of ["patrol-image-first-note", "scrape-image-first-note"]) {
    assert.match(indexHtml, new RegExp(`id="${key}"`));
  }
  assert.doesNotMatch(appJs, /localStorage[^\n]*(?:imageFirst|ImageFirst|patrol-image-first|scrape-image-first)/);
  assert.doesNotMatch(appJs, /(?:patrolImageFirst|scrapeImageFirst)[^\n]*(?:localStorage|saveSettings|api\("\/api\/settings)/);

  const uploaded = loadAutoGreetUi({ stateData: { resume_image: { exists: true, filename: "虚构候选人_测试简历.pdf" } } });
  uploaded.syncAutoGreetUi();
  assert.equal(uploaded.els.patrolImageFirst.disabled, false);
  assert.equal(uploaded.els.scrapeImageFirst.disabled, false);
  assert.equal(uploaded.els.patrolImageFirstNote.textContent, "虚构候选人_测试简历.pdf");
  assert.equal(uploaded.els.scrapeImageFirstNote.textContent, "虚构候选人_测试简历.pdf");
  assert.match(uploaded.els.patrolImageFirstWrap.title, /虚构候选人_测试简历\.pdf/);

  // Image-first is bound to the one-time greet toggle: both must be on; turning greet off clears it.
  uploaded.els.patrolImageFirst.checked = true;
  uploaded.els.patrolAutoGreet.checked = false;
  uploaded.syncAutoGreetUi();
  assert.equal(uploaded.els.patrolImageFirst.checked, false, "image-first cannot stay on without this-run greet");
  uploaded.els.patrolAutoGreet.checked = false;
  uploaded.els.patrolImageFirst.checked = true;
  uploaded.els.patrolImageFirst.change();
  assert.equal(uploaded.els.patrolAutoGreet.checked, true, "selecting image-first binds this-run greet consent");
  assert.equal(uploaded.els.patrolImageFirst.checked, true);
  uploaded.syncAutoGreetUi();
  assert.equal(uploaded.els.patrolImageFirstWrap.classList.contains("is-on"), true);
  uploaded.resetAutoGreetConsent("patrol");
  assert.equal(uploaded.els.patrolAutoGreet.checked, false);
  assert.equal(uploaded.els.patrolImageFirst.checked, false);

  const missing = loadAutoGreetUi({ stateData: { resume_image: { exists: false } } });
  missing.els.patrolAutoGreet.checked = true;
  missing.els.patrolImageFirst.checked = true;
  missing.syncAutoGreetUi();
  assert.equal(missing.els.patrolImageFirst.disabled, true);
  assert.equal(missing.els.patrolImageFirst.checked, false);
  assert.equal(missing.els.patrolImageFirstNote.textContent, "未上传");
  assert.match(missing.els.patrolImageFirstWrap.title, /未上传图片简历/);
  missing.els.patrolImageFirstWrap.click();
  assert.equal(missing.calls.toasts.length, 1);
  assert.match(missing.calls.toasts[0].msg, /我的简历/);
});

test("7. 图片优先绑定本轮首招呼授权确认；取消/异常均复位且不持久化", async () => {
  const src = extractFunction("confirmAutoGreetOnce");
  async function run({ autoChecked = true, imageChecked = true, imageDisabled = false, confirmResult = true, confirmThrows = false, filename = "虚构简历.pdf" } = {}) {
    const calls = [];
    const checkbox = { checked: autoChecked, closest: () => null };
    const imageCheckbox = { checked: imageChecked, disabled: imageDisabled };
    const els = { patrolAutoGreet: checkbox, patrolImageFirst: imageCheckbox, scrapeAutoGreet: { checked: false }, scrapeImageFirst: { checked: false } };
    const ctx = {
      els,
      state: { data: { resume_image: { exists: true, filename } } },
      checkbox,
      t: (_key, zh, vars) => String(zh).replace(/\{(\w+)\}/g, (_m, k) => String(vars?.[k] ?? "")),
      appConfirm: async (message, opts) => {
        calls.push({ message, opts });
        if (confirmThrows) throw new Error("confirm failed");
        return confirmResult;
      },
    };
    const fn = vm.runInNewContext(`(${src})`, ctx);
    let result = null;
    let err = null;
    try { result = await fn(checkbox); } catch (e) { err = e; }
    return { result: result ? { ...result } : null, err, calls, checkbox, imageCheckbox };
  }

  const picked = await run();
  assert.equal(picked.result.proceed, true);
  assert.equal(picked.result.autoGreet, true);
  assert.equal(picked.result.imageFirst, true);
  assert.equal(picked.checkbox.checked, false);
  assert.equal(picked.imageCheckbox.checked, false);
  assert.equal(picked.calls.length, 1);
  assert.equal(picked.calls[0].opts.danger, true);
  assert.match(picked.calls[0].message, /先发已上传图片简历「虚构简历\.pdf」再发文字首招呼/);
  assert.match(picked.calls[0].opts.title, /先发图片/);

  const plain = await run({ imageChecked: false });
  assert.equal(plain.result.imageFirst, false);
  assert.equal(plain.result.autoGreet, true);
  assert.doesNotMatch(plain.calls[0].message, /先发已上传图片简历/);
  assert.match(plain.calls[0].message, /不附简历/);

  const disabledImg = await run({ imageChecked: true, imageDisabled: true });
  assert.equal(disabledImg.result.imageFirst, false);

  const cancelled = await run({ confirmResult: false });
  assert.equal(cancelled.result.proceed, false);
  assert.equal(cancelled.result.autoGreet, false);
  assert.equal(cancelled.result.imageFirst, false);
  assert.equal(cancelled.checkbox.checked, false);
  assert.equal(cancelled.imageCheckbox.checked, false);

  const failed = await run({ confirmThrows: true });
  assert.match(String(failed.err?.message), /confirm failed/);
  assert.equal(failed.checkbox.checked, false);
  assert.equal(failed.imageCheckbox.checked, false);
});

test("8. 仅本轮同时明确开启首招呼与图片优先后，请求顶层携带 autoGreetImageFirst:true", () => {
  const occurrences = appJs.match(/autoGreetImageFirst/g) || [];
  assert.equal(occurrences.length, 2, "only patrol and quick-scrape requests may reference autoGreetImageFirst");
  const patrolBlock = appJs.slice(appJs.indexOf('api("/api/jobs/patrol"') - 160, appJs.indexOf('api("/api/jobs/patrol"') + 620);
  const scrapeBlock = appJs.slice(appJs.indexOf('api("/api/jobs/scrape"') - 160, appJs.indexOf('api("/api/jobs/scrape"') + 580);
  for (const block of [patrolBlock, scrapeBlock]) {
    assert.match(block, /\.\.\.\(consent\.autoGreet && consent\.imageFirst \? \{ autoGreetImageFirst: true \} : \{\}\)/);
  }
});

test("9. 部分送达待核展示在运行结果中，不影响普通结果", () => {
  const ui = loadAutoGreetUi();
  const partial = ui.formatRunResultLine(
    { limit: 5, returned: 1, filtered: 0, kept: 1, inserted: 1, updated: 0 },
    { sentCount: 0, status: "UNKNOWN", textSent: false, imageSent: true, imageStatus: "SENT", zeroSendReason: "send 未确认发送", logs: ["send 未确认发送(UNKNOWN)，已锁停"] },
  );
  assert.match(partial, /部分送达待核/);
  assert.match(partial, /人工核对/);
  assert.match(partial, /勿重复发送/);
  const fromLog = ui.formatRunResultLine({}, { sentCount: 0, logs: ["图片已送达但文字未确认，部分送达待核"] });
  assert.match(fromLog, /部分送达待核/);
  const normal = ui.formatRunResultLine({}, { sentCount: 1, zeroSendReason: null, logs: ["首招呼 SENT"] });
  assert.doesNotMatch(normal, /部分送达待核/);
});

test("10. 未观测到 running:true 前的 running:false 不终结面板/定时器/停止按钮，终态合并真实计数与日志", async () => {
  const statuses = [
    { running: false, stopped: false, sentCount: 0, zeroSendReason: "上一轮旧结果", logs: ["上一轮日志"] },
    { running: true, stopped: false, sentCount: 0, zeroSendReason: null, logs: ["本轮开始"] },
    { running: false, stopped: false, sentCount: 3, zeroSendReason: null, logs: ["岗位 1 SENT", "岗位 2 SENT", "岗位 3 SENT"] },
  ];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const ui = loadAutoGreetUi({
    apiImpl: async () => statuses.shift() || { running: false, stopped: false, sentCount: 3, logs: ["岗位 1 SENT", "岗位 2 SENT", "岗位 3 SENT"] },
  });
  const pending = ui.runRequestWithAutoGreet(async () => {
    await gate;
    return { runSummary: { mode: "SINGLE", limit: 20, returned: 3, filtered: 0, kept: 3, inserted: 3, updated: 0 } };
  }, true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  // Stale previous-round running:false was ignored: still running, timer alive, stop button visible.
  assert.equal(ui.getState().finalized, false);
  assert.equal(ui.getState().timer, 9001);
  assert.equal(ui.els.btnAutoGreetStop.hidden, false);
  assert.equal(ui.els.btnAutoGreetStop.disabled, false);
  assert.equal(ui.els.autoGreetPanel.hidden, false);
  assert.doesNotMatch(ui.els.autoGreetLogs.innerHTML, /上一轮日志/);

  await ui.pollAutoGreetStatus(); // observes running:true for this round
  assert.match(ui.els.autoGreetLogs.innerHTML, /本轮开始/);
  assert.equal(ui.getState().finalized, false);

  release();
  const res = await pending;
  assert.equal(res.runSummary.limit, 20);
  assert.equal(ui.getState().finalized, true);
  assert.equal(ui.getState().timer, null);
  assert.equal(ui.els.btnAutoGreetStop.hidden, true);
  assert.equal(ui.els.autoGreetResult.hidden, false);
  assert.match(ui.els.autoGreetResultText.textContent, /实际招呼 3/);
  assert.match(ui.els.autoGreetResultText.textContent, /上限 20/);
});

test("11. 终态缺字段时保留/合并真实 sentCount、zeroSendReason 与 logs", () => {
  const ui = loadAutoGreetUi();
  ui.renderAutoGreetStatus({ running: true, stopped: false, sentCount: 2, logs: ["岗位 1 SENT", "岗位 2 SENT"] });
  ui.renderAutoGreetStatus({ running: false, stopped: false });
  assert.equal(ui.els.autoGreetPanel.classList.contains("is-result"), true);
  assert.match(ui.els.autoGreetResultText.textContent, /实际招呼 2/);
  assert.deepEqual(ui.getLastStatus().logs, ["岗位 1 SENT", "岗位 2 SENT"]);

  const zero = loadAutoGreetUi();
  zero.renderAutoGreetStatus({ running: true, stopped: false, sentCount: 0, logs: ["开始处理"] });
  zero.renderAutoGreetStatus({
    running: false,
    stopped: false,
    sentCount: 0,
    zeroSendReason: "显式零发送原因",
    logs: ["跳过岗位 1：重复或非目标 (DUPLICATE)", "本轮首招呼流程结束"],
  });
  assert.match(zero.els.autoGreetResultText.textContent, /零发送原因：显式零发送原因/);
  assert.doesNotMatch(zero.els.autoGreetResultText.textContent, /异常停止/);
});

test("13. 可选 autoGreetMax 仅在勾选本轮首招呼时生效并透传巡检/快采请求", async () => {
  assert.match(appJs, /\.\.\.\(consent\.autoGreet && consent\.autoGreetMax \? \{ autoGreetMax: consent\.autoGreetMax \} : \{\}\)/);
  assert.equal((appJs.match(/consent\.autoGreet && consent\.autoGreetMax \? \{ autoGreetMax: consent\.autoGreetMax \}/g) || []).length, 2);
  assert.match(indexHtml, /id="patrol-auto-greet-max"[^>]*min="1"[^>]*max="50"/);
  assert.match(indexHtml, /id="scrape-auto-greet-max"[^>]*min="1"[^>]*max="50"/);

  const ui = loadAutoGreetUi();
  ui.els.patrolAutoGreetMax.value = "20";
  assert.equal(ui.autoGreetMaxFor(ui.els.patrolAutoGreet), null, "unchecked consent must ignore max");
  ui.els.patrolAutoGreet.checked = true;
  assert.equal(ui.autoGreetMaxFor(ui.els.patrolAutoGreet), 20);
  ui.els.patrolAutoGreetMax.value = "99";
  assert.equal(ui.autoGreetMaxFor(ui.els.patrolAutoGreet), 50);
  ui.els.patrolAutoGreetMax.value = "";
  assert.equal(ui.autoGreetMaxFor(ui.els.patrolAutoGreet), null);

  ui.els.patrolAutoGreet.checked = true;
  ui.els.patrolAutoGreetMax.value = "20";
  const consent = await ui.confirmAutoGreetOnce(ui.els.patrolAutoGreet);
  assert.equal(consent.proceed, true);
  assert.equal(consent.autoGreet, true);
  assert.equal(consent.autoGreetMax, 20);
  assert.equal(ui.els.patrolAutoGreet.checked, false);
  assert.equal(ui.els.patrolAutoGreetMax.value, "");
});

test("12. 状态接口 404 时明确提示旧 Node 服务不支持自动首招呼", async () => {
  const ui = loadAutoGreetUi({
    apiImpl: async () => { throw new Error("请求失败 (404)"); },
  });
  const res = await ui.runRequestWithAutoGreet(async () => ({ ok: true, runSummary: { limit: 10 } }), true);
  assert.equal(res.ok, true);
  assert.ok(ui.calls.toasts.length >= 1);
  assert.match(ui.calls.toasts[0].msg, /旧 Node 服务不支持自动首招呼/);
  assert.match(ui.els.liveLogLatest.textContent, /旧 Node 服务不支持自动首招呼/);
  assert.equal(ui.calls.toasts.filter((t) => /旧 Node 服务不支持自动首招呼/.test(t.msg)).length, 1);
  assert.equal(ui.els.btnAutoGreetStop.hidden, true);
});
