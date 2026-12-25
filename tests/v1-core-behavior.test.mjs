import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// V1 core behavior checks. Every case spawns the real production reservation
// gate used by src-tauri/src/auto_greet.rs; no network, credentials, browser,
// or real user data are involved. All fixtures are fictional.

const GATE = fileURLToPath(new URL("../scripts/offer-gate.mjs", import.meta.url));
const NOW = "2026-12-23T10:00:00+08:00";
const SEARCH_AT = "2026-12-23T09:00:00+08:00";

function makeRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "offerrouter-v1-gate-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function gate(root, payload, now = NOW) {
  const res = spawnSync(process.execPath, [GATE], {
    input: typeof payload === "string" ? payload : JSON.stringify(payload),
    encoding: "utf8",
    timeout: 15_000,
    env: { ...process.env, LOCALAPPDATA: root, OFFER_GATE_NOW: now },
  });
  let json = null;
  try {
    json = JSON.parse(res.stdout);
  } catch {}
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

function ledger(root) {
  const file = path.join(root, "OfferRouter", "data", "offer-gate", "ledger.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
}

function base(overrides = {}) {
  return {
    action: "reserve",
    searchAt: SEARCH_AT,
    jobId: "v1-job-001",
    hrId: "v1-hr-001",
    company: "示例虚构科技有限公司",
    title: "自动化测试工程师",
    city: "深圳",
    jd: "负责软件功能测试与接口自动化测试。",
    salary: "10-12K",
    historyClear: true,
    targetVerified: true,
    accountVerified: true,
    fresh: true,
    newChat: true,
    ...overrides,
  };
}

test("V1 防重复招呼：同一公司/岗位/HR 跨进程与发送成功后仍永久拦截", (t) => {
  const root = makeRoot(t);
  const first = gate(root, base());
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(first.json.ok, true);
  assert.equal(first.json.status, "locked");
  const ticket = first.json.ticket;

  const duplicate = gate(root, base({ jobId: "v1-job-002" }));
  assert.equal(duplicate.status, 1);
  assert.equal(duplicate.json.ok, false);
  assert.equal(duplicate.json.code, "DUPLICATE");
  assert.equal(duplicate.json.details.existingTicket, ticket);

  const sameCompany = gate(root, base({ hrId: "v1-hr-002", jobId: "v1-job-003" }));
  assert.equal(sameCompany.status, 1);
  assert.equal(sameCompany.json.code, "DUPLICATE");
  assert.equal(ledger(root).reservations[ticket].status, "locked");

  const sent = gate(root, { action: "receipt", ticket, status: "sent" });
  assert.equal(sent.status, 0, sent.stdout + sent.stderr);
  const afterSent = gate(root, base({ jobId: "v1-job-004" }));
  assert.equal(afterSent.status, 1);
  assert.equal(afterSent.json.code, "DUPLICATE");
  assert.equal(afterSent.json.details.existingTicket, ticket);

  const saved = ledger(root);
  assert.equal(Object.keys(saved.reservations).length, 1);
  assert.equal(Object.keys(saved.dedupe).length, 1);
});

test("V1 失败状态：非法回执拒绝、未知回执保持锁定、风险锁不可被 sent 解除", (t) => {
  const root = makeRoot(t);
  const reserve = gate(root, base());
  assert.equal(reserve.status, 0, reserve.stdout + reserve.stderr);
  const ticket = reserve.json.ticket;

  const bad = gate(root, { action: "receipt", ticket, status: "failed" });
  assert.equal(bad.status, 1);
  assert.equal(bad.json.code, "INVALID_RECEIPT_STATUS");
  assert.equal(ledger(root).reservations[ticket].status, "locked");

  const unknown = gate(root, { action: "receipt", ticket, status: "unknown" });
  assert.equal(unknown.status, 0, unknown.stdout + unknown.stderr);
  assert.equal(unknown.json.status, "locked");
  assert.equal(unknown.json.unlocked, false);
  assert.equal(unknown.json.unchanged, true);
  assert.equal(ledger(root).reservations[ticket].status, "locked");

  const risk = gate(root, { action: "risk", ticket, reason: "v1 fictional risk stop" });
  assert.equal(risk.status, 0, risk.stdout + risk.stderr);
  assert.equal(risk.json.halted, true);
  assert.equal(risk.json.ticketStatus, "risk");

  const unlockAttempt = gate(root, { action: "receipt", ticket, status: "sent" });
  assert.equal(unlockAttempt.status, 1);
  assert.equal(unlockAttempt.json.code, "RISK_LOCKED");
  assert.equal(ledger(root).reservations[ticket].status, "risk");

  const blocked = gate(root, base({ company: "另一家虚构示例有限公司", jobId: "v1-job-risk", hrId: "v1-hr-risk" }));
  assert.equal(blocked.status, 1);
  assert.equal(blocked.json.code, "RISK_STOPPED");
  assert.equal(ledger(root).halted, true);
});

test("V1 重启幂等：重复回执只返回 unchanged，账本仍只有一条预约", (t) => {
  const root = makeRoot(t);
  const reserve = gate(root, base());
  assert.equal(reserve.status, 0, reserve.stdout + reserve.stderr);
  const ticket = reserve.json.ticket;

  const first = gate(root, { action: "receipt", ticket, status: "sent" });
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(first.json.unlocked, true);
  assert.equal(first.json.unchanged, undefined);

  // Each invocation is a fresh Node process, so this is a restart replay.
  const replay = gate(root, { action: "receipt", ticket, status: "sent" });
  assert.equal(replay.status, 0, replay.stdout + replay.stderr);
  assert.equal(replay.json.ok, true);
  assert.equal(replay.json.status, "sent");
  assert.equal(replay.json.unlocked, true);
  assert.equal(replay.json.unchanged, true);

  const saved = ledger(root);
  assert.equal(Object.keys(saved.reservations).length, 1);
  assert.equal(Object.keys(saved.dedupe).length, 1);
  assert.equal(saved.reservations[ticket].status, "sent");
});

test("V1 授权边界：安全前置必须全真、仅账本动作白名单、未知动作与非法输入失败关闭", (t) => {
  const root = makeRoot(t);
  const flags = ["historyClear", "targetVerified", "accountVerified", "fresh", "newChat"];
  for (const flag of flags) {
    const missing = base();
    delete missing[flag];
    const r = gate(root, missing);
    assert.equal(r.status, 1, flag);
    assert.equal(r.json.code, "PRECONDITIONS_NOT_MET", flag);
    assert.deepEqual(r.json.details.fields, [flag]);
  }
  assert.equal(ledger(root), null, "rejected preconditions must not create a ledger");

  const send = gate(root, base({ action: "send" }));
  assert.equal(send.status, 1);
  assert.equal(send.json.code, "UNKNOWN_ACTION");
  assert.equal(ledger(root), null, "gate must not expose an external send action");

  const invalidJson = gate(root, "{not-json");
  assert.equal(invalidJson.status, 1);
  assert.equal(invalidJson.json.code, "INVALID_JSON");

  const ok = gate(root, base());
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(ok.json.action, "reserve");
});
