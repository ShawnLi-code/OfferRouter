import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import { normalizePatrolLogLine } from "../src/patrol-log.mjs";
import { buildPatrolReviewModel, renderPatrolReviewHtml } from "../public/patrol-review.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const bossScript = fs.readFileSync(path.join(ROOT, "src-tauri/ego_scripts/scrape_boss.js"), "utf8");
const appJs = fs.readFileSync(path.join(ROOT, "public/app.js"), "utf8");

async function runBossEarlyStopSimulation() {
  const logs = [];
  const errors = [];
  const warns = [];
  const existingIds = Array.from({ length: 15 }, (_, i) => `known-${i + 1}`);
  const card = (id) => ({
    __vue__: {
      data: {
        encryptJobId: id,
        jobName: `虚构岗位${id}`,
        brandName: "虚构公司",
        salaryDesc: "15-25K",
        jobExperience: "3-5年",
        cityName: "深圳",
        outland: false,
      },
    },
    querySelector: () => ({ innerText: "", getAttribute: () => "" }),
    scrollIntoView() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
  });
  const cards = existingIds.map(card);
  const noop = async () => {};
  const page = {
    goto: noop,
    waitForSelector: noop,
    waitForLoadState: noop,
    waitForTimeout: noop,
    reload: noop,
    url: async () => "https://example.invalid/web/geek/job",
    mouse: { move: noop, click: noop, wheel: noop },
    evaluate: async (fn, arg) => fn(arg),
  };
  const document = {
    body: { innerText: "" },
    querySelectorAll: (selector) => (selector === ".job-card-wrap" ? cards : []),
    querySelector: () => null,
  };
  const task = {
    pages: async () => [page],
    adopt: async () => page,
    tabs: async () => [{ page }],
    finish: noop,
    handOff: noop,
  };
  const sandbox = {
    __ARGS__: {
      profileId: "Profile 1",
      searches: [{ keyword: "测试开发", searchUrl: "https://example.invalid/web/geek/job" }],
      existingIds,
      skipExisting: true,
      safeMax: 10,
      earlyStopKnownStreak: 15,
      maxClickBudget: 32,
      safeMinDelay: 1,
      safeMaxDelay: 1,
      minHrActive: "all",
    },
    location: { href: "https://example.invalid/web/geek/job", pathname: "/web/geek/job" },
    document,
    taskSpace: async () => task,
    console: {
      log: (line) => logs.push(String(line)),
      error: (line) => errors.push(String(line)),
      warn: (line) => warns.push(String(line)),
    },
  };
  await vm.runInNewContext(`(async () => {\n${bossScript}\n})()`, sandbox);
  const resultLine = logs.find((line) => line.startsWith("RESULT_JSON:"));
  const infoLines = logs
    .filter((line) => line.startsWith("PATROL_INFO:"))
    .map((line) => JSON.parse(line.slice("PATROL_INFO:".length)));
  return {
    logs,
    errors,
    warns,
    infoLines,
    result: resultLine ? JSON.parse(resultLine.slice("RESULT_JSON:".length)) : null,
  };
}

test("隔离模拟：Boss 连续命中 15 个已知岗位正常提前切词，输出普通信息而非错误", async () => {
  const sim = await runBossEarlyStopSimulation();
  assert.ok(sim.result, "scrape_boss.js must emit RESULT_JSON");
  assert.equal(sim.errors.some((line) => line.includes("EARLY_STOP") || line.includes("提前切词")), false);
  assert.equal(sim.warns.length, 0);
  assert.equal(sim.infoLines.length, 1);
  assert.equal(sim.infoLines[0].code, "EARLY_STOP");
  assert.equal(sim.infoLines[0].level, "info");
  assert.equal(sim.infoLines[0].keyword, "测试开发");
  assert.equal(sim.infoLines[0].knownStreak, 15);
  assert.equal(sim.infoLines[0].threshold, 15);
  assert.match(sim.infoLines[0].message, /连续命中 15 个已知岗位/);
  assert.match(sim.infoLines[0].message, /提前切词/);

  const stat = sim.result.keywordStats[0];
  assert.equal(sim.result.status, "OK");
  assert.equal(sim.result.jobs.length, 0);
  assert.equal(stat.keyword, "测试开发");
  assert.equal(stat.scanned, 15);
  assert.equal(stat.collected, 0);
  assert.equal(stat.earlyStopped, true);
  assert.equal(stat.earlyStopKnownStreak, 15);
  assert.equal(stat.earlyStopThreshold, 15);
  assert.equal(stat.stopReason, "early_stop_known_streak");
  assert.equal(stat.skippedExisting, 15);
  assert.equal(stat.skippedPreFilter, 0);
  assert.equal(sim.result.stats.earlyStoppedKeywords, 1);
});

test("隔离模拟：BOSS 单采30张仅返回2张时记录实际浏览、跳过数与停止原因", async () => {
  const logs = [];
  const errors = [];
  const existingIds = Array.from({ length: 10 }, (_, i) => `known-${i + 1}`);
  const makeCard = (id, jobName, brandName) => ({
    __vue__: {
      data: {
        encryptJobId: id,
        jobName,
        brandName,
        salaryDesc: "15-25K",
        jobExperience: "3-5年",
        cityName: "深圳",
        outland: false,
      },
    },
    querySelector: () => ({ innerText: "", getAttribute: () => "" }),
    scrollIntoView() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
  });
  const cards = [
    ...existingIds.map((id) => makeCard(id, "已知岗位", "已知公司")),
    ...Array.from({ length: 18 }, (_, i) => makeCard(`filtered-${i + 1}`, "软件测试实习生", "筛选公司")),
    makeCard("new-1", "测试开发工程师", "虚构公司甲"),
    makeCard("new-2", "自动化测试工程师", "虚构公司乙"),
  ];
  const noop = async () => {};
  const page = {
    goto: noop,
    waitForSelector: noop,
    waitForLoadState: noop,
    waitForTimeout: noop,
    waitForFunction: noop,
    reload: noop,
    url: async () => "https://example.invalid/web/geek/job",
    mouse: { move: noop, click: noop, wheel: noop },
    evaluate: async (fn, arg) => {
      const src = String(fn);
      if (src.includes("verify-slider")) return false;
      if (src.includes('document.querySelectorAll(".job-card-wrap").length') && !src.includes("scrollIntoView")) {
        return cards.length;
      }
      if (src.includes("postDescription")) {
        const meta = cards[arg]?.__vue__?.data || {};
        return {
          external_id: meta.encryptJobId,
          job_title: meta.jobName,
          company_name: meta.brandName,
          city: meta.cityName,
          salary_range: meta.salaryDesc,
          experience_req: meta.jobExperience,
          recruiter_active: "在线",
          jd_text: "负责软件测试、接口自动化测试。",
          job_url: `https://www.zhipin.com/job_detail/${meta.encryptJobId}.html`,
        };
      }
      if (src.includes("scrollIntoView") && src.includes("getBoundingClientRect")) {
        return { x: 10, y: 10, expectedEncryptId: cards[arg]?.__vue__?.data?.encryptJobId || "" };
      }
      if (src.includes("scrollIntoView")) return undefined;
      if (src.includes("encryptJobId") && src.includes("jobExperience")) {
        const el = cards[arg];
        if (!el) return null;
        return { ...el.__vue__.data, daysPerWeekDesc: "", encryptId: el.__vue__.data.encryptJobId };
      }
      return undefined;
    },
  };
  const document = {
    querySelectorAll: (selector) => (selector === ".job-card-wrap" ? cards : []),
    querySelector: () => null,
  };
  const task = { pages: async () => [page], adopt: async () => page, tabs: async () => [{ page }], finish: noop, handOff: noop };
  const sandbox = {
    __ARGS__: {
      profileId: "Profile 1",
      searches: [{ keyword: "测试开发", searchUrl: "https://example.invalid/web/geek/job" }],
      existingIds,
      skipExisting: true,
      safeMax: 30,
      earlyStopKnownStreak: 15,
      maxClickBudget: 35,
      safeMinDelay: 1,
      safeMaxDelay: 1,
      minHrActive: "all",
    },
    location: { href: "https://example.invalid/web/geek/job", pathname: "/web/geek/job" },
    document,
    taskSpace: async () => task,
    console: {
      log: (line) => logs.push(String(line)),
      error: (line) => errors.push(String(line)),
      warn: noop,
    },
  };
  await vm.runInNewContext(`(async () => {\n${bossScript}\n})()`, sandbox);
  const resultLine = logs.find((line) => line.startsWith("RESULT_JSON:"));
  assert.ok(resultLine);
  const result = JSON.parse(resultLine.slice("RESULT_JSON:".length));
  assert.equal(result.status, "OK");
  assert.equal(result.jobs.length, 2);
  assert.equal(result.stats.scannedCards, 31);
  assert.equal(result.stats.skippedExisting, 10);
  assert.equal(result.stats.skippedPreFilter, 18);
  assert.equal(result.stats.earlyStoppedKeywords, 0);
  const stat = result.keywordStats[0];
  assert.equal(stat.scanned, 31);
  assert.equal(stat.collected, 2);
  assert.equal(stat.skippedExisting, 10);
  assert.equal(stat.skippedPreFilter, 18);
  assert.equal(stat.earlyStopped, false);
  assert.equal(stat.stopReason, "card_list_exhausted");
});

test("日志归一化：PATROL_INFO 与旧版 [error] [EARLY_STOP] 都归普通 info，不再带错误等级", () => {
  const line = "PATROL_INFO:" + JSON.stringify({
    code: "EARLY_STOP",
    level: "info",
    keyword: "测试开发",
    knownStreak: 15,
    threshold: 15,
    message: "关键词「测试开发」连续命中 15 个已知岗位，提前切词（正常去重）",
  });
  const parsed = normalizePatrolLogLine(line, "info");
  assert.equal(parsed.level, "info");
  assert.equal(parsed.message, "关键词「测试开发」连续命中 15 个已知岗位，提前切词（正常去重）");
  assert.equal(parsed.meta.code, "EARLY_STOP");
  assert.equal(parsed.meta.keyword, "测试开发");

  const legacy = normalizePatrolLogLine(
    "[error] [EARLY_STOP] 关键词「测试开发」连续命中 15 个已知岗位，提前切词",
    "error",
  );
  assert.equal(legacy.level, "info");
  assert.equal(legacy.message, "关键词「测试开发」连续命中 15 个已知岗位，提前切词");
  assert.equal(legacy.meta.code, "EARLY_STOP");
});

function loadRealHandleServerEvent() {
  const match = appJs.match(/(?:async\s+)?function\s+handleServerEvent\b[\s\S]*?\r?\n\}/);
  assert.ok(match, "missing handleServerEvent in public/app.js");
  const calls = { refreshState: 0, setWorkerBusy: 0, showVerifyBanner: [] };
  const els = {
    liveLogLatest: { textContent: "" },
    updateProgress: { value: 0 },
    updateProgressLabel: { textContent: "" },
  };
  const context = {
    els,
    t: (_key, fallback) => fallback,
    refreshState: () => { calls.refreshState += 1; },
    setWorkerBusy: () => { calls.setWorkerBusy += 1; },
    showVerifyBanner: (p) => { calls.showVerifyBanner.push(p); },
  };
  const handleServerEvent = vm.runInNewContext(`(${match[0]})`, context);
  return { handleServerEvent, els, calls };
}

test("首页右上角不再展示任何原始巡检日志（不限标签）", () => {
  const { handleServerEvent, els } = loadRealHandleServerEvent();
  els.liveLogLatest.textContent = "用户操作提示：已保存设置";
  for (const payload of [
    { message: "[error] [EARLY_STOP] 关键词「测试开发」连续命中 15 个已知岗位，提前切词", level: "error" },
    { message: "PATROL_INFO:{\"code\":\"EARLY_STOP\",\"level\":\"info\",\"message\":\"关键词「测试开发」连续命中 15 个已知岗位，提前切词\"}", level: "info" },
    { message: "[PATROL 1/3] 切换关键词「测试开发」...", level: "info" },
    { message: "[SCRAPED 1] (测试开发 1/10) 虚构公司 | 测试工程师 | 15-25K", level: "info" },
    { message: "[COOLDOWN] 已连续点看 12 个新详情，分段休眠 18s 防风控...", level: "info" },
    { message: "[SKIP INACTIVE] 虚构公司 | 测试工程师（HR状态：离线）", level: "info" },
    { message: "  result_json: {\"ok\":true}", level: "info" },
    { message: '[211 "official-contact-1798014954193" closed]', level: "info" },
    { message: "巡检进度 [1/3]：使用 Profile 1 增量扫描「测试开发」...", level: "info" },
    { message: "普通日志", level: "info" },
    { message: "✅ 增量采集完成：翻扫 30 张，新采 0 条。", level: "info" },
    // Normal stderr/progress wrapped with [error] or level=error must stay ordinary info.
    { message: "[error] [PATROL 1/1] 切换关键词「测试」...", level: "error" },
    { message: "[error] [SCRAPED 1] (测试 1/30) 虚构公司 | 测试工程师 | 15-25K", level: "error" },
    { message: "[error] [COOLDOWN] 已连续点看 12 个新详情，分段休眠 18s 防风控...", level: "error" },
    { message: "[error] [SKIP INACTIVE] 虚构公司 | 测试工程师（HR状态：离线）", level: "error" },
    { message: '[error] PATROL_PROGRESS:{"step":1,"total":1,"keyword":"测试","savedCount":0}', level: "error" },
    { message: 'PATROL_INFO:{"code":"EARLY_STOP","level":"info","message":"关键词「测试」连续命中 15 个已知岗位，提前切词（正常去重）"}', level: "error" },
    { message: "普通日志", level: "error" },
    { message: "进度 3/10", level: "warn" },
  ]) {
    handleServerEvent("log", payload);
    assert.equal(els.liveLogLatest.textContent, "用户操作提示：已保存设置", `raw log must not overwrite hint: ${payload.message} (${payload.level})`);
  }
});

test("真正故障与安全验证仍给出可理解提示，且不回显原始日志标签", () => {
  const { handleServerEvent, els } = loadRealHandleServerEvent();
  const cases = [
    [
      { message: "⏰ 【boss】巡检达到超时上限，已保存当前已采集到的岗位", level: "warn" },
      /巡检达到时间上限.*巡检记录/,
    ],
    [
      { message: "【boss】巡检采集失败: ego-browser exited with code 1", level: "warn" },
      /巡检未正常完成.*巡检记录/,
    ],
    [
      { message: "verification required: captcha", level: "warn" },
      /安全验证/,
    ],
    [
      { message: "[error] verification required: captcha", level: "error" },
      /安全验证/,
    ],
    [
      { message: "[error] 巡检采集失败: ego-browser exited with code 1", level: "error" },
      /巡检未正常完成.*巡检记录/,
    ],
    [
      { message: "错误：连接超时", level: "error" },
      /后台任务异常.*巡检记录/,
    ],
  ];
  for (const [payload, pattern] of cases) {
    els.liveLogLatest.textContent = "";
    handleServerEvent("log", payload);
    assert.match(els.liveLogLatest.textContent, pattern, `should show understandable failure for ${payload.message}`);
    assert.doesNotMatch(els.liveLogLatest.textContent, /\[error\]|\[EARLY_STOP\]|\[PATROL|巡检采集失败:|exited with code/);
  }
});

test("巡检记录 UI：持久化的 early_stopped 在批次汇总显示为正常提前切词信息", () => {
  const model = buildPatrolReviewModel({
    patrol_runs: [{
      id: 21,
      run_date: "2026-12-24",
      mode: "PATROL",
      profiles: ["Profile 1"],
      keywords: ["测试开发", "自动化测试"],
      planned_quota: 20,
      scanned_count: 0,
      new_count: 0,
      kept_count: 0,
      filtered_count: 0,
      status: "OK",
      summary: "巡检 2 词 · 扫描 0 · 精选 0 · 过滤 0",
      details: [
        {
          keyword: "测试开发",
          kept: 0,
          early_stopped: true,
          early_stop_scanned: 15,
          early_stop_known_streak: 15,
          early_stop_threshold: 15,
        },
        { keyword: "自动化测试", kept: 0 },
      ],
      started_at: "2026-12-24T08:00:00.000Z",
      finished_at: "2026-12-24T08:05:00.000Z",
    }],
    jobs: [],
    logs: [],
  });
  const batch = model.batches.find((item) => item.id === "run-21");
  assert.ok(batch);
  assert.deepEqual(batch.earlyStops.map((item) => item.keyword), ["测试开发"]);
  assert.equal(batch.earlyStops[0].knownStreak, 15);
  const html = renderPatrolReviewHtml(
    { batches: model.batches },
    { activeBatch: batch, status: "all", search: "", expandedJobId: null },
    { t: (_key, zh) => zh },
  );
  assert.match(html, /pr-batch-note/);
  assert.match(html, /正常提前切词 1 词：测试开发/);
  assert.match(html, /非故障/);
  assert.doesNotMatch(html, /\[EARLY_STOP\]|\[error\]/);
});

test("巡检记录保留本轮结果摘要可查（含实际招呼与零发送原因）", () => {
  const summary = "上限 30 · 采集返回 2 · 过滤 1 · 保留 1 · 新增 1 · 更新已有 1 · 实际招呼 0 · 零发送原因：本轮没有新插入岗位，跳过首招呼 · 实际浏览 30 · 跳过 已存 20 / 预筛 8 · 提前停止原因：未提前停止";
  const model = buildPatrolReviewModel({
    patrol_runs: [{
      id: 22,
      run_date: "2026-12-24",
      mode: "SINGLE",
      profiles: ["Profile 1"],
      keywords: ["测试开发"],
      planned_quota: 30,
      scanned_count: 2,
      new_count: 1,
      kept_count: 1,
      filtered_count: 1,
      status: "OK",
      summary,
      details: [{ keyword: "测试开发", kept: 1, new_count: 1, updated_count: 1 }],
      started_at: "2026-12-24T09:00:00.000Z",
      finished_at: "2026-12-24T09:05:00.000Z",
    }],
    jobs: [],
    logs: [],
  });
  const batch = model.batches.find((item) => item.id === "run-22");
  assert.equal(batch.summary, summary);
  const html = renderPatrolReviewHtml(
    { batches: model.batches },
    { activeBatch: batch, status: "all", search: "", expandedJobId: null },
    { t: (_key, zh) => zh },
  );
  assert.match(html, /class="pr-batch-result"/);
  assert.match(html, /实际招呼 0/);
  assert.match(html, /零发送原因：本轮没有新插入岗位，跳过首招呼/);
  assert.match(html, /采集返回 2/);
});

test("历史巡检摘要关键词空白可从摘要/详情回填，不修改历史库", () => {
  const model = buildPatrolReviewModel({
    patrol_runs: [{
      id: 23,
      run_date: "2026-12-24",
      mode: "SINGLE",
      profiles: ["Profile 1"],
      keywords: [],
      planned_quota: 30,
      scanned_count: 2,
      new_count: 0,
      kept_count: 1,
      filtered_count: 1,
      status: "OK",
      summary: "单词采集「测试」(Profile 1) 扫描 2 条 · 提前停止原因：关键词「」连续命中 15 个已知岗位（阈值 15，浏览 23 张）",
      details: [],
      started_at: "2026-12-24T11:17:00.000Z",
      finished_at: "2026-12-24T11:18:00.000Z",
    }],
    jobs: [],
    logs: [],
  });
  const batch = model.batches.find((item) => item.id === "run-23");
  assert.deepEqual(batch.keywords, ["测试"]);
  const html = renderPatrolReviewHtml(
    { batches: model.batches },
    { activeBatch: batch, status: "all", search: "", expandedJobId: null },
    { t: (_key, zh) => zh },
  );
  assert.match(html, /关键词「测试」连续命中 15 个已知岗位/);
  assert.doesNotMatch(html, /关键词「」/);
  assert.match(html, /pr-kw-chip[^>]*>测试</);
});

test("隔离数据库：patrol_runs.details_json 可查询 early_stopped 信息", async () => {
  const dir = fs.mkdtempSync(path.join(process.env.TEMP || process.env.TMP || __dirname, "or-early-stop-"));
  const previousData = process.env.OFFERROUTER_DATA_DIR;
  const previousDb = process.env.ROUTER_DB_PATH;
  process.env.OFFERROUTER_DATA_DIR = dir;
  process.env.ROUTER_DB_PATH = path.join(dir, "router.db");
  try {
    const { db, recordPatrolRun, listPatrolRuns } = await import(`../src/db.mjs?isolated=${Date.now()}`);
    const rec = recordPatrolRun({
      run_date: "2026-12-24",
      mode: "PATROL",
      profiles: ["Profile 1"],
      keywords: ["测试开发"],
      planned_quota: 10,
      details: [{
        keyword: "测试开发",
        kept: 0,
        early_stopped: true,
        early_stop_known_streak: 15,
        early_stop_threshold: 15,
      }],
    });
    const loaded = listPatrolRuns(5).find((row) => row.id === rec.id);
    assert.ok(loaded);
    assert.equal(loaded.details[0].early_stopped, true);
    assert.equal(loaded.details[0].early_stop_known_streak, 15);
    assert.equal(loaded.details[0].early_stop_threshold, 15);
    // Summary is persisted in patrol_runs.summary and queryable from 巡检记录 data.
    assert.ok(typeof rec.summary === "string");
    db.close();
  } finally {
    if (previousData === undefined) delete process.env.OFFERROUTER_DATA_DIR;
    else process.env.OFFERROUTER_DATA_DIR = previousData;
    if (previousDb === undefined) delete process.env.ROUTER_DB_PATH;
    else process.env.ROUTER_DB_PATH = previousDb;
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
});
