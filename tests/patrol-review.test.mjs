import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildPatrolReviewModel,
  filterBatchJobs,
  filterPatrolReviewBatches,
  parseTimeMs,
  renderPatrolReviewHtml,
  resolveJobGreeting,
  skipReasonOf,
} from "../public/patrol-review.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const appJs = fs.readFileSync(path.join(ROOT, "public/app.js"), "utf8");
const css = fs.readFileSync(path.join(ROOT, "public/patrol-review.css"), "utf8");
const indexHtml = fs.readFileSync(path.join(ROOT, "public/index.html"), "utf8");

function sampleData() {
  return {
    patrol_runs: [
      {
        id: 12,
        run_date: "2026-12-23",
        mode: "PATROL",
        profiles: ["Profile 1"],
        keywords: ["测试开发", "自动化测试"],
        planned_quota: 20,
        scanned_count: 3,
        new_count: 3,
        kept_count: 2,
        filtered_count: 1,
        status: "OK",
        summary: "巡检 2 词 · 扫描 3 · 精选 2 · 过滤 1",
        details: [{ keyword: "测试开发", kept: 2 }, { keyword: "自动化测试", kept: 0 }],
        started_at: "2026-12-23T08:00:00.000Z",
        finished_at: "2026-12-23T08:10:00.000Z",
      },
      {
        id: 11,
        run_date: "2026-12-23",
        mode: "SINGLE",
        profiles: ["Profile 1"],
        keywords: ["接口测试"],
        planned_quota: 5,
        scanned_count: 1,
        new_count: 1,
        kept_count: 1,
        filtered_count: 0,
        status: "OK",
        started_at: "2026-12-23T07:00:00.000Z",
        finished_at: "2026-12-23T07:05:00.000Z",
      },
    ],
    jobs: [
      {
        id: 101,
        company_name: "星河科技",
        job_title: "测试开发工程师",
        city: "深圳",
        salary_range: "15-20K",
        platform: "boss",
        matched_query: "测试开发",
        filter_status: "PASS",
        filter_reason: "",
        status: "DELIVERED",
        created_at: "2026-12-23T08:02:00.000Z",
        chat_messages: [{ sender: "ME", text: "同步会话里的旧招呼", time: "2026-12-23T08:03:00.000Z" }],
      },
      {
        id: 102,
        company_name: "远山软件",
        job_title: "自动化测试",
        city: "广州",
        salary_range: "12-16K",
        platform: "boss",
        matched_query: "自动化测试",
        filter_status: "FILTERED",
        filter_reason: "薪资上限低于期望 15K",
        status: "SKIP",
        created_at: "2026-12-23T08:04:00.000Z",
      },
      {
        id: 103,
        company_name: "云帆网络",
        job_title: "测试开发",
        city: "深圳",
        platform: "boss",
        matched_query: "测试开发",
        filter_status: "PASS",
        filter_reason: "",
        status: "NEW",
        created_at: "2026-12-23T08:05:00.000Z",
      },
      {
        id: 104,
        company_name: "单采公司",
        job_title: "接口测试工程师",
        city: "广州",
        platform: "boss",
        matched_query: "接口测试",
        filter_status: "PASS",
        status: "PREPARED",
        created_at: "2026-12-23T07:02:00.000Z",
      },
      {
        id: 105,
        company_name: "会话同步公司",
        job_title: "沟通岗位",
        platform: "boss",
        matched_query: "接口测试",
        filter_status: "CHAT_ONLY",
        status: "REPLIED",
        created_at: "2026-12-23T07:03:00.000Z",
      },
      {
        id: 106,
        company_name: "归档公司",
        job_title: "归档岗位",
        city: "广州",
        platform: "boss",
        matched_query: "历史词",
        filter_status: "PASS",
        status: "NEW",
        created_at: "2026-12-22T06:00:00.000Z",
      },
    ],
    logs: [
      {
        id: 1,
        job_id: 101,
        action: "AUTO_SEND",
        greeting_text: "真实发送记录里的首招呼原文",
        status: "DELIVERED",
        text_sent: true,
        created_at: "2026-12-23T08:03:10.000Z",
      },
      {
        id: 2,
        job_id: 101,
        action: "MANUAL_DELIVER",
        greeting_text: "较旧的一条发送记录",
        status: "SENT",
        text_sent: true,
        created_at: "2026-12-23T08:01:00.000Z",
      },
      {
        id: 3,
        job_id: 103,
        action: "AUTO_SEND",
        greeting_text: "草稿不能当成已发送",
        status: "DRAFT",
        text_sent: false,
        created_at: "2026-12-23T08:06:00.000Z",
      },
    ],
  };
}

test("巡检批次：按真实时间窗口与单词快采关键词归档岗位，排除 CHAT_ONLY 与跨窗口岗位", () => {
  const model = buildPatrolReviewModel(sampleData());
  assert.equal(model.batches.length, 3);
  const run12 = model.batches.find((b) => b.id === "run-12");
  const run11 = model.batches.find((b) => b.id === "run-11");
  const day = model.batches.find((b) => b.id === "day-2026-12-22");
  assert.ok(run12 && run11 && day);

  assert.deepEqual(run12.jobIds, [103, 102, 101]);
  assert.equal(run12.total, 3);
  assert.equal(run12.contacted, 1);
  assert.equal(run12.skipped, 1);
  assert.equal(run12.greetingSynced, 1);
  assert.equal(run12.greetingPending, 1);
  assert.equal(run12.scanned, 3);
  assert.equal(run12.kept, 2);
  assert.equal(run12.filtered, 1);

  assert.deepEqual(run11.jobIds, [104]);
  assert.equal(run11.mode, "SINGLE");

  assert.deepEqual(day.jobIds, [106]);
  assert.equal(day.mode, "DAY");
  assert.equal(day.runId, null);
});

test("首招呼匹配：优先真实 delivery_logs 发送记录，草稿不伪造原文", () => {
  const data = sampleData();
  const jobs = data.jobs;
  const job101 = jobs.find((j) => j.id === 101);
  const g101 = resolveJobGreeting(job101, data.logs);
  assert.equal(g101.state, "sent");
  assert.equal(g101.source, "delivery_logs");
  assert.equal(g101.text, "真实发送记录里的首招呼原文");
  assert.equal(g101.time, "2026-12-23T08:03:10.000Z");
  assert.equal(g101.logId, 1);

  const job103 = jobs.find((j) => j.id === 103);
  const g103 = resolveJobGreeting(job103, data.logs);
  assert.equal(g103.state, "pending");
  assert.equal(g103.text, "");
  assert.equal(g103.time, "");
  assert.equal(g103.status, "DRAFT");

  const job102 = jobs.find((j) => j.id === 102);
  assert.equal(resolveJobGreeting(job102, data.logs).state, "skipped");
  assert.equal(skipReasonOf(job102), "薪资上限低于期望 15K");

  const model = buildPatrolReviewModel(data);
  const view102 = model.batches.find((b) => b.id === "run-12").jobs.find((j) => j.id === 102);
  assert.equal(view102.isSkipped, true);
  assert.equal(view102.skipReason, "薪资上限低于期望 15K");
  assert.equal(view102.greeting.state, "skipped");
});

test("首招呼只取最早确认发出的文字，排除后续回复、手动标记和图片", () => {
  const rows = ["MANUAL_SYNC", "MANUAL_DELIVER", "FIRST_GREETING", "AUTO_SEND", "FOLLOWUP_REPLY"].map((action,i) => ({
    action, job_id: 9, status: "DELIVERED", text_sent: true, greeting_text: action,
    created_at: new Date(1700000000000 + i * 1000).toISOString(),
  }));
  const job = { id: 9, status: "DELIVERED" };
  assert.equal(resolveJobGreeting(job, rows).text, "FIRST_GREETING");
  rows[2].text_sent = false;
  rows[3].status = "UNKNOWN";
  assert.equal(resolveJobGreeting(job, rows).text, "");
});

test("首招呼匹配：无真实发送记录时保留空原文，不用会话片段冒充首招呼", () => {
  const job = {
    id: 201,
    company_name: "示例公司",
    job_title: "测试岗",
    filter_status: "PASS",
    status: "DELIVERED",
    chat_messages: [
      { sender: "HR", text: "您好", time: "2026-12-23T09:00:00.000Z" },
      { sender: "ME", text: "这条可能是后续回复而非首招呼", time: "2026-12-23T09:01:00.000Z" },
    ],
  };
  const g = resolveJobGreeting(job, []);
  assert.equal(g.state, "pending");
  assert.equal(g.text, "");
  assert.equal(g.time, "");

  const failed = resolveJobGreeting({ id: 202, filter_status: "PASS", status: "NEW" }, [
    { id: 9, job_id: 202, greeting_text: "失败文本", status: "FAILED", text_sent: false, created_at: "2026-12-23T09:02:00.000Z" },
  ]);
  assert.equal(failed.state, "pending");
  assert.equal(failed.text, "");
});

test("筛选：按日期过滤批次，按状态与搜索过滤岗位", () => {
  const model = buildPatrolReviewModel(sampleData());
  const dayBatches = filterPatrolReviewBatches(model.batches, "2026-12-23");
  assert.equal(dayBatches.length, 2);
  assert.ok(dayBatches.every((b) => b.run_date === "2026-12-23"));
  assert.equal(filterPatrolReviewBatches(model.batches, "ALL").length, 3);

  const run12 = model.batches.find((b) => b.id === "run-12");
  assert.deepEqual(filterBatchJobs(run12, { status: "contacted" }).map((j) => j.id), [101]);
  assert.deepEqual(filterBatchJobs(run12, { status: "pending" }).map((j) => j.id), [103]);
  assert.deepEqual(filterBatchJobs(run12, { status: "skipped" }).map((j) => j.id), [102]);
  assert.deepEqual(filterBatchJobs(run12, { status: "all", search: "星河" }).map((j) => j.id), [101]);
  assert.deepEqual(filterBatchJobs(run12, { status: "all", search: "低于期望" }).map((j) => j.id), [102]);
});

function renderedJob(html, id) {
  const start = html.indexOf(`data-pr-job="${id}"`);
  const end = html.indexOf("</article>", start);
  assert.ok(start >= 0 && end > start, `缺少岗位 ${id} 的完整明细`);
  return html.slice(start, end);
}

test("渲染：紧凑汇总、可滚动明细、展开首招呼原文/时间、草稿未发送与逐岗跳转", () => {
  const model = buildPatrolReviewModel(sampleData());
  const batch = model.batches.find((b) => b.id === "run-12");
  const html = renderPatrolReviewHtml(
    { batches: model.batches },
    { activeBatch: batch, status: "all", search: "", expandedJobId: 101 },
    { t: (_key, zh) => zh }
  );
  assert.match(html, /pr-batch-tabs/);
  assert.match(html, /pr-batch-card/);
  assert.match(html, /pr-job-list/);
  assert.match(html, /看本批沟通/);
  assert.match(html, /data-pr-open-batch="run-12"/);
  assert.match(html, /真实发送记录里的首招呼原文/);
  assert.match(html, /2026-12-23T08:03:10.000Z|2026\/12\/23|08:03/);
  assert.match(renderedJob(html, 101), /class="pr-status [^"]*">已发送<\/span>/);
  assert.match(renderedJob(html, 102), /class="pr-status [^"]*">已跳过<\/span>/);
  assert.match(renderedJob(html, 103), /class="pr-status [^"]*">未发送<\/span>/);
  assert.match(html, /薪资上限低于期望 15K/);
  assert.match(html, /data-pr-open-job="101"/);
  assert.match(html, /data-pr-batch-id="run-12"/);
  assert.doesNotMatch(html, /草稿不能当成已发送/);
  assert.doesNotMatch(html, /同步会话里的旧招呼/);

  const draftHtml = renderPatrolReviewHtml(
    { batches: model.batches },
    { activeBatch: batch, status: "not_sent", search: "", expandedJobId: 103 },
    { t: (_key, zh) => zh }
  );
  assert.match(renderedJob(draftHtml, 103), /未发送原因[\s\S]*首招呼草稿未发送/);
  assert.doesNotMatch(draftHtml, /待同步|delivery_logs|草稿不能当成已发送|data-pr-job="10[12]"/);
});

test("渲染：空批次与特殊字符转义安全", () => {
  const emptyHtml = renderPatrolReviewHtml({ batches: [] }, {}, { t: (_key, zh) => zh });
  assert.match(emptyHtml, /当前日期暂无巡检批次/);

  const evil = buildPatrolReviewModel({
    patrol_runs: [{
      id: 1,
      run_date: "2026-12-23",
      mode: "PATROL",
      keywords: ["<img src=x onerror=1>"],
      started_at: "2026-12-23T08:00:00.000Z",
      finished_at: "2026-12-23T08:10:00.000Z",
    }],
    jobs: [{
      id: 7,
      company_name: "<script>alert(1)</script>",
      job_title: "\"测试\"",
      matched_query: "<img src=x onerror=1>",
      filter_status: "PASS",
      status: "NEW",
      created_at: "2026-12-23T08:01:00.000Z",
    }],
    logs: [],
  });
  const html = renderPatrolReviewHtml({ batches: evil.batches }, { activeBatch: evil.batches[0] }, { t: (_key, zh) => zh });
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.doesNotMatch(html, /<img src=x onerror=1>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test("集成约束：app.js 引入模块并在巡检 telemetry 流程调用，直接调用 openBatchChats(jobIds, selectedJobId)", () => {
  assert.match(appJs, /import\s*\{[^}]*buildPatrolReviewModel[^}]*\}\s*from\s*["']\.\/patrol-review\.js["']/);
  assert.match(appJs, /function renderPatrolReview\(/);
  assert.match(appJs, /openBatchChats\(ids,\s*selectedJobId\s*\?\?\s*null\)/);
  assert.match(appJs, /invokeOpenBatchChats\(batch\.jobIds,\s*null\)/);
  assert.match(appJs, /invokeOpenBatchChats\(batch\.jobIds,\s*selectedJobId\)/);
  assert.match(appJs, /function renderScrapeTelemetry\([\s\S]*?renderPatrolReview\(\);[\s\S]*?\n\}/);
  assert.match(appJs, /renderTelemetryDayList\(\);\s*renderTelemetryDetailPane\(\);\s*renderPatrolReview\(\);/);
  // 现有日志/关键词表/日期钻取能力保留
  assert.match(appJs, /function renderTelemetryDayList\(/);
  assert.match(appJs, /function renderTelemetryDetailPane\(/);
  assert.match(appJs, /function renderDeliveryLogs\(/);
  // index 已加载独立样式，样式包含可滚动岗位明细
  assert.match(indexHtml, /href="\/patrol-review\.css"/);
  assert.match(css, /\.pr-job-list\s*\{[^}]*max-height:\s*300px;[^}]*overflow-y:\s*auto;/);
  assert.match(css, /\.pr-batch-summary\s*\{/);
  assert.equal(parseTimeMs("2026-12-23T08:00:00.000Z"), Date.parse("2026-12-23T08:00:00.000Z"));
});

function stopBatchData({ summary, jobs, logs = [] }) {
  return {
    patrol_runs: [{
      id: 31,
      run_date: "2026-12-24",
      mode: "PATROL",
      profiles: ["Profile 1"],
      keywords: ["测试开发"],
      planned_quota: 20,
      scanned_count: jobs.length,
      new_count: jobs.length,
      kept_count: jobs.length,
      filtered_count: 0,
      status: "OK",
      summary,
      started_at: "2026-12-24T08:00:00.000Z",
      finished_at: "2026-12-24T08:10:00.000Z",
    }],
    jobs,
    logs,
  };
}

function stopJob(id) {
  return {
    id,
    company_name: `虚构公司${id}`,
    job_title: "测试开发工程师",
    city: "深圳",
    platform: "boss",
    matched_query: "测试开发",
    filter_status: "PASS",
    status: "NEW",
    created_at: "2026-12-24T08:01:00.000Z",
  };
}

const INVALID_JSON_SUMMARY = "上限 20 · 采集返回 15 · 过滤 2 · 保留 13 · 新增 13 · 更新已有 0 · 实际招呼 0 · 零发送原因：停止: send 输出解析失败，未确认发送: 脚本末行不是有效 JSON: expected value at line 1 column 1 · 实际浏览 20 · 提前停止原因：未提前停止";

test("巡检记录：零发送且脚本输出解析失败时，无记录岗位归入未发送，界面隐藏技术报错", () => {
  const jobs = Array.from({ length: 13 }, (_, i) => stopJob(300 + i));
  const model = buildPatrolReviewModel(stopBatchData({ summary: INVALID_JSON_SUMMARY, jobs }));
  const batch = model.batches.find((b) => b.id === "run-31");
  assert.equal(batch.total, 13);
  assert.equal(batch.greetingSynced, 0);
  assert.equal(batch.greetingPending, 0);
  assert.equal(batch.greetingUnconfirmed, 13);
  assert.ok(batch.jobs.every((j) => j.greeting.state === "unconfirmed"));
  assert.equal(filterBatchJobs(batch, { status: "pending" }).length, 0);
  assert.equal(filterBatchJobs(batch, { status: "unconfirmed" }).length, 13);
  assert.equal(filterBatchJobs(batch, { status: "all" }).length, 13);
  assert.equal(filterBatchJobs(batch, { status: "all", search: "脚本末行不是有效 JSON" }).length, 13);

  const html = renderPatrolReviewHtml(
    { batches: model.batches },
    { activeBatch: batch, status: "not_sent", search: "", expandedJobId: 300 },
    { t: (_key, zh) => zh }
  );
  assert.equal(batch.notSentCount, 13);
  assert.equal(batch.receiptPendingCount, 0);
  assert.match(renderedJob(html, 300), /<strong>未发送原因<\/strong>\s*<p>[^<]+<\/p>/);
  assert.match(html, /data-pr-filter="not_sent"[^>]*aria-pressed="true">\s*未发送\s*<span class="pr-filter-count">13<\/span>/);
  assert.doesNotMatch(html, /待同步|delivery_logs|脚本末行|expected value at line/);
  assert.doesNotMatch(html, /<button[^>]*>[^<]*(?:补发|重试|重新发送)/);

  const pendingView = renderPatrolReviewHtml(
    { batches: model.batches },
    { activeBatch: batch, status: "receipt_pending", search: "", expandedJobId: 300 },
    { t: (_key, zh) => zh }
  );
  assert.match(pendingView, /显示 0 \/ 13 岗/);
  assert.doesNotMatch(pendingView, /data-pr-job=/);
});

test("巡检记录：同批停止场景保留真实成功与待核回执的原有语义", () => {
  const jobs = [stopJob(401), stopJob(402), stopJob(403), stopJob(404)];
  const logs = [
    { id: 11, job_id: 401, action: "FIRST_GREETING", greeting_text: "真实发送的首招呼", status: "SENT", text_sent: true, created_at: "2026-12-24T08:02:00.000Z" },
    { id: 12, job_id: 402, action: "FIRST_GREETING", greeting_text: "", status: "PENDING", text_sent: false, created_at: "2026-12-24T08:02:00.000Z" },
    { id: 13, job_id: 403, action: "AUTO_SEND", greeting_text: "待核对的草稿", status: "UNKNOWN", text_sent: false, created_at: "2026-12-24T08:02:00.000Z" },
  ];
  const model = buildPatrolReviewModel(stopBatchData({ summary: INVALID_JSON_SUMMARY, jobs, logs }));
  const batch = model.batches.find((b) => b.id === "run-31");
  const byId = Object.fromEntries(batch.jobs.map((j) => [j.id, j]));
  assert.equal(byId[401].greeting.state, "sent");
  assert.equal(byId[401].greeting.text, "真实发送的首招呼");
  assert.equal(byId[402].greeting.state, "pending");
  assert.equal(byId[403].greeting.state, "pending");
  assert.equal(byId[404].greeting.state, "unconfirmed");
  assert.equal(batch.greetingSynced, 1);
  assert.equal(batch.greetingPending, 2);
  assert.equal(batch.greetingUnconfirmed, 1);
  assert.equal(filterBatchJobs(batch, { status: "sent" }).length, 1);
  assert.equal(filterBatchJobs(batch, { status: "pending" }).length, 2);
  assert.equal(filterBatchJobs(batch, { status: "unconfirmed" }).length, 1);

  const html = renderPatrolReviewHtml(
    { batches: model.batches },
    { activeBatch: batch, status: "all", search: "", expandedJobId: 402 },
    { t: (_key, zh) => zh }
  );
  assert.match(renderedJob(html, 401), /真实发送的首招呼/);
  for (const id of [402, 403]) {
    assert.match(renderedJob(html, id), /class="pr-status [^"]*">回执待核实<\/span>/);
  }
  assert.match(renderedJob(html, 404), /class="pr-status [^"]*">未发送<\/span>/);
  assert.doesNotMatch(html, /待同步|delivery_logs|待核对的草稿/);
});

test("巡检记录：图片已送达但文字未确认时归入回执待核实，不伪造原文也不自动补发", () => {
  const jobs = [stopJob(601), stopJob(602)];
  const logs = [
    { id: 21, job_id: 601, action: "FIRST_GREETING", greeting_text: "", status: "UNKNOWN", text_sent: false, image_sent: true, image_status: "SENT", detail: "send 未确认", created_at: "2026-12-24T08:02:00.000Z" },
    { id: 22, job_id: 602, action: "FIRST_GREETING", greeting_text: "", status: "SENT", text_sent: false, image_sent: true, image_status: "UNKNOWN", created_at: "2026-12-24T08:03:00.000Z" },
  ];
  const model = buildPatrolReviewModel(stopBatchData({ summary: "上限 20 · 实际招呼 0", jobs, logs }));
  const batch = model.batches.find((b) => b.id === "run-31");
  const byId = Object.fromEntries(batch.jobs.map((j) => [j.id, j]));
  assert.equal(byId[601].greeting.state, "partial");
  assert.equal(byId[601].greeting.imageSent, true);
  assert.equal(byId[602].greeting.state, "partial");
  assert.equal(batch.greetingPartial, 2);
  assert.equal(batch.greetingSynced, 0);
  assert.equal(filterBatchJobs(batch, { status: "partial" }).length, 2);
  const html = renderPatrolReviewHtml(
    { batches: model.batches },
    { activeBatch: batch, status: "receipt_pending", search: "", expandedJobId: 601 },
    { t: (_key, zh) => zh },
  );
  assert.match(renderedJob(html, 601), /图片简历已送达，文字首招呼未确认/);
  assert.match(renderedJob(html, 601), /为防重复未自动补发，请打开原页核实/);
  assert.match(html, /data-pr-filter="receipt_pending"[^>]*aria-pressed="true">\s*回执待核实\s*<span class="pr-filter-count">2<\/span>/);
  assert.doesNotMatch(html, /pr-first-text|data-pr-filter="partial"|待同步|delivery_logs/);
  assert.doesNotMatch(html, /<button[^>]*>[^<]*(?:补发|重试|重新发送)/);
});

test("巡检记录：本轮明确跳过日志只把对应岗位标记为已跳过并展示优先级原因", () => {
  const jobs = [stopJob(3600)];
  const summary = "上限 1 · 采集返回 1 · 过滤 0 · 保留 1 · 新增 1 · 更新已有 0 · 实际招呼 0 · 零发送原因：跳过岗位 3600：同公司已有历史投递/沟通记录：虚构同司 · 实际浏览 1 · 跳过 已存 0 / 预筛 0 · 提前停止原因：未提前停止";
  const data = stopBatchData({ summary, jobs });
  data.patrol_runs[0].id = 233;
  const model = buildPatrolReviewModel(data);
  const batch = model.batches.find((b) => b.id === "run-233");
  assert.ok(batch);
  assert.equal(batch.total, 1);
  assert.equal(batch.skipped, 1);
  assert.equal(batch.greetingPending, 0);
  assert.equal(batch.greetingUnconfirmed, 0);
  const job = batch.jobs[0];
  assert.equal(job.id, 3600);
  assert.equal(job.isSkipped, true);
  assert.equal(job.skipReason, "同公司已有历史投递/沟通记录：虚构同司");
  assert.equal(job.greeting.state, "skipped");
  assert.equal(filterBatchJobs(batch, { status: "skipped" }).length, 1);
  assert.equal(filterBatchJobs(batch, { status: "pending" }).length, 0);

  const html = renderPatrolReviewHtml(
    { batches: model.batches },
    { activeBatch: batch, status: "all", search: "", expandedJobId: 3600 },
    { t: (_key, zh) => zh }
  );
  assert.match(html, /已跳过/);
  assert.match(html, /跳过原因/);
  assert.match(html, /同公司已有历史投递\/沟通记录：虚构同司/);
  assert.match(html, /data-pr-filter="skipped"[\s\S]*?<span class="pr-filter-count">1<\/span>/);
  assert.doesNotMatch(html, /首招呼待同步/);
  assert.doesNotMatch(html, /暂未匹配到真实发送记录/);
});

test("巡检记录：明确跳过日志不覆盖未知/待核回执，也不误伤同批其他岗位", () => {
  for (const receiptStatus of ["UNKNOWN", "PENDING"]) {
    const jobs = [stopJob(3700), stopJob(3701)];
    const logs = [{
      id: 31,
      job_id: 3700,
      action: "AUTO_SEND",
      greeting_text: "未确认回执不能当跳过",
      status: receiptStatus,
      text_sent: false,
      image_status: "NONE",
      created_at: "2026-12-24T08:02:00.000Z",
    }];
    const summary = "上限 2 · 采集返回 2 · 过滤 0 · 保留 2 · 新增 2 · 更新已有 0 · 实际招呼 0 · 零发送原因：跳过岗位 3700：同公司已有历史投递/沟通记录：虚构同司 · 实际浏览 2 · 跳过 已存 0 / 预筛 0 · 提前停止原因：未提前停止";
    const model = buildPatrolReviewModel(stopBatchData({ summary, jobs, logs }));
    const batch = model.batches.find((b) => b.id === "run-31");
    const byId = Object.fromEntries(batch.jobs.map((j) => [j.id, j]));
    assert.equal(byId[3700].isSkipped, false);
    assert.equal(byId[3700].greeting.state, "pending");
    assert.equal(byId[3700].skipReason, "");
    assert.equal(byId[3701].isSkipped, false);
    assert.equal(byId[3701].greeting.state, "pending");
    assert.equal(batch.skipped, 0);
    assert.equal(batch.greetingPending, 2);
    assert.equal(batch.greetingUnconfirmed, 0);
    assert.equal(filterBatchJobs(batch, { status: "skipped" }).length, 0);
    assert.equal(filterBatchJobs(batch, { status: "pending" }).length, 2);
    const html = renderPatrolReviewHtml(
      { batches: model.batches },
      { activeBatch: batch, status: "all", search: "", expandedJobId: 3700 },
      { t: (_key, zh) => zh }
    );
    const jobHtml = renderedJob(html, 3700);
    assert.doesNotMatch(jobHtml, /pr-skip-box|跳过原因|跳过详情/);
    assert.match(jobHtml, /class="pr-status [^"]*">回执待核实<\/span>/);
    assert.match(jobHtml, /为防重复未自动补发，请打开原页核实/);
    assert.match(renderedJob(html, 3701), /class="pr-status [^"]*">未发送<\/span>/);
    assert.doesNotMatch(html, /待同步|delivery_logs|未确认回执不能当跳过/);
    assert.doesNotMatch(html, /data-pr-filter="skipped"[\s\S]*?<span class="pr-filter-count">[1-9]/);
  }
});

test("巡检记录：摘要不足以判定解析失败时，无发送记录的岗位仍归入未发送", () => {
  for (const summary of [
    "上限 20 · 实际招呼 0 · 零发送原因：本轮没有新插入岗位，跳过首招呼",
    "上限 20 · 实际招呼 1 · 零发送原因：无（已发送）",
    "上限 20 · 实际招呼 1 · 零发送原因：跳过岗位 501：同公司已有历史投递/沟通记录：虚构公司",
    "上限 20 · 实际招呼 未知 · 零发送原因：脚本末行不是有效 JSON",
  ]) {
    const model = buildPatrolReviewModel(stopBatchData({ summary, jobs: [stopJob(501)] }));
    const batch = model.batches.find((b) => b.id === "run-31");
    assert.equal(batch.jobs[0].greeting.state, "pending");
    assert.equal(batch.jobs[0].bucket, "not_sent");
    assert.equal(batch.greetingPending, 1);
    assert.equal(batch.greetingUnconfirmed, 0);
  }

  const other = sampleData();
  const otherModel = buildPatrolReviewModel(other);
  const run12 = otherModel.batches.find((b) => b.id === "run-12");
  assert.equal(run12.jobs.find((j) => j.id === 103).greeting.state, "pending");
  assert.equal(run12.greetingPending, 1);
  assert.equal(run12.greetingUnconfirmed, 0);
});
