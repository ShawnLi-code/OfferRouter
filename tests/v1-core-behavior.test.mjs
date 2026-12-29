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

function gate(root, payload, now = NOW, args = []) {
  const res = spawnSync(process.execPath, [GATE, ...args], {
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

test("V2 防重按账号隔离，锁定和已发送记录只拦截同账号", (t) => {
  const root = makeRoot(t);
  const first = gate(root, base({ profileId: "Profile 1" }));
  assert.equal(first.status, 0, first.stdout);
  const second = gate(root, base(), NOW, ["--profile", "Profile 2"]);
  assert.equal(second.status, 0, second.stdout);
  const saved = ledger(root);
  const one = saved.reservations[first.json.ticket];
  const two = saved.reservations[second.json.ticket];
  assert.equal(one.profileId, "Profile 1");
  assert.equal(two.profileId, "Profile 2");
  assert.notEqual(one.dedupeKey, two.dedupeKey);
  assert.equal(saved.dedupe[two.dedupeKey], two.ticket);
  assert.equal(gate(root, base({ profile_id: "Profile 2" })).json.details.existingTicket, two.ticket);
  assert.equal(gate(root, base({ profileId: "Profile 2", company: "示例虚构科技集团",
    jobId: "other-job", hrId: "other-hr" })).json.code, "DUPLICATE");
  const receipt = { action: "receipt", ticket: two.ticket, status: "sent" };
  assert.equal(gate(root, { ...receipt, profileId: "Profile 1" }).json.code, "NOT_FOUND");
  assert.equal(gate(root, { ...receipt, profile_id: "Profile 2" }).status, 0);
  assert.equal(gate(root, base(), NOW, ["--profile=Profile 2"]).json.code, "DUPLICATE");
  assert.equal(gate(root, base({ profile_id: "Profile 3" })).status, 0);
  assert.equal(gate(root, { action: "manualStatus", profileId: "Profile 1" }).json.code, "PENDING");
  assert.equal(gate(root, { action: "manualStatus", profileId: "Profile 2" }).status, 0);
  const other = base({ company: "虚构青蓝", jobId: "new-job", hrId: "new-hr" });
  assert.equal(gate(root, { ...other, profileId: "Profile 2" }).json.code, "COOLDOWN");
  const later = "2026-12-23T10:04:00+08:00";
  assert.equal(gate(root, { ...other, profileId: "Profile 1" }, later).json.code, "PENDING");
  assert.equal(gate(root, { ...other, profileId: "Profile 2" }, later).status, 0);
  assert.equal(gate(root, { action: "risk", profileId: "Profile 1" }).status, 0);
  assert.equal(gate(root, base({ profileId: "Profile 2" })).json.code, "RISK_STOPPED");
});

test("V2 旧账本仍拦截默认账号，拒绝冲突或缺失的显式账号", (t) => {
  const root = makeRoot(t);
  const first = gate(root, base());
  assert.equal(first.status, 0);
  const saved = ledger(root);
  delete saved.reservations[first.json.ticket].profileId;
  fs.writeFileSync(path.join(root, "OfferRouter", "data", "offer-gate", "ledger.json"), JSON.stringify(saved));
  assert.equal(gate(root, base({ profile_id: "Profile 1" })).json.details.existingTicket, first.json.ticket);
  assert.equal(gate(root, base({ profileId: "Profile 1" }), NOW, ["--profile", "Profile 2"]).json.code, "INVALID_FIELD");
  assert.equal(gate(root, base(), NOW, ["--profile"]).json.code, "INVALID_FIELD");
  assert.equal(gate(root, base({ profile_id: "  " })).json.code, "INVALID_FIELD");
  assert.equal(gate(root, base({ "--profile": "Profile 2" })).status, 0);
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


test("V2 dynamic policy and protected ledger", (t) => {
  const root = makeRoot(t);
  const policy = {platform:"liepin", cities:["北京市","上海"], titleIncludeRegex:"后端|产品经理",
    titleExclude:["售前"], minSalaryK:20, maxSalaryK:35};
  const input = base({policy, city:"上海市·浦东",title:"产品经理",salary:"18-20K",jd:"梳理需求"});
  for (const [patch,code] of [
    [{city:"杭州"},"CITY_NOT_ALLOWED"], [{salary:"38-45K"},"SALARY_NOT_INTERSECT"],
    [{title:"售前产品经理"},"JOB_EXCLUDED"], [{title:"设计师"},"JOB_NOT_ALLOWED"],
    [{historyClear:false},"PRECONDITIONS_NOT_MET"], [{policy:{...policy,maxSalaryK:-1}},"INVALID_POLICY"]
  ]) assert.equal(gate(root,{...input,...patch}).json.code,code);
  assert.equal(gate(root,{...input, action:"check",city:"北京·朝阳",title:"Java后端"}).json.ok,true);
  const reservation = gate(root,input).json;
  assert.equal(reservation.status,"locked");
  const ticket = reservation.ticket;
  assert.equal(gate(root,{action:"receipt",ticket,status:"unknown"}).json.unlocked,false);
  assert.equal(gate(root,{action:"receipt",ticket,status:"not_submitted",submitted:false,outcome:"OFFLINE"}).json.ok,false);
  assert.equal(gate(root,{action:"manualStatus"}).json.code,"PENDING");
  assert.equal(gate(root,{...input,policy:{...policy,platform:"job51"}}).json.code,"DUPLICATE");
});

test("V2 known native handoff releases non-sent dedupe without blocking unrelated applications", (t) => {
  const root=makeRoot(t);
  const policy={platform:"nowcoder",allowAnyRole:true,allowAnySalary:true,allowAnyCity:true};
  const input=base({policy,title:"内容编辑",jd:"负责撰写文案",city:"杭州",salary:"面议"});
  const ticket=gate(root,input).json.ticket;
  assert.equal(gate(root,{action:"receipt",status:"not_submitted",outcome:"PREPARED_HANDOFF",submitted:false,ticket}).json.unlocked,true);
  assert.equal(gate(root,{action:"manualStatus"}).json.ok,true);
  assert.equal(gate(root,input).json.code,"COOLDOWN");
  assert.equal(gate(root,{...input,jobId:"j2",hrId:"h2",company:"虚构跃石"}).json.code,"COOLDOWN");
  assert.equal(gate(root,input,"2026-12-23T10:04:00+08:00").json.ok,true);
});
