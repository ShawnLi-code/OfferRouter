import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync, spawn } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const scriptPath = path.resolve(__dirname, '..', 'scripts', 'offer-gate.mjs');

// Fixed test clock: 2026-12-23 10:00 Asia/Shanghai.
const FIXED_NOW = '2026-12-23T10:00:00+08:00';
const SEARCH_AT = '2026-12-23T09:00:00+08:00';

function makeTempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'offer-gate-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function gateEnv(tempRoot, now = FIXED_NOW) {
  return {
    ...process.env,
    LOCALAPPDATA: tempRoot,
    OFFER_GATE_NOW: now,
  };
}

function runGate(tempRoot, payload, now = FIXED_NOW) {
  const res = spawnSync(process.execPath, [scriptPath], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
    env: gateEnv(tempRoot, now),
    timeout: 10_000,
  });
  let json = null;
  try {
    json = JSON.parse(res.stdout);
  } catch {
    // leave null so assertions show raw output
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

function runGateAsync(tempRoot, payload) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], {
      env: gateEnv(tempRoot),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (status) => {
      let json = null;
      try {
        json = JSON.parse(stdout);
      } catch {
        // leave null
      }
      resolve({ status, stdout, stderr, json });
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

function ledgerPath(tempRoot) {
  return path.join(tempRoot, 'OfferRouter', 'data', 'offer-gate', 'ledger.json');
}

function readLedger(tempRoot) {
  return JSON.parse(fs.readFileSync(ledgerPath(tempRoot), 'utf8'));
}

function basePayload(overrides = {}) {
  return {
    action: 'reserve',
    searchAt: SEARCH_AT,
    jobId: 'job-001',
    hrId: 'HR-001',
    company: '深圳示例科技有限公司',
    title: '软件测试工程师',
    city: '深圳',
    jd: '负责软件产品的功能与自动化测试。',
    salary: '9-12K',
    historyClear: true,
    targetVerified: true,
    accountVerified: true,
    fresh: true,
    newChat: true,
    ...overrides,
  };
}

test('reserve succeeds and writes atomically under temp LOCALAPPDATA', (t) => {
  const root = makeTempRoot(t);
  const r = runGate(root, basePayload());

  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.action, 'reserve');
  assert.equal(r.json.status, 'locked');
  assert.match(r.json.ticket, /^og_/);

  const lp = ledgerPath(root);
  assert.ok(fs.existsSync(lp));
  assert.ok(
    path.resolve(lp).toLowerCase().startsWith(path.resolve(root).toLowerCase()),
  );

  const ledger = readLedger(root);
  assert.equal(ledger.halted, false);
  assert.equal(Object.keys(ledger.reservations).length, 1);
  assert.equal(ledger.reservations[r.json.ticket].status, 'locked');
  assert.equal(ledger.dedupe[ledger.reservations[r.json.ticket].dedupeKey], r.json.ticket);
});

test('reserve accepts UTC Z timestamp equivalent to Beijing 09:00 and Guangzhou', (t) => {
  const root = makeTempRoot(t);
  const r = runGate(
    root,
    basePayload({
      searchAt: '2026-12-23T01:00:00.000Z',
      city: '广州市',
      title: '自动化测试工程师',
      salary: '8-13K',
      company: '广州另一家科技有限公司',
      jobId: 'job-002',
      hrId: 'HR-002',
    }),
  );

  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.status, 'locked');
});

test('reserve rejects searchAt not equal to today 09:00 Beijing', (t) => {
  const root = makeTempRoot(t);
  const badTimes = [
    '2026-12-23T08:59:59+08:00',
    '2026-12-23T09:00:01+08:00',
    '2026-12-22T09:00:00+08:00',
    '2026-12-24T09:00:00+08:00',
    '2026-12-23T09:00:00',
    '2026-12-23 09:00:00+08:00',
    'not-a-date',
  ];

  for (const searchAt of badTimes) {
    const r = runGate(root, basePayload({ searchAt }));
    assert.equal(r.status, 1, `${searchAt}: ${r.stdout}`);
    assert.equal(r.json.ok, false);
    assert.equal(r.json.code, 'SEARCH_AT_INVALID', searchAt);
  }
  assert.equal(fs.existsSync(ledgerPath(root)), false);
});

test('reserve requires every safety flag to be literally true', (t) => {
  const root = makeTempRoot(t);
  const flags = [
    'historyClear',
    'targetVerified',
    'accountVerified',
    'fresh',
    'newChat',
  ];

  for (const flag of flags) {
    const falsePayload = basePayload();
    falsePayload[flag] = false;
    const r1 = runGate(root, falsePayload);
    assert.equal(r1.json.code, 'PRECONDITIONS_NOT_MET', `${flag}=false`);
    assert.deepEqual(r1.json.details.fields, [flag]);

    const missingPayload = basePayload();
    delete missingPayload[flag];
    const r2 = runGate(root, missingPayload);
    assert.equal(r2.json.code, 'PRECONDITIONS_NOT_MET', `${flag} missing`);
    assert.deepEqual(r2.json.details.fields, [flag]);
  }
  assert.equal(fs.existsSync(ledgerPath(root)), false);
});

test('reserve rejects missing or blank required fields', (t) => {
  const root = makeTempRoot(t);
  const fields = [
    'searchAt',
    'jobId',
    'hrId',
    'company',
    'title',
    'city',
    'jd',
    'salary',
  ];

  for (const field of fields) {
    const payload = basePayload();
    delete payload[field];
    const r = runGate(root, payload);
    assert.equal(r.status, 1, field);
    assert.equal(r.json.code, 'MISSING_FIELD', field);
    assert.equal(r.json.details.field, field);
  }

  const blank = runGate(root, basePayload({ company: '   ' }));
  assert.equal(blank.json.code, 'MISSING_FIELD');
  assert.equal(fs.existsSync(ledgerPath(root)), false);
});

test('city filter only allows Guangzhou and Shenzhen', (t) => {
  const root = makeTempRoot(t);
  for (const city of ['北京', '上海', '杭州', '广州/深圳', '广深', '']) {
    const r = runGate(root, basePayload({ city }));
    if (city === '') {
      assert.equal(r.json.code, 'MISSING_FIELD');
    } else {
      assert.equal(r.json.code, 'CITY_NOT_ALLOWED', city);
    }
  }
  assert.equal(fs.existsSync(ledgerPath(root)), false);
});

test('title filter allows only formal software/automation/test-dev roles', (t) => {
  const root = makeTempRoot(t);
  const excluded = [
    '游戏测试工程师',
    '硬件测试工程师',
    '嵌入式测试工程师',
    '销售经理',
    '运营专员',
    '培训讲师',
    '软件测试实习生',
    '自动化测试兼职',
    '软件测试外包',
    'Game Test Engineer',
    'Hardware Test Engineer',
  ];
  for (const title of excluded) {
    const r = runGate(root, basePayload({ title }));
    assert.equal(r.status, 1, title);
    assert.equal(r.json.code, 'JOB_EXCLUDED', title);
  }

  for (const title of ['功能测试', '产品经理', 'QA']) {
    const r = runGate(root, basePayload({ title }));
    assert.equal(r.status, 1, title);
    assert.equal(r.json.code, 'JOB_NOT_ALLOWED', title);
  }
  assert.equal(fs.existsSync(ledgerPath(root)), false);
});

test('salary filter parses ranges and requires intersection with 9-12K', (t) => {
  const root = makeTempRoot(t);
  const accepted = [
    '9-12K',
    '8-13K',
    '12-15K',
    '0.9-1.2万',
    '9000-12000元/月',
    '10-15K·13薪',
    '9k-12k',
  ];
  accepted.forEach((salary, i) => {
    const r = runGate(
      root,
      basePayload({
        action: 'check', salary,
        company: `测试薪资公司${i}有限公司`,
        jobId: `job-salary-${i}`,
        hrId: `HR-SALARY-${i}`,
      }),
    );
    assert.equal(r.status, 0, `${salary}: ${r.stdout}`);
    assert.equal(r.json.ok, true, salary);
  });

  const invalid = ['面议', '10K', '9K以上', '薪资未知', '9至12'];
  for (const salary of invalid) {
    const r = runGate(root, basePayload({ salary, company: '薪资无效公司' }));
    assert.equal(r.json.code, 'SALARY_INVALID', salary);
  }

  const noIntersect = ['12.5-15K', '7-8.9K', '13-18K', '5-8K'];
  for (const salary of noIntersect) {
    const r = runGate(root, basePayload({ salary, company: '薪资不交公司' }));
    assert.equal(r.json.code, 'SALARY_NOT_INTERSECT', salary);
  }
});

test('dedupe is permanent by normalized company + title + HR', (t) => {
  const root = makeTempRoot(t);
  const first = runGate(
    root,
    basePayload({
      company: '深圳示例科技有限责任公司',
      title: '软件测试工程师',
      hrId: 'HR-001',
    }),
  );
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const ticket = first.json.ticket;

  const duplicate = runGate(
    root,
    basePayload({
      company: ' 深圳示例科技有限公司 ',
      title: '软件测试 工程师',
      hrId: 'hr_001',
      jobId: 'job-duplicate',
    }),
  );
  assert.equal(duplicate.status, 1);
  assert.equal(duplicate.json.code, 'DUPLICATE');
  assert.equal(duplicate.json.details.existingTicket, ticket);

  // Receipt unknown keeps the ticket locked.
  const unknown = runGate(root, {
    action: 'receipt',
    ticket,
    status: 'unknown',
  });
  assert.equal(unknown.status, 0, unknown.stdout + unknown.stderr);
  assert.equal(unknown.json.ok, true);
  assert.equal(unknown.json.status, 'locked');
  assert.equal(unknown.json.unlocked, false);
  assert.equal(readLedger(root).reservations[ticket].status, 'locked');

  // Receipt sent unlocks the ticket.
  const sent = runGate(root, { action: 'receipt', ticket, status: 'sent' });
  assert.equal(sent.status, 0, sent.stdout + sent.stderr);
  assert.equal(sent.json.ok, true);
  assert.equal(sent.json.status, 'sent');
  assert.equal(sent.json.unlocked, true);
  assert.equal(readLedger(root).reservations[ticket].status, 'sent');

  // Dedupe remains permanent after sent.
  const afterSent = runGate(root, basePayload({ jobId: 'job-after-sent' }));
  assert.equal(afterSent.status, 1);
  assert.equal(afterSent.json.code, 'DUPLICATE');
  assert.equal(afterSent.json.details.existingTicket, ticket);

  const ledger = readLedger(root);
  assert.equal(Object.keys(ledger.reservations).length, 1);
  assert.equal(Object.keys(ledger.dedupe).length, 1);
});

test('receipt validates status, handles idempotency and unknown tickets', (t) => {
  const root = makeTempRoot(t);
  const first = runGate(root, basePayload());
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const ticket = first.json.ticket;

  const bad = runGate(root, { action: 'receipt', ticket, status: 'failed' });
  assert.equal(bad.status, 1);
  assert.equal(bad.json.code, 'INVALID_RECEIPT_STATUS');

  const missing = runGate(root, { action: 'receipt', ticket, status: 'sent' });
  assert.equal(missing.status, 0);
  const again = runGate(root, { action: 'receipt', ticket, status: 'sent' });
  assert.equal(again.status, 0);
  assert.equal(again.json.ok, true);
  assert.equal(again.json.unchanged, true);
  assert.equal(again.json.unlocked, true);

  const notFound = runGate(root, {
    action: 'receipt',
    ticket: 'og_does_not_exist',
    status: 'sent',
  });
  assert.equal(notFound.status, 1);
  assert.equal(notFound.json.code, 'NOT_FOUND');
});

test('risk locks stop future reservations and risk-locks the ticket', (t) => {
  const root = makeTempRoot(t);
  const first = runGate(root, basePayload());
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const ticket = first.json.ticket;

  const risk = runGate(root, {
    action: 'risk',
    ticket,
    reason: 'manual safety stop',
  });
  assert.equal(risk.status, 0, risk.stdout + risk.stderr);
  assert.equal(risk.json.ok, true);
  assert.equal(risk.json.halted, true);
  assert.equal(risk.json.ticketFound, true);
  assert.equal(risk.json.ticketStatus, 'risk');

  const ledger = readLedger(root);
  assert.equal(ledger.halted, true);
  assert.equal(ledger.reservations[ticket].status, 'risk');

  const blocked = runGate(
    root,
    basePayload({
      company: '锁停后新公司有限公司',
      jobId: 'job-after-risk',
      hrId: 'HR-AFTER-RISK',
    }),
  );
  assert.equal(blocked.status, 1);
  assert.equal(blocked.json.code, 'RISK_STOPPED');

  const unknown = runGate(root, {
    action: 'receipt',
    ticket,
    status: 'unknown',
  });
  assert.equal(unknown.status, 0);
  assert.equal(unknown.json.status, 'risk');
  assert.equal(unknown.json.unlocked, false);

  const sent = runGate(root, { action: 'receipt', ticket, status: 'sent' });
  assert.equal(sent.status, 1);
  assert.equal(sent.json.code, 'RISK_LOCKED');
  assert.equal(readLedger(root).reservations[ticket].status, 'risk');
});

test('risk without ticket still halts gate', (t) => {
  const root = makeTempRoot(t);
  const risk = runGate(root, { action: 'risk', reason: 'global stop' });
  assert.equal(risk.status, 0, risk.stdout + risk.stderr);
  assert.equal(risk.json.halted, true);

  const blocked = runGate(root, basePayload());
  assert.equal(blocked.status, 1);
  assert.equal(blocked.json.code, 'RISK_STOPPED');
});

test('invalid JSON and unknown action return JSON errors', (t) => {
  const root = makeTempRoot(t);
  const badJson = runGate(root, '{bad json');
  assert.equal(badJson.status, 1);
  assert.equal(badJson.json.ok, false);
  assert.equal(badJson.json.code, 'INVALID_JSON');

  const unknown = runGate(root, { action: 'nope' });
  assert.equal(unknown.status, 1);
  assert.equal(unknown.json.code, 'UNKNOWN_ACTION');

  assert.equal(fs.existsSync(ledgerPath(root)), false);
});

test('concurrent identical reserves produce exactly one ticket', async (t) => {
  const root = makeTempRoot(t);
  const payload = basePayload({
    company: '并发测试科技有限公司',
    jobId: 'job-concurrent',
    hrId: 'HR-CONCURRENT',
  });

  const [a, b] = await Promise.all([
    runGateAsync(root, payload),
    runGateAsync(root, payload),
  ]);

  const successes = [a, b].filter((r) => r.json && r.json.ok === true);
  assert.equal(
    successes.length,
    1,
    JSON.stringify({ a: a.json, b: b.json, aErr: a.stderr, bErr: b.stderr }),
  );

  const failed = [a, b].find((r) => r.json && r.json.ok === false);
  assert.ok(failed, JSON.stringify({ a: a.json, b: b.json }));
  assert.ok(['DUPLICATE', 'GATE_BUSY'].includes(failed.json.code));

  const ledger = readLedger(root);
  assert.equal(Object.keys(ledger.reservations).length, 1);
  assert.equal(Object.keys(ledger.dedupe).length, 1);
  assert.equal(fs.existsSync(path.join(root, 'OfferRouter', 'data', 'offer-gate', 'gate.lock')), false);
});

test('无发送演练：先检查 JD、再占位，待核阻断其他公司，成功后主体独立防重', t=>{
 const root=makeTempRoot(t);
 const afterCooldown='2026-12-23T10:03:01+08:00';
 const gate=(opts,now)=>runGate(root,basePayload(opts),now).json;
 for(const jd of ['负责硬件产线测试','岗位待定','软件测试培训贷']) assert.equal(gate({jd}).code,'JOB_EXCLUDED');
 assert.equal(gate({action:'check',title:'测试工程师'}).ok,true);
 assert.equal(fs.existsSync(ledgerPath(root)),false);
 const {ticket}=gate({});
 const other={company:'广州虚构甲有限公司',jobId:'j2',hrId:'h2'};
 assert.equal(gate({action:'receipt',ticket,status:'unknown'}).unlocked,false);
 assert.equal(gate(other).code,'COOLDOWN');
 assert.equal(gate(other,afterCooldown).code,'PENDING');
 assert.equal(gate({action:'receipt',ticket,status:'sent'}).unlocked,true);
 for(const k of ['company','jobId','hrId']) assert.equal(gate({...other,[k]:basePayload()[k]},afterCooldown).code,'DUPLICATE');
 assert.equal(gate(other,afterCooldown).ok,true);
});

function manualPayload(overrides = {}) {
  return basePayload({
    action: 'manualReserve',
    searchAt: '2026-12-23T08:30:00+08:00',
    insertedAt: '2026-12-23T09:45:00+08:00',
    ...overrides,
  });
}

test('manualCheck/manualReserve accept same-day searchAt within 2h and insertedAt after searchAt up to now', (t) => {
  const root = makeTempRoot(t);
  const check = runGate(
    root,
    manualPayload({
      action: 'manualCheck',
      searchAt: '2026-12-23T00:00:00.000Z', // 08:00 Beijing, exact 2h boundary
      insertedAt: '2026-12-23T01:59:59.000Z', // 09:59:59 Beijing
    }),
  );
  assert.equal(check.status, 0, check.stdout + check.stderr);
  assert.equal(check.json.ok, true);
  assert.equal(check.json.action, 'manualCheck');
  assert.equal(fs.existsSync(ledgerPath(root)), false);

  const reserve = runGate(
    root,
    manualPayload({
      searchAt: '2026-12-23T08:30:00+08:00',
      insertedAt: '2026-12-23T10:00:00+08:00', // equal to now is allowed
    }),
  );
  assert.equal(reserve.status, 0, reserve.stdout + reserve.stderr);
  assert.equal(reserve.json.ok, true);
  assert.equal(reserve.json.action, 'manualReserve');
  assert.equal(reserve.json.status, 'locked');
  assert.match(reserve.json.ticket, /^og_/);
  const ledger = readLedger(root);
  const record = ledger.reservations[reserve.json.ticket];
  assert.equal(record.status, 'locked');
  assert.equal(record.searchAt, '2026-12-23T00:30:00.000Z');
  assert.equal(record.insertedAt, '2026-12-23T02:00:00.000Z');
});

test('manual actions enforce searchAt window/same-day and insertedAt ordering', (t) => {
  const root = makeTempRoot(t);
  const badSearch = [
    '2026-12-23T07:59:59+08:00', // older than 2h
    '2026-12-23T10:00:01+08:00', // future
    '2026-12-23T08:30:00', // no timezone
    '2026-12-22T09:30:00+08:00', // previous day
    'not-a-date',
  ];
  for (const searchAt of badSearch) {
    const r = runGate(root, manualPayload({ action: 'manualCheck', searchAt }));
    assert.equal(r.status, 1, searchAt);
    assert.equal(r.json.code, 'SEARCH_AT_INVALID', searchAt);
  }

  // Within 2h but crossing Beijing midnight is rejected for same-day rule.
  const nearMidnightNow = '2026-12-23T00:30:00+08:00';
  const prevDay = runGate(
    root,
    manualPayload({
      action: 'manualCheck',
      searchAt: '2026-12-22T23:00:00+08:00',
      insertedAt: '2026-12-23T00:10:00+08:00',
    }),
    nearMidnightNow,
  );
  assert.equal(prevDay.status, 1);
  assert.equal(prevDay.json.code, 'SEARCH_AT_INVALID');

  const missingInserted = manualPayload({ action: 'manualCheck' });
  delete missingInserted.insertedAt;
  const rMissing = runGate(root, missingInserted);
  assert.equal(rMissing.json.code, 'MISSING_FIELD');
  assert.equal(rMissing.json.details.field, 'insertedAt');

  const badInserted = [
    '2026-12-23T09:45:00', // no timezone
    'not-a-date',
    '2026-12-23T08:30:00+08:00', // equal to searchAt
    '2026-12-23T08:29:59+08:00', // before searchAt
    '2026-12-23T10:00:01+08:00', // after now
  ];
  for (const insertedAt of badInserted) {
    const r = runGate(
      root,
      manualPayload({ action: 'manualCheck', insertedAt }),
    );
    assert.equal(r.status, 1, insertedAt);
    assert.equal(r.json.code, 'INSERTED_AT_INVALID', insertedAt);
  }

  // Manual actions still share field/flag validation with check/reserve.
  const badFlag = runGate(
    root,
    manualPayload({ action: 'manualReserve', fresh: false }),
  );
  assert.equal(badFlag.json.code, 'PRECONDITIONS_NOT_MET');

  const badTitle = runGate(
    root,
    manualPayload({ action: 'manualCheck', title: '硬件测试工程师' }),
  );
  assert.equal(badTitle.json.code, 'JOB_EXCLUDED');

  assert.equal(fs.existsSync(ledgerPath(root)), false);
});

test('successful reserve triggers shared 180s cooldown across scheduled and manual check/reserve', (t) => {
  const root = makeTempRoot(t);
  const first = runGate(root, basePayload());
  assert.equal(first.status, 0, first.stdout + first.stderr);

  const other = {
    company: '广州冷却示例有限公司',
    jobId: 'job-cooldown',
    hrId: 'HR-COOLDOWN',
  };

  // At +30s: 150 seconds remain for every entry.
  const t30 = '2026-12-23T10:00:30+08:00';
  assert.equal(runGate(root, {action:'receipt', ticket:first.json.ticket, status:'sent'}).status,0);
  for (const payload of [
    basePayload(other),
    basePayload({ ...other, action: 'check' }),
    manualPayload(other),
    manualPayload({ ...other, action: 'manualCheck' }),
  ]) {
    const r = runGate(root, payload, t30);
    assert.equal(r.status, 1, `${payload.action}: ${r.stdout}`);
    assert.equal(r.json.ok, false);
    assert.equal(r.json.code, 'COOLDOWN', payload.action);
    assert.equal(r.json.details.waitSeconds, 150, payload.action);
  }

  // Permanent duplicate still wins over cooldown.
  const dup = runGate(root, basePayload(), t30);
  assert.equal(dup.json.code, 'DUPLICATE');

  // Sub-second remainder rounds up to 1.
  const tAlmost = '2026-12-23T10:02:59.500+08:00';
  const almost = runGate(root, basePayload({ ...other, action: 'check' }), tAlmost);
  assert.equal(almost.json.code, 'COOLDOWN');
  assert.equal(almost.json.details.waitSeconds, 1);

  // Exact 180s boundary: cooldown expired and check succeeds.
  const t180 = '2026-12-23T10:03:00+08:00';
  const expired = runGate(root, basePayload({ ...other, action: 'check' }), t180);
  assert.equal(expired.status, 0, expired.stdout + expired.stderr);
  assert.equal(expired.json.ok, true);
  assert.equal(expired.json.action, 'check');
});

test('manualReserve success cools down scheduled entries and shares receipt/risk', (t) => {
  const root = makeTempRoot(t);
  const first = runGate(root, manualPayload());
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const ticket = first.json.ticket;

  const other = {
    company: '深圳共享台账示例有限公司',
    jobId: 'job-manual-cooldown',
    hrId: 'HR-MANUAL-COOLDOWN',
  };

  // Scheduled check within 180s of manualReserve success is blocked.
  const t60 = '2026-12-23T10:01:00+08:00';
  const blocked = runGate(
    root,
    basePayload({ ...other, action: 'check' }),
    t60,
  );
  assert.equal(blocked.status, 1);
  assert.equal(blocked.json.code, 'COOLDOWN');
  assert.equal(blocked.json.details.waitSeconds, 120);

  // Shared receipt works for manual ticket.
  const sent = runGate(root, { action: 'receipt', ticket, status: 'sent' }, t60);
  assert.equal(sent.status, 0, sent.stdout + sent.stderr);
  assert.equal(sent.json.unlocked, true);
  assert.equal(readLedger(root).reservations[ticket].status, 'sent');

  // After cooldown, a manualReserve succeeds; risk then stops all entries.
  assert.equal(runGate(root, manualPayload(other), '2026-12-23T10:03:01+08:00').json.code,'COOLDOWN');
  const after = '2026-12-23T10:04:01+08:00';
  const second = runGate(root, manualPayload(other), after);
  assert.equal(second.status, 0, second.stdout + second.stderr);
  const secondTicket = second.json.ticket;

  const risk = runGate(
    root,
    { action: 'risk', ticket: secondTicket, reason: 'manual entry risk' },
    after,
  );
  assert.equal(risk.status, 0, risk.stdout + risk.stderr);
  assert.equal(risk.json.ticketStatus, 'risk');

  const third = {
    company: '广州风控后示例有限公司',
    jobId: 'job-after-manual-risk',
    hrId: 'HR-AFTER-MANUAL-RISK',
  };
  const later = '2026-12-23T10:15:00+08:00';
  for (const payload of [
    manualPayload(third),
    manualPayload({ ...third, action: 'manualCheck' }),
    basePayload(third),
    basePayload({ ...third, action: 'check' }),
  ]) {
    const r = runGate(root, payload, later);
    assert.equal(r.json.code, 'RISK_STOPPED', payload.action);
  }
});


test('manualStatus 只读检查两入口共用暂停状态',t=>{
 const root=makeTempRoot(t);
 const status=()=>runGate(root,{action:'manualStatus'}).json;
 assert.equal(status().ok,true);
 assert.equal(fs.existsSync(ledgerPath(root)),false);
 const {ticket}=runGate(root,basePayload()).json;
 assert.equal(status().code,'PENDING');
 assert.equal(runGate(root,{action:'receipt',ticket,status:'sent'}).json.ok,true);
 assert.equal(status().ok,true);
 runGate(root,{action:'risk'});
 assert.equal(status().code,'RISK_STOPPED');
});
