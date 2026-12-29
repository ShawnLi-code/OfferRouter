import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  beijingDateKey,
  beijingYesterdayKey,
  resolveThreadKey,
  resolveRecruiterKey,
  evaluateYesterdayUnread,
  ensureUnreadFollowupSchema,
  loadUnreadFollowupLocks,
  claimUnreadFollowupAttempt,
  completeUnreadFollowup,
  listUnreadFollowupLedger,
  validateYesterdayUnreadDraft,
  generateYesterdayUnreadFollowup,
  executeYesterdayUnreadSend,
} from "../src/unread-followup.mjs";

const NOW_MS = Date.parse("2026-12-29T09:24:00+08:00");
const YESTERDAY_TS = Date.parse("2026-12-28T21:36:00+08:00");
const FIRST_GREETING_TEXT = "您好，我是李明，有三年测试经验，想应聘贵司测试工程师岗位。";
const VALID_AI_DRAFT = "您好，想再确认下这个岗位日常主要做功能测试还是接口测试偏多？";
const PROFILE_ID = "Profile 1";
const RESUME = {
  years_label: "3年",
  summary: "在虚构科技负责功能测试、接口自动化与回归测试。",
  skills: ["Playwright", "Python", "接口自动化"],
  experiences: [
    {
      company: "虚构科技",
      role: "测试工程师",
      period: "2022-2025",
      content: "负责接口自动化和回归测试，使用 Python 与 Playwright。",
    },
  ],
  projects: [],
  education: [],
  raw_text: "虚构科技 测试工程师 2022-2025 接口自动化 Python Playwright",
};

function greetingMessage(atIso = "2026-12-28T21:36:00+08:00", overrides = {}) {
  const ms = Date.parse(atIso);
  return {
    sender: "ME",
    kind: "text",
    text: FIRST_GREETING_TEXT,
    receipt: "未读",
    msg_ts_ms: ms,
    msg_date: beijingDateKey(ms),
    time_precision: "exact",
    ...overrides,
  };
}

function makeJob(overrides = {}) {
  const base = {
    id: 1,
    platform: "boss",
    company_name: "虚构网络科技",
    job_title: "测试工程师",
    salary_range: "15-25K",
    city: "北京",
    recruiter_name: "王HR",
    recruiter_id: "hr-1",
    peer: "peer-1",
    external_id: "boss-ext-1",
    status: "DELIVERED",
    platform_stage: "",
    boss_stage: "",
    boss_unread_count: 0,
    chat_messages: [greetingMessage()],
    updated_at: "2026-12-28T21:36:00+08:00",
    last_synced_at: "2026-12-28T21:40:00+08:00",
  };
  const merged = { ...base, ...overrides };
  if (overrides.chat_messages) merged.chat_messages = overrides.chat_messages;
  return merged;
}

function openTempDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "or-unread-"));
  const dbPath = path.join(dir, "router.db");
  const db = new DatabaseSync(dbPath);
  ensureUnreadFollowupSchema(db);
  t.after(() => {
    try {
      db.close();
    } catch {}
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  });
  return { db, dbPath, dir };
}

function setupDeliveryLogs(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS delivery_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id INTEGER,
      company_name TEXT NOT NULL DEFAULT '',
      normalized_company TEXT NOT NULL DEFAULT '',
      job_title TEXT NOT NULL DEFAULT '',
      track_key TEXT NOT NULL DEFAULT 'A',
      profile_id TEXT NOT NULL,
      platform TEXT NOT NULL DEFAULT 'boss',
      action TEXT NOT NULL,
      greeting_text TEXT NOT NULL DEFAULT '',
      text_sent INTEGER NOT NULL DEFAULT 0,
      image_sent INTEGER NOT NULL DEFAULT 0,
      image_status TEXT NOT NULL DEFAULT 'NONE',
      status TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '',
      proof_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
  `);
}

function countTodayDeliveriesTest(db, profileId, dateKey = "2026-12-29") {
  return db.prepare(`
    SELECT COUNT(*) AS cnt FROM delivery_logs
    WHERE profile_id = ? AND platform = 'boss' AND status = 'DELIVERED'
      AND action NOT IN ('SEND_IMAGE_ONLY', 'BOSS_HISTORY_SYNC', 'MANUAL_SYNC', 'PLATFORM_IMPORT', 'PLATFORM_SYNC', 'EMAIL_DRAFT_IMPORT')
      AND created_at LIKE ?
  `).get(profileId, `${dateKey}%`).cnt;
}

async function startMockServer(handler) {
  const state = { requests: 0, bodies: [], authHeaders: [] };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      state.requests += 1;
      state.bodies.push(body);
      state.authHeaders.push(req.headers.authorization || "");
      try {
        handler(req, res, body, state);
      } catch {
        try {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "mock handler error" }));
        } catch {}
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    server,
    port,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    state,
    close: () =>
      new Promise((resolve) => {
        try {
          server.closeAllConnections?.();
        } catch {}
        server.close(() => resolve());
      }),
  };
}

function writeJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function aiCompletion(text, model = "mock-model-1") {
  return {
    id: "chatcmpl-mock",
    object: "chat.completion",
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: JSON.stringify({ text }) },
        finish_reason: "stop",
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// AC-01
// ---------------------------------------------------------------------------

test("AC-01 北京时间自然日筛选：昨天 21:36/00:00 入选，今天 09:24/前天 23:59 排除", () => {
  assert.equal(beijingDateKey(Date.parse("2026-12-28T21:36:00+08:00")), "2026-12-28");
  // 同一 UTC 时刻在固定 UTC+8 下属于 12-29 07:00
  assert.equal(beijingDateKey(Date.parse("2026-12-28T23:00:00Z")), "2026-12-29");
  assert.equal(beijingYesterdayKey(NOW_MS), "2026-12-28");

  const yesterday2136 = evaluateYesterdayUnread(makeJob({ chat_messages: [greetingMessage("2026-12-28T21:36:00+08:00")] }), null, NOW_MS);
  assert.equal(yesterday2136.eligible, true);
  assert.equal(yesterday2136.code, "ELIGIBLE");
  assert.equal(yesterday2136.firstGreetingDateKey, "2026-12-28");

  const yesterday0000 = evaluateYesterdayUnread(makeJob({ chat_messages: [greetingMessage("2026-12-28T00:00:00+08:00")] }), null, NOW_MS);
  assert.equal(yesterday0000.eligible, true);

  const today0924 = evaluateYesterdayUnread(makeJob({ chat_messages: [greetingMessage("2026-12-29T09:24:00+08:00")] }), null, NOW_MS);
  assert.equal(today0924.eligible, false);
  assert.equal(today0924.code, "NOT_YESTERDAY");

  const beforeYesterday2359 = evaluateYesterdayUnread(makeJob({ chat_messages: [greetingMessage("2026-12-27T23:59:00+08:00")] }), null, NOW_MS);
  assert.equal(beforeYesterday2359.eligible, false);
  assert.equal(beforeYesterday2359.code, "NOT_YESTERDAY");
});

// ---------------------------------------------------------------------------
// AC-02
// ---------------------------------------------------------------------------

test("AC-02 明确未读判定：仅 BOSS 首轮明确未读入选，其余 8 类与收件箱未读全部排除", () => {
  const ok = evaluateYesterdayUnread(makeJob(), null, NOW_MS);
  assert.equal(ok.eligible, true, "仅 BOSS + 首轮明确未读应入选");

  const noReceipt = greetingMessage();
  delete noReceipt.receipt;

  const cases = [
    ["仅送达", makeJob({ chat_messages: [greetingMessage(undefined, { receipt: "送达" })] }), "RECEIPT_DELIVERED"],
    ["已送达", makeJob({ chat_messages: [greetingMessage(undefined, { receipt: "已送达" })] }), "RECEIPT_DELIVERED"],
    ["空回执", makeJob({ chat_messages: [greetingMessage(undefined, { receipt: "" })] }), "RECEIPT_UNKNOWN"],
    ["null 回执", makeJob({ chat_messages: [greetingMessage(undefined, { receipt: null })] }), "RECEIPT_UNKNOWN"],
    ["缺失回执", makeJob({ chat_messages: [noReceipt] }), "RECEIPT_UNKNOWN"],
    ["已读", makeJob({ chat_messages: [greetingMessage(undefined, { receipt: "已读" })] }), "RECEIPT_READ"],
    [
      "有 HR 回复",
      makeJob({
        chat_messages: [
          greetingMessage(),
          { sender: "HR", kind: "text", text: "您好，方便发份简历吗", msg_ts_ms: NOW_MS, msg_date: "2026-12-29", time_precision: "exact" },
        ],
      }),
      "HAS_HR_REPLY",
    ],
    ["被拒绝", makeJob({ status: "REJECTED" }), "JOB_CLOSED"],
    ["岗位已关闭", makeJob({ platform_stage: "岗位已关闭" }), "JOB_CLOSED"],
    ["岗位失效", makeJob({ job_closed: true }), "JOB_CLOSED"],
    [
      "已追加 ME 跟进消息",
      makeJob({
        chat_messages: [
          greetingMessage(),
          { sender: "ME", kind: "text", text: "您好，想再确认下岗位情况", msg_ts_ms: NOW_MS, msg_date: "2026-12-29", time_precision: "exact" },
        ],
      }),
      "ALREADY_FOLLOWED_UP",
    ],
    ["智联平台", makeJob({ platform: "zhaopin" }), "UNSUPPORTED_PLATFORM"],
    ["51job 平台", makeJob({ platform: "job51" }), "UNSUPPORTED_PLATFORM"],
    ["preview_only", makeJob({ preview_only: true }), "PREVIEW_ONLY"],
    ["收件箱有未读消息", makeJob({ boss_unread_count: 1 }), "INBOX_UNREAD"],
  ];

  for (const [name, job, expectedCode] of cases) {
    const res = evaluateYesterdayUnread(job, null, NOW_MS);
    assert.equal(res.eligible, false, `${name} 不应入选`);
    assert.equal(res.code, expectedCode, `${name} 排除原因应为 ${expectedCode}，实际 ${res.code}`);
  }
});

// ---------------------------------------------------------------------------
// AC-04
// ---------------------------------------------------------------------------

test("AC-04 AI 跟进草稿：调用恰好 1 次、prompt 含首招呼与岗位、允许最后一条为 ME、生成阶段 0 发送", async (t) => {
  const mock = await startMockServer((req, res) => {
    writeJson(res, 200, aiCompletion(VALID_AI_DRAFT, "mock-model-1"));
  });
  t.after(() => mock.close());

  const job = makeJob({ job_title: "高级测试工程师", company_name: "虚构网络科技" });
  const messages = job.chat_messages;
  assert.equal(messages[messages.length - 1].sender, "ME", "允许最后一条为我方首招呼");

  let sendCalls = 0;
  const sendFn = async () => {
    sendCalls += 1;
    return { ok: true, textSent: true };
  };

  const settings = {
    llm_base_url: mock.baseUrl,
    llm_api_key: "test-key-not-real",
    llm_model: "mock-model",
  };
  const result = await generateYesterdayUnreadFollowup({
    job,
    resume: RESUME,
    messages,
    settings,
    timeoutMs: 2000,
  });

  assert.equal(mock.state.requests, 1, "点一次「跟进一下」只能调用 AI 1 次");
  assert.equal(mock.state.authHeaders[0], "Bearer test-key-not-real");
  const requestBody = JSON.parse(mock.state.bodies[0]);
  assert.equal(requestBody.model, "mock-model");
  const prompt = requestBody.messages.map((m) => m.content).join("\n");
  assert.ok(prompt.includes(FIRST_GREETING_TEXT), "prompt 应包含我方首招呼原文");
  assert.ok(prompt.includes("高级测试工程师"), "prompt 应包含岗位名称");
  assert.ok(prompt.includes("虚构网络科技"), "prompt 应包含公司名称");

  assert.equal(result.scenario, "yesterday_unread");
  assert.equal(result.used_llm, true);
  assert.equal(result.llm_error, "");
  assert.equal(result.llm_model, "mock-model");
  assert.equal(result.response_model, "mock-model-1");
  assert.equal(result.text, VALID_AI_DRAFT);
  assert.equal(result.autoReplyAllowed, false);
  assert.equal(result.templates.length, 1);
  assert.deepEqual(result.templates[0], {
    label: "昨日未读跟进",
    tag: "AI草稿",
    text: VALID_AI_DRAFT,
  });
  assert.equal(sendCalls, 0, "生成阶段不应调用发送");
  assert.equal(messages.length, 1, "生成阶段不应改写会话消息");
});

test("AC-04 草稿护栏：重复首招呼/声称已回复/提未读没看/附简历/编造雇主/占位符/联系方式全部拒绝", () => {
  const valid = validateYesterdayUnreadDraft({
    resume: RESUME,
    firstGreeting: FIRST_GREETING_TEXT,
    draft: VALID_AI_DRAFT,
  });
  assert.equal(valid.ok, true, `合规草稿应通过，实际错误：${valid.errors.join("; ")}`);

  const badCases = [
    ["重复首招呼（完全相等）", FIRST_GREETING_TEXT],
    ["包含首招呼", `${FIRST_GREETING_TEXT}想再确认一下岗位情况。`],
    ["与首招呼高度相似（Dice>=0.72）", "您好，我是李明，有三年测试经验，想应聘贵司测试工程师岗位呀。"],
    ["声称对方已回复", "谢谢您的回复，我想再了解一下这个岗位的日常工作重点。"],
    ["提及未读/没看", "看到您还没看消息，想再提醒一下这个岗位的情况。"],
    ["提及阅读监测", "系统显示未读状态，想跟进确认下岗位是否还在招。"],
    ["附简历/声称已发简历", "我已附上简历，方便您查看我的项目经历。"],
    ["声称已发简历", "简历已发给您了，想再确认下岗位日常负责哪块业务。"],
    ["编造雇主经历", "我之前在星河互娱公司负责接口测试，想了解下贵司岗位的测试重点。"],
    ["编造无后缀雇主", "我以前在星河互娱负责测试，想确认下岗位是否还在招。"],
    ["占位符", "您好，我是{{姓名}}，想了解一下这个岗位的日常测试重点。"],
    ["联系方式", "您好，可以加我微信abc12345，方便详细沟通岗位情况。"],
    ["手机号", `您好，想了解岗位情况，可以打我电话${["138", "0013", "8000"].join("")}。`],
    ["邮箱", "您好，想了解岗位情况，可以发我邮箱 test@example.com。"],
  ];
  for (const [name, draft] of badCases) {
    const res = validateYesterdayUnreadDraft({
      resume: RESUME,
      firstGreeting: FIRST_GREETING_TEXT,
      draft,
    });
    assert.equal(res.ok, false, `${name} 应被护栏拒绝`);
    assert.ok(res.errors.length > 0, `${name} 应返回可读错误`);
  }
});

test("AC-04 AI 返回未过护栏草稿时不回退模板、不重试", async (t) => {
  const mock = await startMockServer((req, res) => {
    writeJson(res, 200, aiCompletion(FIRST_GREETING_TEXT));
  });
  t.after(() => mock.close());

  const job = makeJob();
  const result = await generateYesterdayUnreadFollowup({
    job,
    resume: RESUME,
    messages: job.chat_messages,
    settings: { llm_base_url: mock.baseUrl, llm_api_key: "k", llm_model: "mock-model" },
    timeoutMs: 2000,
  });
  assert.equal(mock.state.requests, 1, "护栏拒绝后不得重试");
  assert.equal(result.used_llm, false);
  assert.deepEqual(result.templates, []);
  assert.match(result.llm_error, /护栏/);
});

// ---------------------------------------------------------------------------
// AC-05
// ---------------------------------------------------------------------------

test("AC-05 AI 未配置 / HTTP 502 / 超时 / 空响应 / 非法 JSON 均 used_llm=false 且 templates 为空", async (t) => {
  const job = makeJob();
  const messages = job.chat_messages;

  // 未配置 AI：0 次 fetch，返回精确未配置提示
  let unconfiguredFetchCalls = 0;
  const unconfigured = await generateYesterdayUnreadFollowup({
    job,
    resume: RESUME,
    messages,
    settings: { llm_base_url: "", llm_api_key: "", llm_model: "" },
    fetchImpl: async () => {
      unconfiguredFetchCalls += 1;
      throw new Error("should not be called");
    },
  });
  assert.equal(unconfiguredFetchCalls, 0);
  assert.deepEqual(unconfigured, {
    scenario: "yesterday_unread",
    used_llm: false,
    requires_llm: true,
    intent_label: "未配置 AI 模型",
    strategy_tip: "未配置 AI 模型，可直接手写跟进内容。",
    llm_model: "",
    llm_error: "未配置 AI 模型",
    templates: [],
    autoReplyAllowed: false,
  });

  // HTTP 502
  const mock502 = await startMockServer((req, res) => {
    writeJson(res, 502, { error: "bad gateway" });
  });
  t.after(() => mock502.close());
  const res502 = await generateYesterdayUnreadFollowup({
    job,
    resume: RESUME,
    messages,
    settings: { llm_base_url: mock502.baseUrl, llm_api_key: "k", llm_model: "mock-model" },
    timeoutMs: 2000,
  });
  assert.equal(mock502.state.requests, 1);
  assert.equal(res502.used_llm, false);
  assert.deepEqual(res502.templates, []);
  assert.match(res502.llm_error, /502/);

  // 超时
  const mockTimeout = await startMockServer((req, res) => {
    setTimeout(() => {
      try {
        if (!res.writableEnded) writeJson(res, 200, aiCompletion(VALID_AI_DRAFT));
      } catch {}
    }, 400);
  });
  t.after(() => mockTimeout.close());
  const resTimeout = await generateYesterdayUnreadFollowup({
    job,
    resume: RESUME,
    messages,
    settings: { llm_base_url: mockTimeout.baseUrl, llm_api_key: "k", llm_model: "mock-model" },
    timeoutMs: 60,
  });
  assert.equal(mockTimeout.state.requests, 1, "超时后不得自动重试");
  assert.equal(resTimeout.used_llm, false);
  assert.deepEqual(resTimeout.templates, []);
  assert.match(resTimeout.llm_error, /超时/);

  // 空响应（choices 为空）
  const mockEmpty = await startMockServer((req, res) => {
    writeJson(res, 200, { id: "empty", model: "mock-model-1", choices: [] });
  });
  t.after(() => mockEmpty.close());
  const resEmpty = await generateYesterdayUnreadFollowup({
    job,
    resume: RESUME,
    messages,
    settings: { llm_base_url: mockEmpty.baseUrl, llm_api_key: "k", llm_model: "mock-model" },
    timeoutMs: 2000,
  });
  assert.equal(mockEmpty.state.requests, 1);
  assert.equal(resEmpty.used_llm, false);
  assert.deepEqual(resEmpty.templates, []);
  assert.match(resEmpty.llm_error, /为空/);

  // 非法 JSON 内容
  const mockBadJson = await startMockServer((req, res) => {
    writeJson(res, 200, {
      id: "bad-json",
      model: "mock-model-1",
      choices: [{ index: 0, message: { role: "assistant", content: "这不是 JSON" } }],
    });
  });
  t.after(() => mockBadJson.close());
  const resBadJson = await generateYesterdayUnreadFollowup({
    job,
    resume: RESUME,
    messages,
    settings: { llm_base_url: mockBadJson.baseUrl, llm_api_key: "k", llm_model: "mock-model" },
    timeoutMs: 2000,
  });
  assert.equal(mockBadJson.state.requests, 1);
  assert.equal(resBadJson.used_llm, false);
  assert.deepEqual(resBadJson.templates, []);
  assert.match(resBadJson.llm_error, /JSON/);
});

// ---------------------------------------------------------------------------
// AC-06
// ---------------------------------------------------------------------------

test("AC-06 发送前即时复核发现已读 / 新增 HR 回复 / 风控：0 次 sendFn，已读与回复释放占位为 CANCELLED", async (t) => {
  const { db } = openTempDb(t);
  const replyText = "您好，想再确认下这个岗位日常主要做功能测试还是接口测试偏多？";

  // 1) 复核发现已读
  const jobRead = makeJob({ id: 101, external_id: "boss-ext-101", peer: "peer-101" });
  let sendCallsRead = 0;
  const readRes = await executeYesterdayUnreadSend({
    sqliteDb: db,
    job: jobRead,
    profileId: PROFILE_ID,
    replyText,
    confirmed: true,
    expectedMessages: jobRead.chat_messages,
    recheckFn: async (job) => ({
      ok: true,
      job: { ...job, chat_messages: [{ ...job.chat_messages[0], receipt: "已读" }] },
    }),
    sendFn: async () => {
      sendCallsRead += 1;
      return { ok: true, textSent: true };
    },
    nowMs: NOW_MS,
  });
  assert.equal(sendCallsRead, 0, "复核发现已读时 sendFn 必须为 0 次");
  assert.equal(readRes.statusCode, 409);
  assert.equal(readRes.ok, false);
  assert.equal(readRes.code, "FOLLOWUP_NO_LONGER_ELIGIBLE");
  assert.equal(readRes.ledgerStatus, "CANCELLED");
  assert.equal(readRes.removeFromList, true);
  let ledger = listUnreadFollowupLedger(db, PROFILE_ID);
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].status, "CANCELLED");
  assert.equal(loadUnreadFollowupLocks(db, PROFILE_ID).rows.length, 0, "CANCELLED 应释放唯一占位");

  // 2) 复核发现新增 HR 回复
  const jobReply = makeJob({ id: 102, external_id: "boss-ext-102", peer: "peer-102" });
  let sendCallsReply = 0;
  const replyRes = await executeYesterdayUnreadSend({
    sqliteDb: db,
    job: jobReply,
    profileId: PROFILE_ID,
    replyText,
    confirmed: true,
    expectedMessages: jobReply.chat_messages,
    recheckFn: async (job) => ({
      ok: true,
      messages: [
        ...job.chat_messages,
        { sender: "HR", kind: "text", text: "还在招，方便聊聊吗", msg_ts_ms: NOW_MS, msg_date: "2026-12-29", time_precision: "exact" },
      ],
    }),
    sendFn: async () => {
      sendCallsReply += 1;
      return { ok: true, textSent: true };
    },
    nowMs: NOW_MS,
  });
  assert.equal(sendCallsReply, 0, "复核发现新增 HR 回复时 sendFn 必须为 0 次");
  assert.equal(replyRes.statusCode, 409);
  assert.equal(replyRes.code, "FOLLOWUP_NO_LONGER_ELIGIBLE");
  assert.equal(replyRes.ledgerStatus, "CANCELLED");
  assert.equal(replyRes.removeFromList, true);
  ledger = listUnreadFollowupLedger(db, PROFILE_ID);
  assert.equal(ledger.find((r) => r.jobId === 102)?.status, "CANCELLED");

  // 3) 复核抛出风控/验证码 → UNKNOWN 永久锁定，0 发送
  const jobRisk = makeJob({ id: 103, external_id: "boss-ext-103", peer: "peer-103" });
  let sendCallsRisk = 0;
  const riskRes = await executeYesterdayUnreadSend({
    sqliteDb: db,
    job: jobRisk,
    profileId: PROFILE_ID,
    replyText,
    confirmed: true,
    expectedMessages: jobRisk.chat_messages,
    recheckFn: async () => {
      const err = new Error("触发验证码 VERIFICATION_REQUIRED");
      err.code = "VERIFICATION_REQUIRED";
      throw err;
    },
    sendFn: async () => {
      sendCallsRisk += 1;
      return { ok: true, textSent: true };
    },
    nowMs: NOW_MS,
  });
  assert.equal(sendCallsRisk, 0);
  assert.ok([409, 429].includes(riskRes.statusCode));
  assert.equal(riskRes.ok, false);
  assert.equal(riskRes.ledgerStatus, "UNKNOWN");
  assert.equal(riskRes.locked, true);
  ledger = listUnreadFollowupLedger(db, PROFILE_ID);
  assert.equal(ledger.find((r) => r.jobId === 103)?.status, "UNKNOWN");

  // 4) 已 CANCELLED 的会话可重新占位（确认占位确实释放）
  const reclaim = claimUnreadFollowupAttempt(db, {
    profileId: PROFILE_ID,
    platform: "boss",
    jobId: jobRead.id,
    threadKey: resolveThreadKey(jobRead),
    recruiterKey: resolveRecruiterKey(jobRead),
    firstGreetingDate: "2026-12-28",
    draftText: replyText,
    receiptBefore: "未读",
    nowMs: NOW_MS,
  });
  assert.equal(reclaim.ok, true);
  completeUnreadFollowup(db, reclaim.ledgerId, { status: "CANCELLED", reason: "test cleanup" });
});

// ---------------------------------------------------------------------------
// AC-08
// ---------------------------------------------------------------------------

test("AC-08 快速双击/并发：仅 1 次 sendFn，第 2 次 409；成功不增加今日首投计数", async (t) => {
  const { db } = openTempDb(t);
  setupDeliveryLogs(db);
  const insertLog = db.prepare(`
    INSERT INTO delivery_logs (job_id, company_name, job_title, track_key, profile_id, platform, action, status, created_at)
    VALUES (?, ?, ?, 'A', ?, 'boss', 'FIRST_GREETING', 'DELIVERED', ?)
  `);
  insertLog.run(1, "虚构网络科技", "测试工程师", PROFILE_ID, "2026-12-29T01:00:00.000Z");
  insertLog.run(2, "虚构网络科技", "测试工程师", PROFILE_ID, "2026-12-29T02:00:00.000Z");
  assert.equal(countTodayDeliveriesTest(db, PROFILE_ID), 2);

  const job = makeJob({ id: 201, external_id: "boss-ext-201", peer: "peer-201" });
  const replyText = "您好，想再确认下这个岗位日常主要做功能测试还是接口测试偏多？";
  let sendCalls = 0;
  let persistCalls = 0;
  let persistedPayload = null;
  const common = {
    sqliteDb: db,
    job,
    profileId: PROFILE_ID,
    replyText,
    confirmed: true,
    expectedMessages: job.chat_messages,
    recheckFn: async (j) => {
      await new Promise((r) => setTimeout(r, 25));
      return { ok: true, job: j };
    },
    sendFn: async () => {
      sendCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return { ok: true, textSent: true, status: "SENT" };
    },
    persistSentMessageFn: async (payload) => {
      persistCalls += 1;
      persistedPayload = payload;
    },
    nowMs: NOW_MS,
  };

  const [r1, r2] = await Promise.all([
    executeYesterdayUnreadSend(common),
    executeYesterdayUnreadSend(common),
  ]);
  const results = [r1, r2];
  const okResults = results.filter((r) => r.statusCode === 200);
  const conflictResults = results.filter((r) => r.statusCode === 409);
  assert.equal(okResults.length, 1, "并发双击只能成功 1 次");
  assert.equal(conflictResults.length, 1, "并发双击第 2 次必须 409");
  assert.equal(sendCalls, 1, "并发双击只能调用 sendFn 1 次");
  assert.equal(persistCalls, 1, "成功后只持久化 1 条 ME 消息");
  assert.equal(okResults[0].ok, true);
  assert.equal(okResults[0].code, "SENT");
  assert.equal(okResults[0].ledgerStatus, "SENT");
  assert.equal(okResults[0].countsAsNewDelivery, false);
  assert.equal(okResults[0].sentMessage.sender, "ME");
  assert.equal(okResults[0].sentMessage.text, replyText);
  assert.equal(persistedPayload.replyText, replyText);
  assert.equal(persistedPayload.ledger.status, "SENT");

  // 顺序重试第 3 次
  const r3 = await executeYesterdayUnreadSend(common);
  assert.equal(r3.statusCode, 409);
  assert.equal(sendCalls, 1, "已发送后再次确认不得再次调用 sendFn");
  assert.equal(persistCalls, 1);

  const ledger = listUnreadFollowupLedger(db, PROFILE_ID);
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].status, "SENT");
  assert.equal(ledger[0].threadKey, resolveThreadKey(job));
  assert.equal(ledger[0].recruiterKey, resolveRecruiterKey(job));

  // 今日首投计数 0 增量，且不写入任何 delivery_logs
  assert.equal(countTodayDeliveriesTest(db, PROFILE_ID), 2, "跟进不得计入今日新增投递数/首招呼数");
  const totalLogs = db.prepare("SELECT COUNT(*) AS cnt FROM delivery_logs").get().cnt;
  assert.equal(totalLogs, 2, "跟进不得向 delivery_logs 写入首投/DELIVERED 行");
});

test("AC-08 直接占位冲突：并发 PENDING=IN_FLIGHT，未知锁=LOCKED_UNKNOWN，已发=ALREADY_FOLLOWED_UP", (t) => {
  const { db } = openTempDb(t);
  const job = makeJob({ id: 301, external_id: "boss-ext-301", peer: "peer-301" });
  const params = {
    profileId: PROFILE_ID,
    platform: "boss",
    jobId: job.id,
    threadKey: resolveThreadKey(job),
    recruiterKey: resolveRecruiterKey(job),
    firstGreetingDate: "2026-12-28",
    draftText: "跟进内容",
    receiptBefore: "未读",
    nowMs: NOW_MS,
  };
  const first = claimUnreadFollowupAttempt(db, params);
  assert.equal(first.ok, true);
  assert.equal(first.status, "PENDING");

  const second = claimUnreadFollowupAttempt(db, params);
  assert.equal(second.ok, false);
  assert.equal(second.code, "IN_FLIGHT");
  assert.equal(second.existing.id, first.ledgerId);

  // 同招聘者另一个岗位也冲突
  const otherJob = makeJob({ id: 302, external_id: "boss-ext-302", peer: "peer-301", recruiter_id: "hr-1" });
  const crossJob = claimUnreadFollowupAttempt(db, {
    ...params,
    jobId: otherJob.id,
    threadKey: resolveThreadKey(otherJob),
  });
  assert.equal(crossJob.ok, false);
  assert.equal(crossJob.code, "IN_FLIGHT");
  assert.equal(crossJob.existing.id, first.ledgerId);

  completeUnreadFollowup(db, first.ledgerId, { status: "UNKNOWN", receiptAfter: "VERIFICATION_REQUIRED", reason: "risk", nowMs: NOW_MS });
  const afterUnknown = claimUnreadFollowupAttempt(db, params);
  assert.equal(afterUnknown.ok, false);
  assert.equal(afterUnknown.code, "LOCKED_UNKNOWN");

  // 另一条已 SENT 的线程：重复占位返回 ALREADY_FOLLOWED_UP
  const sentJob = makeJob({ id: 303, external_id: "boss-ext-303", peer: "peer-303" });
  const sentClaim = claimUnreadFollowupAttempt(db, {
    ...params,
    jobId: sentJob.id,
    threadKey: resolveThreadKey(sentJob),
    recruiterKey: resolveRecruiterKey(sentJob),
  });
  assert.equal(sentClaim.ok, true);
  completeUnreadFollowup(db, sentClaim.ledgerId, { status: "SENT", receiptAfter: "已送达", nowMs: NOW_MS });
  const afterSent = claimUnreadFollowupAttempt(db, {
    ...params,
    jobId: sentJob.id,
    threadKey: resolveThreadKey(sentJob),
    recruiterKey: resolveRecruiterKey(sentJob),
  });
  assert.equal(afterSent.ok, false);
  assert.equal(afterSent.code, "ALREADY_FOLLOWED_UP");
});

test("AC-08 重启后防重：关闭并重新打开同一 SQLite 文件，SENT 与 UNKNOWN 锁定均保持", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "or-unread-restart-"));
  const dbPath = path.join(dir, "router.db");
  const replyText = "您好，想再确认下这个岗位日常主要做功能测试还是接口测试偏多？";
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  });

  const jobSent = makeJob({ id: 401, external_id: "boss-ext-401", peer: "peer-401" });
  const jobUnknown = makeJob({ id: 402, external_id: "boss-ext-402", peer: "peer-402" });
  let sendCalls = 0;

  {
    const db = new DatabaseSync(dbPath);
    ensureUnreadFollowupSchema(db);
    const sentRes = await executeYesterdayUnreadSend({
      sqliteDb: db,
      job: jobSent,
      profileId: PROFILE_ID,
      replyText,
      confirmed: true,
      expectedMessages: jobSent.chat_messages,
      recheckFn: async (j) => ({ ok: true, job: j }),
      sendFn: async () => {
        sendCalls += 1;
        return { ok: true, textSent: true };
      },
      nowMs: NOW_MS,
    });
    assert.equal(sentRes.statusCode, 200);
    assert.equal(sentRes.ledgerStatus, "SENT");

    const unknownRes = await executeYesterdayUnreadSend({
      sqliteDb: db,
      job: jobUnknown,
      profileId: PROFILE_ID,
      replyText,
      confirmed: true,
      expectedMessages: jobUnknown.chat_messages,
      recheckFn: async (j) => ({ ok: true, job: j }),
      sendFn: async () => {
        sendCalls += 1;
        return { ok: false, status: "VERIFICATION_REQUIRED", textSent: false, message: "触发风控验证" };
      },
      nowMs: NOW_MS,
    });
    assert.equal(unknownRes.statusCode, 409);
    assert.equal(unknownRes.code, "FOLLOWUP_RESULT_UNKNOWN_LOCKED");
    assert.equal(unknownRes.ledgerStatus, "UNKNOWN");
    assert.equal(unknownRes.locked, true);
    db.close();
  }

  // 重启：重新打开同一文件
  const reopened = new DatabaseSync(dbPath);
  t.after(() => {
    try {
      reopened.close();
    } catch {}
  });
  ensureUnreadFollowupSchema(reopened);
  const locks = loadUnreadFollowupLocks(reopened, PROFILE_ID, "boss");
  assert.equal(locks.rows.length, 2);
  assert.equal(locks.threadStatuses[resolveThreadKey(jobSent)], "SENT");
  assert.equal(locks.threadStatuses[resolveThreadKey(jobUnknown)], "UNKNOWN");
  const ledger = listUnreadFollowupLedger(reopened, PROFILE_ID);
  assert.equal(ledger.find((r) => r.jobId === 401)?.status, "SENT");
  assert.equal(ledger.find((r) => r.jobId === 402)?.status, "UNKNOWN");

  const callsBeforeRetry = sendCalls;
  const retrySent = await executeYesterdayUnreadSend({
    sqliteDb: reopened,
    job: jobSent,
    profileId: PROFILE_ID,
    replyText,
    confirmed: true,
    recheckFn: async (j) => ({ ok: true, job: j }),
    sendFn: async () => {
      sendCalls += 1;
      return { ok: true, textSent: true };
    },
    nowMs: NOW_MS,
  });
  assert.equal(retrySent.statusCode, 409);
  assert.equal(retrySent.code, "ALREADY_FOLLOWED_UP");

  const retryUnknown = await executeYesterdayUnreadSend({
    sqliteDb: reopened,
    job: jobUnknown,
    profileId: PROFILE_ID,
    replyText,
    confirmed: true,
    recheckFn: async (j) => ({ ok: true, job: j }),
    sendFn: async () => {
      sendCalls += 1;
      return { ok: true, textSent: true };
    },
    nowMs: NOW_MS,
  });
  assert.equal(retryUnknown.statusCode, 409);
  assert.equal(retryUnknown.code, "LOCKED_UNKNOWN");
  assert.equal(retryUnknown.locked, true);
  assert.equal(sendCalls, callsBeforeRetry, "重启后 SENT/UNKNOWN 都不得自动重试");
});

test("AC-08 超时异常未知回执写 UNKNOWN 锁定；同招聘者跨岗位防重拦截", async (t) => {
  const { db } = openTempDb(t);
  const replyText = "您好，想再确认下这个岗位日常主要做功能测试还是接口测试偏多？";

  // 发送超时异常 → UNKNOWN 永久锁定
  const jobTimeout = makeJob({ id: 501, external_id: "boss-ext-501", peer: "peer-501" });
  let sendCallsTimeout = 0;
  const timeoutRes = await executeYesterdayUnreadSend({
    sqliteDb: db,
    job: jobTimeout,
    profileId: PROFILE_ID,
    replyText,
    confirmed: true,
    expectedMessages: jobTimeout.chat_messages,
    recheckFn: async (j) => ({ ok: true, job: j }),
    sendFn: async () => {
      sendCallsTimeout += 1;
      throw new Error("send timeout after 15000ms");
    },
    nowMs: NOW_MS,
  });
  assert.equal(sendCallsTimeout, 1);
  assert.equal(timeoutRes.statusCode, 409);
  assert.equal(timeoutRes.code, "FOLLOWUP_RESULT_UNKNOWN_LOCKED");
  assert.equal(timeoutRes.ledgerStatus, "UNKNOWN");
  assert.equal(timeoutRes.locked, true);

  const retryTimeout = await executeYesterdayUnreadSend({
    sqliteDb: db,
    job: jobTimeout,
    profileId: PROFILE_ID,
    replyText,
    confirmed: true,
    recheckFn: async (j) => ({ ok: true, job: j }),
    sendFn: async () => {
      sendCallsTimeout += 1;
      return { ok: true, textSent: true };
    },
    nowMs: NOW_MS,
  });
  assert.equal(retryTimeout.statusCode, 409);
  assert.equal(retryTimeout.code, "LOCKED_UNKNOWN");
  assert.equal(sendCallsTimeout, 1, "超时未知锁定后不得自动重试");

  // 同招聘者（相同 peer/recruiterKey）另一个岗位 → 跨岗防重
  const jobA = makeJob({
    id: 502,
    external_id: "boss-ext-502-a",
    peer: "peer-shared",
    recruiter_id: "hr-shared",
    job_title: "测试工程师",
  });
  const jobB = makeJob({
    id: 503,
    external_id: "boss-ext-503-b",
    peer: "peer-shared",
    recruiter_id: "hr-shared",
    job_title: "自动化测试工程师",
  });
  assert.notEqual(resolveThreadKey(jobA), resolveThreadKey(jobB), "两个岗位应属于不同会话");
  assert.equal(resolveRecruiterKey(jobA), resolveRecruiterKey(jobB), "两个岗位应属于同一招聘者");

  let sendCallsShared = 0;
  const okRes = await executeYesterdayUnreadSend({
    sqliteDb: db,
    job: jobA,
    profileId: PROFILE_ID,
    replyText,
    confirmed: true,
    expectedMessages: jobA.chat_messages,
    recheckFn: async (j) => ({ ok: true, job: j }),
    sendFn: async () => {
      sendCallsShared += 1;
      return { ok: true, textSent: true };
    },
    nowMs: NOW_MS,
  });
  assert.equal(okRes.statusCode, 200);
  assert.equal(sendCallsShared, 1);

  const crossRes = await executeYesterdayUnreadSend({
    sqliteDb: db,
    job: jobB,
    profileId: PROFILE_ID,
    replyText,
    confirmed: true,
    expectedMessages: jobB.chat_messages,
    recheckFn: async (j) => ({ ok: true, job: j }),
    sendFn: async () => {
      sendCallsShared += 1;
      return { ok: true, textSent: true };
    },
    nowMs: NOW_MS,
  });
  assert.equal(crossRes.statusCode, 409);
  assert.equal(crossRes.code, "ALREADY_FOLLOWED_UP");
  assert.equal(sendCallsShared, 1, "同招聘者跨岗位不得再次发送");
});

test("AC-08 前置校验：未确认 400、空正文 400、熔断 429、非资格 409，均 0 发送", async (t) => {
  const { db } = openTempDb(t);
  const job = makeJob({ id: 601, external_id: "boss-ext-601", peer: "peer-601" });
  const replyText = "您好，想再确认下岗位日常主要做功能测试还是接口测试偏多？";
  let sendCalls = 0;
  const sendFn = async () => {
    sendCalls += 1;
    return { ok: true, textSent: true };
  };
  const base = {
    sqliteDb: db,
    job,
    profileId: PROFILE_ID,
    replyText,
    confirmed: true,
    recheckFn: async (j) => ({ ok: true, job: j }),
    sendFn,
    nowMs: NOW_MS,
  };

  const unconfirmed = await executeYesterdayUnreadSend({ ...base, confirmed: false });
  assert.equal(unconfirmed.statusCode, 400);
  assert.equal(unconfirmed.code, "CONFIRMATION_REQUIRED");

  const empty = await executeYesterdayUnreadSend({ ...base, replyText: "   " });
  assert.equal(empty.statusCode, 400);
  assert.equal(empty.code, "INVALID_REPLY");

  const tooLong = await executeYesterdayUnreadSend({ ...base, replyText: "好".repeat(301) });
  assert.equal(tooLong.statusCode, 400);
  assert.equal(tooLong.code, "INVALID_REPLY");

  const breaker = await executeYesterdayUnreadSend({ ...base, breakerActive: true });
  assert.equal(breaker.statusCode, 429);
  assert.equal(breaker.code, "BREAKER_ACTIVE");

  const notEligibleJob = makeJob({
    id: 602,
    external_id: "boss-ext-602",
    peer: "peer-602",
    chat_messages: [greetingMessage(undefined, { receipt: "送达" })],
  });
  const notEligible = await executeYesterdayUnreadSend({ ...base, job: notEligibleJob, expectedMessages: notEligibleJob.chat_messages });
  assert.equal(notEligible.statusCode, 409);
  assert.equal(notEligible.code, "FOLLOWUP_NO_LONGER_ELIGIBLE");
  assert.equal(notEligible.detailCode, "RECEIPT_DELIVERED");

  assert.equal(sendCalls, 0, "所有前置失败都不得调用 sendFn");
  assert.equal(listUnreadFollowupLedger(db, PROFILE_ID).length, 0, "前置失败不应留下账本占位");
});

// ---------------------------------------------------------------------------
// AC-09
// ---------------------------------------------------------------------------

test("AC-09 真实消息时间衔接：synced_at/updated_at 为今天但首招呼 msg_ts_ms 为昨天仍入选", () => {
  const job = makeJob({
    updated_at: "2026-12-29T09:13:00+08:00",
    last_synced_at: "2026-12-29T09:13:00+08:00",
    chat_messages: [
      {
        sender: "ME",
        kind: "text",
        text: FIRST_GREETING_TEXT,
        receipt: "未读",
        msg_ts_ms: YESTERDAY_TS,
        msg_date: "2026-12-28",
        time_precision: "exact",
        fetched_at: "2026-12-29T09:13:00+08:00",
      },
    ],
  });
  const res = evaluateYesterdayUnread(job, null, NOW_MS);
  assert.equal(res.eligible, true);
  assert.equal(res.firstGreetingDateKey, "2026-12-28");
  assert.notEqual(res.firstGreetingDateKey, beijingDateKey(NOW_MS));

  // 只有真实 msg_date=昨天、无 msg_ts_ms 也可识别
  const dateOnlyJob = makeJob({
    updated_at: "2026-12-29T09:13:00+08:00",
    last_synced_at: "2026-12-29T09:13:00+08:00",
    chat_messages: [
      {
        sender: "ME",
        kind: "text",
        text: FIRST_GREETING_TEXT,
        receipt: "未读",
        msg_ts_ms: null,
        msg_date: "2026-12-28",
        time_precision: "date_only",
        fetched_at: "2026-12-29T09:13:00+08:00",
      },
    ],
  });
  assert.equal(evaluateYesterdayUnread(dateOnlyJob, null, NOW_MS).eligible, true);

  // 真实消息时间未知时绝不回退 updated_at / last_synced_at / fetched_at
  const unknownTimeJob = makeJob({
    updated_at: "2026-12-29T09:13:00+08:00",
    last_synced_at: "2026-12-29T09:13:00+08:00",
    chat_messages: [
      {
        sender: "ME",
        kind: "text",
        text: FIRST_GREETING_TEXT,
        receipt: "未读",
        msg_ts_ms: null,
        msg_date: null,
        time: "09:13",
        time_precision: "unknown",
        fetched_at: "2026-12-29T09:13:00+08:00",
      },
    ],
  });
  const unknownRes = evaluateYesterdayUnread(unknownTimeJob, null, NOW_MS);
  assert.equal(unknownRes.eligible, false);
  assert.equal(unknownRes.code, "TIME_UNKNOWN");
});

test("账本 schema：创建 unread_followup_ledger 与两个 partial unique index", (t) => {
  const { db } = openTempDb(t);
  const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='unread_followup_ledger'").get();
  assert.ok(table, "unread_followup_ledger 表应存在");
  const indexes = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='unread_followup_ledger'").all();
  const byName = Object.fromEntries(indexes.map((i) => [i.name, i.sql || ""]));
  assert.ok(byName.idx_unread_followup_active_thread, "缺少 idx_unread_followup_active_thread");
  assert.ok(byName.idx_unread_followup_active_recruiter, "缺少 idx_unread_followup_active_recruiter");
  assert.match(byName.idx_unread_followup_active_thread, /WHERE status IN \('PENDING','SENT','UNKNOWN'\)/);
  assert.match(byName.idx_unread_followup_active_recruiter, /WHERE recruiter_key != '' AND status IN \('PENDING','SENT','UNKNOWN'\)/);
});
