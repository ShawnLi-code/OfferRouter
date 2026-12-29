import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  classifyDeliveryLogForHistory,
  evaluateHistoryConflicts,
  normalizeCompanyCanonical,
} from "../src/history-guard.mjs";

const GATE = fileURLToPath(new URL("../scripts/offer-gate.mjs", import.meta.url));
const NOW = "2026-12-23T10:00:00+08:00";
const LATER = "2026-12-23T10:04:00+08:00";
const SEARCH_AT = "2026-12-23T09:00:00+08:00";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "offerrouter-history-guard-"));
process.env.OFFERROUTER_DATA_DIR = tmpDir;
process.env.BOSS_ROUTER_DATA_DIR = tmpDir;
process.env.ROUTER_DB_PATH = path.join(tmpDir, "router.db");
const dbMod = await import("../src/db.mjs");

test.after(() => {
  try { dbMod.db.close(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

function makeGateRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "offerrouter-history-gate-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function gate(root, payload, now = NOW) {
  const res = spawnSync(process.execPath, [GATE], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    timeout: 15_000,
    env: { ...process.env, LOCALAPPDATA: root, OFFER_GATE_NOW: now },
  });
  let json = null;
  try { json = JSON.parse(res.stdout); } catch {}
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

function gateLedger(root) {
  const file = path.join(root, "OfferRouter", "data", "offer-gate", "ledger.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
}

function gateBase(overrides = {}) {
  return {
    action: "reserve",
    searchAt: SEARCH_AT,
    jobId: "history-job-001",
    hrId: "history-hr-001",
    company: "虚构历史防重科技有限公司",
    title: "内容编辑",
    city: "杭州",
    jd: "负责撰写文案",
    salary: "面议",
    historyClear: true,
    targetVerified: true,
    accountVerified: true,
    fresh: true,
    newChat: true,
    policy: {
      platform: "nowcoder",
      allowAnyRole: true,
      allowAnySalary: true,
      allowAnyCity: true,
    },
    ...overrides,
  };
}

function addJob(company, suffix, title = "自动化测试工程师") {
  return dbMod.upsertJob({
    external_id: `history-guard-${suffix}`,
    job_title: title,
    company_name: company,
    city: "深圳",
    salary_range: "10-12K",
  });
}

function addLog(job, company, entry) {
  return dbMod.addDeliveryLog({
    job_id: job.id,
    company_name: company,
    job_title: job.job_title || "自动化测试工程师",
    track_key: "A",
    profile_id: "Profile 1",
    platform: "boss",
    action: "AUTO_SEND",
    greeting_text: "",
    text_sent: false,
    image_sent: false,
    image_status: "NONE",
    status: "PREPARED",
    detail: "",
    ...entry,
  });
}

test("Gate: 明确未发送 not_submitted 后可重新 check/reserve 同岗位与同公司", (t) => {
  const outcomes = ["OFFLINE", "PREPARED_HANDOFF", "LIMIT", "AUTH_EXPIRED", "VERIFICATION_REQUIRED"];
  for (const outcome of outcomes) {
    const root = makeGateRoot(t);
    const input = gateBase({
      company: `虚构未发送${outcome}有限公司`,
      jobId: `job-${outcome}`,
      hrId: `hr-${outcome}`,
    });
    const reserved = gate(root, input, NOW);
    assert.equal(reserved.status, 0, `${outcome}: ${reserved.stdout}${reserved.stderr}`);
    const ticket = reserved.json.ticket;
    const receipt = gate(root, {
      action: "receipt",
      ticket,
      status: "not_submitted",
      submitted: false,
      outcome,
    }, NOW);
    assert.equal(receipt.status, 0, `${outcome}: ${receipt.stdout}${receipt.stderr}`);
    assert.equal(receipt.json.ok, true);
    assert.equal(receipt.json.unlocked, true);

    const saved = gateLedger(root);
    assert.equal(saved.reservations[ticket].status, "not_submitted");
    assert.equal(Object.keys(saved.dedupe).length, 0, `${outcome} dedupe should be released`);

    const sameJobCheck = gate(root, { ...input, action: "check" }, LATER);
    assert.equal(sameJobCheck.status, 0, `${outcome} check: ${sameJobCheck.stdout}${sameJobCheck.stderr}`);
    assert.equal(sameJobCheck.json.ok, true);

    const sameCompanyCheck = gate(root, {
      ...input,
      action: "check",
      jobId: `job-other-${outcome}`,
      hrId: `hr-other-${outcome}`,
    }, LATER);
    assert.equal(sameCompanyCheck.status, 0, `${outcome} company check: ${sameCompanyCheck.stdout}${sameCompanyCheck.stderr}`);
    assert.equal(sameCompanyCheck.json.ok, true);

    const sameJobReserve = gate(root, input, LATER);
    assert.equal(sameJobReserve.status, 0, `${outcome} reserve: ${sameJobReserve.stdout}${sameJobReserve.stderr}`);
    assert.equal(sameJobReserve.json.ok, true);
    assert.notEqual(sameJobReserve.json.ticket, ticket);

    // Same company, different job/HR reserve in a fresh ledger.
    const root2 = makeGateRoot(t);
    const first2 = gate(root2, input, NOW);
    assert.equal(first2.status, 0, first2.stdout + first2.stderr);
    const receipt2 = gate(root2, {
      action: "receipt",
      ticket: first2.json.ticket,
      status: "not_submitted",
      submitted: false,
      outcome,
    }, NOW);
    assert.equal(receipt2.status, 0, receipt2.stdout + receipt2.stderr);
    const sameCompanyReserve = gate(root2, {
      ...input,
      jobId: `job-company-${outcome}`,
      hrId: `hr-company-${outcome}`,
    }, LATER);
    assert.equal(sameCompanyReserve.status, 0, `${outcome} company reserve: ${sameCompanyReserve.stdout}${sameCompanyReserve.stderr}`);
    assert.equal(sameCompanyReserve.json.ok, true);
  }
});

test("Gate: ALREADY_CONTACTED 解除 PENDING 但保留同公司/同岗位/同 HR 防重", (t) => {
  const root = makeGateRoot(t);
  const input = gateBase({
    company: "虚构已沟通有限公司",
    jobId: "job-already-1",
    hrId: "hr-already-1",
  });
  const reserved = gate(root, input, NOW);
  assert.equal(reserved.status, 0, reserved.stdout + reserved.stderr);
  const ticket = reserved.json.ticket;
  const receipt = gate(root, {
    action: "receipt",
    ticket,
    status: "not_submitted",
    submitted: false,
    outcome: "ALREADY_CONTACTED",
  }, NOW);
  assert.equal(receipt.status, 0, receipt.stdout + receipt.stderr);
  assert.equal(receipt.json.ok, true);
  assert.equal(receipt.json.unlocked, true);

  const saved = gateLedger(root);
  const record = saved.reservations[ticket];
  assert.equal(record.status, "already_contacted");
  assert.equal(saved.dedupe[record.dedupeKey], ticket, "ALREADY_CONTACTED must keep dedupe");

  assert.equal(gate(root, { action: "manualStatus" }, LATER).json.ok, true);

  const sameJob = gate(root, input, LATER);
  assert.equal(sameJob.status, 1);
  assert.equal(sameJob.json.code, "DUPLICATE");
  assert.equal(sameJob.json.details.existingTicket, ticket);

  const sameCompany = gate(root, {
    ...input,
    jobId: "job-already-2",
    hrId: "hr-already-2",
  }, LATER);
  assert.equal(sameCompany.status, 1);
  assert.equal(sameCompany.json.code, "DUPLICATE");

  const sameHr = gate(root, {
    ...input,
    company: "另一家虚构公司有限公司",
    jobId: "job-already-3",
  }, LATER);
  assert.equal(sameHr.status, 1);
  assert.equal(sameHr.json.code, "DUPLICATE");

  const otherCompany = gate(root, {
    ...input,
    company: "虚构其他公司有限公司",
    jobId: "job-already-4",
    hrId: "hr-already-4",
  }, LATER);
  assert.equal(otherCompany.status, 0, otherCompany.stdout + otherCompany.stderr);
  assert.equal(otherCompany.json.ok, true);
});

test("Gate: unknown 回执后严格阻断，不放行", (t) => {
  const root = makeGateRoot(t);
  const input = gateBase({
    company: "虚构未知回执有限公司",
    jobId: "job-unknown-1",
    hrId: "hr-unknown-1",
  });
  const reserved = gate(root, input, NOW);
  assert.equal(reserved.status, 0, reserved.stdout + reserved.stderr);
  const ticket = reserved.json.ticket;
  const unknown = gate(root, { action: "receipt", ticket, status: "unknown" }, NOW);
  assert.equal(unknown.status, 0, unknown.stdout + unknown.stderr);
  assert.equal(unknown.json.unlocked, false);
  assert.equal(gateLedger(root).reservations[ticket].uncertain, true);

  const sameJob = gate(root, input, LATER);
  assert.equal(sameJob.status, 1);
  assert.equal(sameJob.json.code, "DUPLICATE");

  const sameCompany = gate(root, {
    ...input,
    jobId: "job-unknown-2",
    hrId: "hr-unknown-2",
  }, LATER);
  assert.equal(sameCompany.status, 1);
  assert.equal(sameCompany.json.code, "DUPLICATE");

  const otherCompany = gate(root, {
    ...input,
    company: "虚构其他未知测试有限公司",
    jobId: "job-unknown-3",
    hrId: "hr-unknown-3",
  }, LATER);
  assert.equal(otherCompany.status, 1);
  assert.equal(otherCompany.json.code, "PENDING");
  assert.equal(gate(root, { action: "manualStatus" }, LATER).json.code, "PENDING");
});

test("Gate: sent 回执后同岗位与同公司继续严格防重", (t) => {
  const root = makeGateRoot(t);
  const input = gateBase({
    company: "虚构已发送有限公司",
    jobId: "job-sent-1",
    hrId: "hr-sent-1",
  });
  const reserved = gate(root, input, NOW);
  assert.equal(reserved.status, 0, reserved.stdout + reserved.stderr);
  const ticket = reserved.json.ticket;
  const sent = gate(root, { action: "receipt", ticket, status: "sent" }, NOW);
  assert.equal(sent.status, 0, sent.stdout + sent.stderr);

  const sameJob = gate(root, input, LATER);
  assert.equal(sameJob.status, 1);
  assert.equal(sameJob.json.code, "DUPLICATE");
  assert.equal(sameJob.json.details.existingTicket, ticket);

  const sameCompany = gate(root, {
    ...input,
    jobId: "job-sent-2",
    hrId: "hr-sent-2",
  }, LATER);
  assert.equal(sameCompany.status, 1);
  assert.equal(sameCompany.json.code, "DUPLICATE");

  const otherCompany = gate(root, {
    ...input,
    company: "虚构发送后其他有限公司",
    jobId: "job-sent-3",
    hrId: "hr-sent-3",
  }, LATER);
  assert.equal(otherCompany.status, 0, otherCompany.stdout + otherCompany.stderr);
});

test("History guard: 非真实发送/关闭岗位不误拦，真实与未知记录正确分类", () => {
  const company = "星辰虚构科技有限公司";
  const job = addJob(company, "nonblock-1");
  const otherJob = addJob(company, "nonblock-2", "测试开发工程师");
  addLog(job, company, {
    action: "EMAIL_DRAFT_IMPORT",
    status: "DRAFT",
    detail: "邮件草稿",
  });
  addLog(job, company, {
    action: "AUTO_SEND",
    status: "FAILED",
    detail: "网络超时，未发送",
  });
  addLog(job, company, {
    action: "PREFILL_HANDOFF",
    status: "PREPARED",
    detail: "已预填招呼，请确认后发送",
  });
  addLog(otherJob, company, {
    action: "AUTO_APPLY",
    status: "OFFLINE",
    detail: "职位已下线",
  });
  addLog(otherJob, company, {
    action: "AUTO_APPLY",
    status: "FAILED",
    detail: "Boss 上该职位已下线或停止招聘",
  });

  const defaultHistory = dbMod.getCompanyDeliveryHistory(company);
  assert.equal(defaultHistory.length, 1);
  assert.equal(defaultHistory[0].status, "DRAFT");
  assert.equal(defaultHistory[0].history_class, "RETRYABLE_NON_SENT");
  assert.equal(evaluateHistoryConflicts(defaultHistory, job.id, { platform: "boss", profileId: "Profile 1" }).kind, "NONE");

  const history = dbMod.getCompanyDeliveryHistory(company, { includeNonBlocking: true });
  assert.equal(history.length, 5);
  const classes = history.map((h) => h.history_class);
  assert.ok(classes.includes("RETRYABLE_NON_SENT"));
  assert.ok(classes.includes("CLOSED_JOB"));
  assert.ok(!classes.includes("REAL_APPLIED_OR_CONTACTED"));
  assert.ok(!classes.includes("UNKNOWN_NEEDS_VERIFY"));
  assert.equal(evaluateHistoryConflicts(history, job.id, { platform: "boss", profileId: "Profile 1" }).kind, "NONE");

  const lookupDefault = dbMod.createCompanyHistoryLookup();
  assert.equal(lookupDefault(company).length, 1);
  assert.equal(lookupDefault(company)[0].status, "DRAFT");

  const lookup = dbMod.createCompanyHistoryLookup({ includeNonBlocking: true });
  const looked = lookup(company);
  assert.equal(looked.length, 5);
  assert.ok(looked.every((h) => typeof h.history_class === "string"));
  assert.equal(evaluateHistoryConflicts(looked, job.id).kind, "NONE");

  const realCompany = "真实投递虚构公司";
  const realJob = addJob(realCompany, "real-1");
  addLog(realJob, realCompany, {
    action: "AUTO_SEND",
    status: "DELIVERED",
    text_sent: true,
    image_sent: false,
    detail: "已发送",
  });
  const realHistory = dbMod.getCompanyDeliveryHistory(realCompany);
  assert.equal(realHistory.length, 1);
  assert.equal(realHistory[0].history_class, "REAL_APPLIED_OR_CONTACTED");
  assert.equal(evaluateHistoryConflicts(realHistory, realJob.id, { platform: "boss", profileId: "Profile 1" }).kind, "REAL_APPLIED_OR_CONTACTED");

  const syncCompany = "同步投递虚构公司";
  const syncJob = addJob(syncCompany, "sync-1");
  addLog(syncJob, syncCompany, {
    action: "BOSS_HISTORY_SYNC",
    status: "SENT",
    text_sent: false,
    image_sent: false,
    detail: "历史同步已沟通",
  });
  const syncHistory = dbMod.getCompanyDeliveryHistory(syncCompany);
  assert.equal(syncHistory.length, 1);
  assert.equal(syncHistory[0].history_class, "REAL_APPLIED_OR_CONTACTED");
  assert.equal(evaluateHistoryConflicts(syncHistory, syncJob.id).kind, "REAL_APPLIED_OR_CONTACTED");

  const unknownCompany = "待核实虚构公司";
  const unknownJob = addJob(unknownCompany, "unknown-1");
  for (const status of ["UNKNOWN", "PENDING", "VERIFICATION"]) {
    addLog(unknownJob, unknownCompany, {
      action: "AUTO_APPLY",
      status,
      detail: "结果待确认",
    });
  }
  addLog(unknownJob, unknownCompany, {
    action: "AUTO_SEND",
    status: "PREPARED",
    detail: "CHECK_TARGET 未确证完成",
  });
  const unknownHistory = dbMod.getCompanyDeliveryHistory(unknownCompany);
  assert.equal(unknownHistory.length, 4);
  assert.ok(unknownHistory.every((h) => h.history_class === "UNKNOWN_NEEDS_VERIFY"));
  const unknownEval = evaluateHistoryConflicts(unknownHistory, unknownJob.id, { platform: "boss", profileId: "Profile 1" });
  assert.equal(unknownEval.kind, "UNKNOWN_NEEDS_VERIFY");
  assert.ok(unknownEval.unknownHit);
  assert.equal(unknownEval.hit, unknownEval.unknownHit);
  assert.ok(dbMod.createCompanyHistoryLookup()(unknownCompany).every((h) => h.history_class === "UNKNOWN_NEEDS_VERIFY"));
});

test("History guard: 腾讯与腾讯音乐严格精确匹配，不做双向 includes", () => {
  assert.equal(normalizeCompanyCanonical("腾讯"), "腾讯");
  assert.equal(normalizeCompanyCanonical("腾讯音乐"), "腾讯音乐");
  assert.notEqual(normalizeCompanyCanonical("腾讯"), normalizeCompanyCanonical("腾讯音乐"));

  const jobA = addJob("腾讯", "substr-a");
  const jobB = addJob("腾讯音乐", "substr-b");
  addLog(jobA, "腾讯", {
    action: "AUTO_SEND",
    status: "DELIVERED",
    text_sent: true,
    detail: "已投递腾讯",
  });
  addLog(jobB, "腾讯音乐", {
    action: "AUTO_SEND",
    status: "DELIVERED",
    text_sent: true,
    detail: "已投递腾讯音乐",
  });

  const histA = dbMod.getCompanyDeliveryHistory("腾讯");
  const histB = dbMod.getCompanyDeliveryHistory("腾讯音乐");
  assert.equal(histA.length, 1);
  assert.equal(histA[0].company_name, "腾讯");
  assert.equal(histB.length, 1);
  assert.equal(histB[0].company_name, "腾讯音乐");

  const lookup = dbMod.createCompanyHistoryLookup();
  assert.deepEqual(lookup("腾讯").map((h) => h.company_name), ["腾讯"]);
  assert.deepEqual(lookup("腾讯音乐").map((h) => h.company_name), ["腾讯音乐"]);

  const otherCompany = "完全不相关虚构公司";
  const otherJob = addJob(otherCompany, "substr-other");
  assert.equal(dbMod.getCompanyDeliveryHistory(otherCompany).length, 0);
  assert.equal(evaluateHistoryConflicts(dbMod.getCompanyDeliveryHistory(otherCompany), otherJob.id).kind, "NONE");
});

test("History guard: 超过 5000 条日志后最早第 1 条真实 DELIVERED 仍命中", () => {
  const oldCompany = "远古真实投递虚构有限公司";
  const oldJob = addJob(oldCompany, "oldest-1");
  const first = addLog(oldJob, oldCompany, {
    action: "AUTO_SEND",
    status: "DELIVERED",
    text_sent: true,
    detail: "最早的真实投递",
  });
  const fillerCompany = "填充日志虚构公司";
  const fillerJob = addJob(fillerCompany, "filler-1");
  const insert = dbMod.db.prepare(`
    INSERT INTO delivery_logs (
      job_id, company_name, normalized_company, job_title, track_key, profile_id,
      platform, action, greeting_text, text_sent, image_sent, image_status, status, detail, proof_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  dbMod.db.exec("BEGIN");
  try {
    for (let i = 0; i < 5005; i += 1) {
      const company = `填充日志虚构公司${i}`;
      insert.run(
        fillerJob.id,
        company,
        dbMod.normalizeCompanyRoot(company),
        "自动化测试工程师",
        "A",
        "Profile 1",
        "boss",
        "AUTO_SEND",
        "",
        1,
        0,
        "NONE",
        "DELIVERED",
        "填充历史",
        "{}",
        "2026-12-01T00:00:00.000Z",
      );
    }
  } finally {
    dbMod.db.exec("COMMIT");
  }

  const total = dbMod.db.prepare("SELECT COUNT(*) AS cnt FROM delivery_logs").get().cnt;
  assert.ok(total > 5000, `expected >5000 logs, got ${total}`);

  const history = dbMod.getCompanyDeliveryHistory(oldCompany);
  assert.equal(history.length, 1);
  assert.equal(history[0].id, first.id);
  assert.equal(history[0].history_class, "REAL_APPLIED_OR_CONTACTED");
  const evaluation = evaluateHistoryConflicts(history, oldJob.id, { platform: "boss", profileId: "Profile 1" });
  assert.equal(evaluation.kind, "REAL_APPLIED_OR_CONTACTED");
  assert.equal(evaluation.sameAccountHit.id, first.id);

  const lookup = dbMod.createCompanyHistoryLookup();
  const looked = lookup(oldCompany);
  assert.equal(looked.length, 1);
  assert.equal(looked[0].id, first.id);
  assert.equal(looked[0].history_class, "REAL_APPLIED_OR_CONTACTED");
});

test("History guard: classification edge cases align with Rust semantics", () => {
  assert.equal(classifyDeliveryLogForHistory({ status: "DELIVERED", action: "EMAIL_DRAFT_IMPORT", text_sent: false, image_sent: false }), "RETRYABLE_NON_SENT");
  assert.equal(classifyDeliveryLogForHistory({ status: "SENT", action: "BOSS_HISTORY_SYNC" }), "REAL_APPLIED_OR_CONTACTED");
  assert.equal(classifyDeliveryLogForHistory({ status: "DRAFT", action: "BOSS_HISTORY_SYNC" }), "RETRYABLE_NON_SENT");
  assert.equal(classifyDeliveryLogForHistory({ status: "DRAFT", action: "PLATFORM_SYNC" }), "RETRYABLE_NON_SENT");
  assert.equal(classifyDeliveryLogForHistory({ status: "DELIVERED", action: "PLATFORM_IMPORT" }), "REAL_APPLIED_OR_CONTACTED");
  assert.equal(classifyDeliveryLogForHistory({ status: "PREPARED", action: "AUTO_SEND", detail: "" }), "UNKNOWN_NEEDS_VERIFY");
  assert.equal(classifyDeliveryLogForHistory({ status: "PREPARED", action: "AUTO_SEND", detail: "已预填", text_sent: true }), "UNKNOWN_NEEDS_VERIFY");
  assert.equal(classifyDeliveryLogForHistory({ status: "PREPARED", action: "AUTO_SEND", detail: "正常预填", proof: { outcome: "PENDING" } }), "UNKNOWN_NEEDS_VERIFY");
  assert.equal(classifyDeliveryLogForHistory({ status: "PREPARED", action: "AUTO_SEND", detail: "页面未加载，未提交" }), "RETRYABLE_NON_SENT");
  assert.equal(classifyDeliveryLogForHistory({ status: "PREPARED", action: "AUTO_SEND", detail: "已触发风控" }), "UNKNOWN_NEEDS_VERIFY");
  assert.equal(classifyDeliveryLogForHistory({ status: "FAILED", action: "AUTO_SEND", text_sent: true, detail: "部分发送后失败" }), "UNKNOWN_NEEDS_VERIFY");
  assert.equal(classifyDeliveryLogForHistory({ status: "FAILED", action: "AUTO_SEND", detail: "页面报错" }), "RETRYABLE_NON_SENT");
  assert.equal(classifyDeliveryLogForHistory({ status: "PREPARED_HANDOFF", action: "PREFILL_HANDOFF", detail: "已下线" }), "CLOSED_JOB");
  assert.equal(classifyDeliveryLogForHistory({ status: "OFFLINE", action: "AUTO_APPLY", detail: "" }), "CLOSED_JOB");
  assert.equal(classifyDeliveryLogForHistory({ status: "ALREADY_CONTACTED", action: "BOSS_ALREADY_CONTACTED" }), "REAL_APPLIED_OR_CONTACTED");
  assert.equal(classifyDeliveryLogForHistory({ status: "FAILED", action: "BOSS_ALREADY_CONTACTED", text_sent: false, image_sent: false }), "RETRYABLE_NON_SENT");
  assert.equal(classifyDeliveryLogForHistory({ status: "PREPARED", action: "FOLLOWUP_REPLY" }), "REAL_APPLIED_OR_CONTACTED");
});
