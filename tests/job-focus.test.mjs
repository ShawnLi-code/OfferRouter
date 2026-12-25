import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const appJs = fs.readFileSync(path.join(ROOT, "public/app.js"), "utf8");
const css = fs.readFileSync(path.join(ROOT, "public/job-focus.css"), "utf8");

function extractFunction(name) {
  const re = new RegExp(`(?:async\\s+)?function\\s+${name}\\b[\\s\\S]*?\\r?\\n\\}`);
  const m = appJs.match(re);
  assert.ok(m, `missing function ${name}`);
  return m[0];
}

function extractInspectorBody() {
  const start = appJs.indexOf("async function renderInspector(");
  const end = appJs.indexOf("// VIEW 2:", start);
  assert.ok(start >= 0 && end > start, "renderInspector region missing");
  return appJs.slice(start, end);
}

function makeHelpers(overrides = {}) {
  const names = [
    "jfT",
    "inspectorPendingText",
    "inspectorCommuteInfo",
    "renderInspectorCommuteMetricsHtml",
    "inspectorRiskInfo",
    "inspectorCleanSummary",
    "renderInspectorRiskRowHtml",
    "renderInspectorIntelSummaryHtml",
    "isAutoFirstGreetRunning",
    "getInspectorAutoGreetLock",
  ];
  const src = names.map(extractFunction).join("\n");
  const esc = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const ctx = {
    t: (_key, zh, vars) => {
      let out = String(zh ?? "");
      if (vars) for (const [k, v] of Object.entries(vars)) out = out.replaceAll(`{${k}}`, String(v));
      return out;
    },
    esc,
    isPlaceholderText: (s) => {
      const v = String(s || "").trim();
      return !v || v.includes("需配置 AI 模型") || v.includes("未知（未查到") || v === "未知";
    },
    getWelfareTags: (job) => (Array.isArray(job?.welfare_tags) ? job.welfare_tags : []),
    platformFullLabel: (p) => ({ boss: "BOSS直聘", zhaopin: "智联招聘" }[p] || p || ""),
    fmtTime: (iso) => `TIME(${iso})`,
    els: {
      autoGreetPanel: { hidden: true },
      autoGreetStatus: { textContent: "" },
      autoGreetLogs: { textContent: "" },
    },
    document: { getElementById: () => null },
    _autoGreetPollTimer: null,
    ...overrides,
  };
  vm.runInNewContext(`${src}\nthis.__helpers = { ${names.join(", ")} };`, ctx);
  return { h: ctx.__helpers, ctx };
}

test("1. 右侧顺序：初筛通勤 → 真实 JD 职责要求 → AI → 招呼 → 背调摘要", () => {
  const body = extractInspectorBody();
  const idx = (needle) => body.indexOf(needle);
  const evalIdx = idx('id="insp-eval-card"');
  const jdIdx = idx('id="insp-jd-card"');
  const aiIdx = idx('id="insp-ai-analysis-card"');
  const greetIdx = idx('id="insp-greet-card"');
  const summaryIdx = idx("renderInspectorIntelSummaryHtml(job, intel, commute, inspectorRisk)");
  assert.ok(evalIdx > 0 && jdIdx > 0 && aiIdx > 0 && greetIdx > 0 && summaryIdx > 0);
  assert.ok(evalIdx < jdIdx, "JD should be after eval/commute card");
  assert.ok(jdIdx < aiIdx, "JD should be before AI card");
  assert.ok(aiIdx < greetIdx, "AI card should stay before greeting card");
  assert.ok(greetIdx < summaryIdx, "intel summary should follow greeting card");
  assert.equal((body.match(/id="insp-jd-card"/g) || []).length, 1, "JD card must exist exactly once");
  assert.equal((body.match(/id="insp-ai-analysis-card"/g) || []).length, 1);
  assert.equal((body.match(/id="insp-greet-card"/g) || []).length, 1);
  assert.match(body, /id="insp-jd-body"[^>]*class="jd-structured/);
  assert.match(body, /id="insp-toggle-jd"/);
  assert.match(body, /id="insp-copy-jd"/);
  assert.match(body, /id="insp-notes"/);
  assert.match(body, /id="insp-save-notes"/);
  assert.match(appJs, /id="insp-open-full-intel"/);
  assert.match(body, /id="insp-back-to-summary"/);
});

test("2. 保留原操作：按钮、事件绑定与完整背调入口仍在", () => {
  const body = extractInspectorBody();
  for (const id of [
    "insp-fav-btn", "insp-open-chrome", "insp-open-page", "insp-filter-out-btn", "insp-restore-btn",
    "insp-ban-btn", "insp-open-followup", "insp-ai-analyze", "insp-ai-reanalyze", "insp-probe-gen-btn",
    "insp-goto-ai-settings", "insp-intel-goto-ai", "insp-goto-greeting-settings", "insp-regen-greeting",
    "insp-copy-greeting", "insp-preview-img-btn", "insp-goto-resume-upload", "insp-copy-probe",
    "insp-save-notes", "insp-open-chrome", "insp-open-page", "insp-ban-btn", "insp-restore-btn",
    "insp-filter-out-btn", "insp-fetch-raw-intel", "insp-refresh-intel", "insp-calc-commute",
    "insp-deliver-main", "insp-mark-delivered", "insp-send-img-only", "insp-find-official",
    "insp-toggle-jd", "insp-copy-jd", "insp-notes", "insp-profile-select", "insp-greeting",
  ]) {
    assert.ok(body.includes(`id="${id}"`) || appJs.includes(`getElementById("${id}")`), `missing preserved control #${id}`);
  }
  assert.match(body, /renderIntelTabHtml\(job, intel, llmConfigured, intelTask, intelReceipt\)/);
  assert.match(body, /insp-open-full-intel[\s\S]{0,180}itab-intel/);
  assert.match(body, /insp-back-to-summary[\s\S]{0,220}itab-match/);
  assert.match(body, /getFilteredSortedJobs\(\)/);
  assert.match(body, /state\.inspectorTab = t\.id\.replace\("itab-", ""\)/);
});

test("3. 通勤距离/时间展示真实字段，缺失或跨城不伪造数字", () => {
  const { h } = makeHelpers();
  const done = h.inspectorCommuteInfo({ status: "DONE", distance_km: 6.4, effective_min: 28, tier_label: "极近优选", summary: "单车+地铁约 28 分钟 · 6.4 km" });
  assert.equal(done.distance, "6.4 km");
  assert.equal(done.time, "28 分钟");
  assert.equal(done.tier, "极近优选");
  assert.equal(done.ready, true);

  const empty = h.inspectorCommuteInfo({});
  assert.equal(empty.distance, "待核实");
  assert.equal(empty.time, "待核实");
  assert.equal(empty.tier, "待核实");
  assert.equal(empty.ready, false);

  const far = h.inspectorCommuteInfo({ status: "DONE", distance_km: 80, effective_min: 999, tier_label: "异地/超远", summary: "距家直线约 80 km · 非同城日常通勤" });
  assert.equal(far.distance, "80 km（直线）");
  assert.equal(far.time, "跨城待核实");
  assert.ok(!far.time.includes("999"), "sentinel 999 must never be shown as minutes");

  const cross = h.inspectorCommuteInfo({ status: "CROSS_CITY" });
  assert.equal(cross.time, "跨城待核实");
  assert.equal(cross.distance, "待核实");
  assert.equal(cross.tier, "异地");

  const metricsHtml = h.renderInspectorCommuteMetricsHtml({ status: "DONE", distance_km: 6.4, effective_min: 28, tier_label: "极近优选" });
  assert.match(metricsHtml, /预计距离[\s\S]*6\.4 km/);
  assert.match(metricsHtml, /预计时长[\s\S]*28 分钟/);
  assert.match(metricsHtml, /通勤判断[\s\S]*极近优选/);
});

test("4. 风险与背调摘要只展示真实字段，缺失字段诚实标待核实", () => {
  const { h } = makeHelpers();
  const job = {
    id: 1,
    company_name: "示例科技",
    scale: "",
    recruiter_active: "",
    platform: "boss",
    job_title: "测试工程师",
    jd_text: "负责接口自动化测试，本岗位为驻场外包",
    zone: "YELLOW",
  };
  const intel = {
    summary: "公开口碑一般；查验信号：示例信号。",
    registered_name: "示例科技有限公司",
    credit: { established_year: 2019, insured_count: 0, warnings: ["参保人数偏少"] },
    reputation: { negative_tags: ["加班较多"] },
    company_report: { generated_by: "raw", team_size: "需配置 AI 模型提炼，可查看下方原始摘要或点击外链查询", red_flags: ["外包/驻场特征"] },
  };
  const risk = h.inspectorRiskInfo(job, intel);
  assert.equal(risk.zone, "YELLOW");
  assert.equal(risk.tone, "mid");
  assert.equal(risk.level, "中等风险");
  assert.equal(risk.outsource, true);
  assert.ok(risk.redFlags.includes("加班较多"));
  assert.ok(risk.redFlags.includes("参保人数偏少"));
  assert.ok(risk.redFlags.includes("外包/驻场特征"));

  const html = h.renderInspectorIntelSummaryHtml(job, intel, {}, risk);
  assert.match(html, /企业背调摘要/);
  assert.match(html, /查看完整背调/);
  assert.match(html, /公开口碑一般/);
  assert.ok(!html.includes("查验信号"));
  assert.match(html, /成立年份[\s\S]*2019 年/);
  assert.match(html, /团队规模[\s\S]*待核实/);
  assert.match(html, /工商参保[\s\S]*0 人/);
  assert.match(html, /招聘活跃[\s\S]*待核实/);
  assert.match(html, /最近同步[\s\S]*待核实/);
  assert.match(html, /外包\/驻场特征待核实/);
  assert.match(html, /示例科技有限公司/);
  assert.ok(!html.includes("需配置 AI 模型提炼"));

  const emptyHtml = h.renderInspectorIntelSummaryHtml({ id: 2, company_name: "空公司" }, {}, {}, h.inspectorRiskInfo({ id: 2, company_name: "空公司" }, {}));
  assert.match(emptyHtml, /待联网背调/);
  assert.match(emptyHtml, /尚未获取公开背调摘要/);
  assert.match(emptyHtml, /成立年份[\s\S]*待核实/);
  assert.match(emptyHtml, /团队规模[\s\S]*待核实/);
  assert.match(emptyHtml, /工商参保[\s\S]*待核实/);
  assert.match(emptyHtml, /福利线索[\s\S]*待核实/);
  assert.ok(!/\d+\s*年|\d+\s*人/.test(emptyHtml.replace(/成立年份[\s\S]*?<\/div>/, "")), "must not fabricate missing numbers");
});

test("5. 自动首招呼运行中：展示占用提示、禁用主发送按钮并在点击入口兜底拦截", () => {
  const { h, ctx } = makeHelpers();
  assert.equal(h.isAutoFirstGreetRunning(), false);
  ctx.els.autoGreetPanel.hidden = false;
  ctx.els.autoGreetStatus.textContent = "自动首招呼进行中...";
  assert.equal(h.isAutoFirstGreetRunning(), true);
  ctx.els.autoGreetStatus.textContent = "自动首招呼已结束";
  assert.equal(h.isAutoFirstGreetRunning(), false);
  ctx.els.autoGreetStatus.textContent = "自动首招呼进行中...";
  ctx._autoGreetPollTimer = 42;
  assert.equal(h.isAutoFirstGreetRunning(), true);
  ctx._autoGreetPollTimer = null;
  ctx.els.autoGreetLogs.textContent = "开始处理岗位「测试工程师」@「示例科技」(id=9)";
  const lock = h.getInspectorAutoGreetLock({ id: 9, job_title: "测试工程师", company_name: "示例科技" });
  assert.equal(lock.running, true);
  assert.equal(lock.jobLocked, true);
  const other = h.getInspectorAutoGreetLock({ id: 10, job_title: "另一个岗位", company_name: "别的公司" });
  assert.equal(other.running, true);
  assert.equal(other.jobLocked, false);

  const body = extractInspectorBody();
  assert.match(body, /\(job\.blacklisted \|\| inspectorAutoGreetLock\.running\) \? "disabled" : ""/);
  assert.match(body, /data-jf-auto-lock/);
  assert.match(body, /自动首招呼进行中/);
  assert.match(body, /if \(!manualMark && isAutoFirstGreetRunning\(\)\)/);
  assert.match(body, /已阻止手动重复发送/);
});

test("6. job-focus.css 仅作用于右侧详情且包含关键样式与响应式/降级规则", () => {
  assert.match(css, /#job-inspector-pane \.jf-intel-summary/);
  assert.match(css, /#job-inspector-pane \.jf-commute-metrics/);
  assert.match(css, /#job-inspector-pane \.jf-auto-lock-banner/);
  assert.match(css, /#job-inspector-pane \.jf-risk-badge/);
  assert.match(css, /#job-inspector-pane \.jf-pill/);
  assert.match(css, /prefers-reduced-motion/);
  assert.match(css, /@media \(max-width: 720px\)/);
  assert.doesNotMatch(css, /(^|\n)\s*(body|\.job-list-pane|#job-list-pane|\.patrol|#patrol)[^{]*\{/, "must not restyle list/patrol areas");
});
