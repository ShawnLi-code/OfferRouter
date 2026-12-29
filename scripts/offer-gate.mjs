#!/usr/bin/env node
/**
 * Offer gate: filtering + durable reservation ledger only.
 * External executors perform search, sending, and verification.
 *
 * stdin: one JSON object
 * stdout: one JSON object
 *
 * Data path: %LOCALAPPDATA%/OfferRouter/data/offer-gate
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const REQUIRED_RESERVE_FIELDS = [
  'searchAt',
  'jobId',
  'hrId',
  'company',
  'title',
  'city',
  'jd',
  'salary',
];

const REQUIRED_TRUE_FLAGS = [
  'historyClear',
  'targetVerified',
  'accountVerified',
  'fresh',
  'newChat',
];

const ISO_WITH_TZ_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

const ALLOWED_CITIES = new Set(['广州', '深圳']);

const COOLDOWN_MS = 180_000;
const DEFAULT_PROFILE_ID = 'Profile 1';
const MANUAL_WINDOW_MS = 2 * 60 * 60 * 1000;

const TITLE_EXCLUDE_CN = [
  // non-formal / internship / training
  '实习',
  '见习',
  '兼职',
  '临时',
  '暑期',
  '寒假',
  '培训',
  '培训生',
  '管培生',
  '学徒',
  '讲师',
  '教师',
  '老师',
  '教练',
  '助教',
  '教务',
  '课程顾问',
  '招生',
  '外包',
  '派遣',
  '驻场',
  // hardware
  '硬件',
  '嵌入式',
  '单片机',
  '芯片',
  '半导体',
  '射频',
  'pcb',
  '机械',
  '电气',
  '器件',
  '整机',
  '可靠性',
  '车载',
  '结构测试',
  '结构工程师',
  '电子测试',
  '电子工程师',
  '电子信息',
  '电路',
  '天线',
  '光学',
  '光电',
  '模具',
  '热设计',
  '电机',
  '电池',
  '传感器',
  // games
  '游戏',
  '手游',
  '端游',
  '页游',
  '电竞',
  '棋牌',
  // sales / marketing
  '销售',
  '商务',
  '渠道',
  '客户经理',
  '大客户',
  '业务拓展',
  '招商',
  '电销',
  '市场',
  // operations
  '运营',
  '新媒体',
  '社群',
  '电商',
];

const TITLE_EXCLUDE_EN_RE =
  /\b(?:intern|interns|internship|trainee|part[- ]?time|temporary|training|trainer|teacher|coach|sales|marketing|operations?|game|gaming|hardware|embedded|firmware|chip|chips|semiconductor|rf|pcb|mechanical|electrical|electronic|electronics|circuit|antenna|optical|optics|thermal|battery|motor|sensor|mold|bd)\b/i;

const TITLE_ROLE_CN_RE = /软件测试|自动化测试|测试开发/;
const TITLE_ROLE_EN_RE =
  /(?:software\s*(?:test|testing|qa))|(?:automation\s*(?:test|testing|qa))|(?:qa\s*automation)|(?:test\s*development)|(?:\bsdet\b)/i;

const LEGAL_SUFFIXES = [
  '股份有限公司',
  '有限责任公司',
  '集团有限公司',
  '有限公司',
  '集团',
  '公司',
];

const PUNCT_RE = /[\s\u3000\-_—–·•.,，。、:：;；/\\|()（）[\]【】{}<>《》"“”'‘’]+/g;

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

class GateError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'GateError';
    this.code = code;
    this.details = details;
  }
}

function emit(payload, exitCode = 0) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
  process.exitCode = exitCode;
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function readProfileId(input) {
  const values = ['profileId', 'profile_id', '--profile']
    .filter(key => hasOwn(input, key)).map(key => input[key]);
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--profile') values.push(args[++i]);
    else if (args[i].startsWith('--profile=')) values.push(args[i].slice('--profile='.length));
  }
  if (values.some(v => typeof v !== 'string' || !v.trim() || v.trim().startsWith('--')
      || v.trim() !== values[0].trim())) {
    throw new GateError('INVALID_FIELD', 'Invalid or conflicting profileId', { field: 'profileId' });
  }
  return values.length ? values[0].trim() : DEFAULT_PROFILE_ID;
}

function sameProfile(record, profileId) {
  return (record.profileId ?? DEFAULT_PROFILE_ID) === profileId;
}

function sleepSync(ms) {
  Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
}

function getNowMs() {
  const override = process.env.NODE_TEST_CONTEXT ? process.env.OFFER_GATE_NOW : undefined;
  if (typeof override === 'string' && override.trim() !== '') {
    const parsed = Date.parse(override);
    if (!Number.isFinite(parsed)) {
      throw new GateError('CONFIG_ERROR', 'OFFER_GATE_NOW is not a valid timestamp');
    }
    return parsed;
  }
  return Date.now();
}

function getDataDir() {
  const base = process.env.LOCALAPPDATA;
  if (typeof base !== 'string' || base.trim() === '') {
    throw new GateError('CONFIG_ERROR', 'LOCALAPPDATA is not set');
  }
  if (!path.isAbsolute(base)) {
    throw new GateError('CONFIG_ERROR', 'LOCALAPPDATA must be an absolute path');
  }
  return path.join(base, 'OfferRouter', 'data', 'offer-gate');
}

function compactText(value) {
  return String(value)
    .normalize('NFKC')
    .toLowerCase()
    .replace(PUNCT_RE, '')
    .trim();
}

function normalizeText(value) {
  return String(value)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeCompany(value) {
  let s = String(value).normalize('NFKC').toLowerCase();
  s = s.replace(PUNCT_RE, '').trim();
  let changed = true;
  while (changed) {
    changed = false;
    for (const suffix of LEGAL_SUFFIXES) {
      if (s.length > suffix.length && s.endsWith(suffix)) {
        s = s.slice(0, -suffix.length);
        changed = true;
        break;
      }
    }
  }
  return s;
}

function makeDedupeKey(companyNorm, titleNorm, hrNorm) {
  return crypto
    .createHash('sha256')
    .update(companyNorm)
    .update('\u0000')
    .update(titleNorm)
    .update('\u0000')
    .update(hrNorm)
    .digest('hex');
}

function beijingTodayNineMs(nowMs) {
  const shifted = new Date(nowMs + 8 * 60 * 60 * 1000);
  const y = shifted.getUTCFullYear();
  const m = shifted.getUTCMonth();
  const d = shifted.getUTCDate();
  // 09:00 Asia/Shanghai == 01:00 UTC on the same Beijing date.
  return Date.UTC(y, m, d, 1, 0, 0, 0);
}

function beijingDateKey(ms) {
  return new Date(ms + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function parseIsoTimestamp(raw, code, field) {
  const text = raw.trim();
  if (!ISO_WITH_TZ_RE.test(text)) {
    throw new GateError(code, `${field} must be an ISO timestamp with timezone`);
  }
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) {
    throw new GateError(code, `${field} is not a valid timestamp`);
  }
  return ms;
}

function validateSearchAt(raw, nowMs) {
  const ms = parseIsoTimestamp(raw, 'SEARCH_AT_INVALID', 'searchAt');
  const expected = beijingTodayNineMs(nowMs);
  if (ms !== expected || nowMs < expected) {
    throw new GateError(
      'SEARCH_AT_INVALID',
      'searchAt must equal today 09:00 Asia/Shanghai',
      { expected: new Date(expected).toISOString() },
    );
  }
  return ms;
}

function validateManualSearchAt(raw, nowMs) {
  const ms = parseIsoTimestamp(raw, 'SEARCH_AT_INVALID', 'searchAt');
  const earliest = nowMs - MANUAL_WINDOW_MS;
  if (
    beijingDateKey(ms) !== beijingDateKey(nowMs) ||
    ms > nowMs ||
    ms < earliest
  ) {
    throw new GateError(
      'SEARCH_AT_INVALID',
      'searchAt must be a same-day ISO timestamp within the previous 2 hours',
      {
        earliest: new Date(earliest).toISOString(),
        latest: new Date(nowMs).toISOString(),
      },
    );
  }
  return ms;
}

function validateInsertedAt(raw, searchMs, nowMs) {
  const ms = parseIsoTimestamp(raw, 'INSERTED_AT_INVALID', 'insertedAt');
  if (ms <= searchMs) {
    throw new GateError(
      'INSERTED_AT_INVALID',
      'insertedAt must be after searchAt',
      { searchAt: new Date(searchMs).toISOString() },
    );
  }
  if (ms > nowMs) {
    throw new GateError(
      'INSERTED_AT_INVALID',
      'insertedAt must not be after the current time',
      { now: new Date(nowMs).toISOString() },
    );
  }
  return ms;
}

function validateCity(raw) {
  const city = String(raw).normalize('NFKC').replace(/\s+/g, '').replace(/市$/, '');
  if (!ALLOWED_CITIES.has(city)) {
    throw new GateError('CITY_NOT_ALLOWED', 'Only Guangzhou or Shenzhen is allowed');
  }
  return city;
}

function validateTitle(raw) {
  const norm = normalizeText(raw);
  const compact = compactText(raw);
  if (compact === '') {
    throw new GateError('MISSING_FIELD', 'title is empty', { field: 'title' });
  }

  if (TITLE_EXCLUDE_CN.some((term) => compact.includes(term))) {
    throw new GateError('JOB_EXCLUDED', 'Job title is excluded by policy');
  }
  if (TITLE_EXCLUDE_EN_RE.test(norm)) {
    throw new GateError('JOB_EXCLUDED', 'Job title is excluded by policy');
  }

  const isRole =
    TITLE_ROLE_CN_RE.test(compact) || TITLE_ROLE_EN_RE.test(norm);
  if (!isRole) {
    throw new GateError(
      'JOB_NOT_ALLOWED',
      'Only formal software / automation / test-development roles are allowed',
    );
  }

  return compact;
}

function amountToK(value, unit, otherUnit) {
  if (unit === '万') return value * 10;
  if (unit === '千' || unit === 'k') return value;
  if (unit) return value / 1000; // 元
  if (otherUnit) {
    if (value >= 1000) return value / 1000;
    return amountToK(value, otherUnit, null);
  }
  return value >= 1000 ? value / 1000 : value;
}

function parseSalaryK(raw) {
  const s = String(raw)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/,/g, '')
    .trim();
  const m = s.match(
    /(\d+(?:\.\d+)?)\s*(万|千|k)?\s*(?:-|–|—|~|～|至|到)\s*(\d+(?:\.\d+)?)\s*(万|千|k)?/i,
  );
  if (!m) return null;
  const low = Number(m[1]);
  const high = Number(m[3]);
  if (!Number.isFinite(low) || !Number.isFinite(high) || low <= 0 || high <= 0 || high < low) {
    return null;
  }
  // Unitless small numbers like "9-12" are ambiguous; reject unknown/missing units.
  if (!m[2] && !m[4] && low < 1000 && high < 1000) {
    return null;
  }
  const lowK = amountToK(low, m[2], m[4]);
  const highK = amountToK(high, m[4], m[2]);
  if (!Number.isFinite(lowK) || !Number.isFinite(highK) || lowK <= 0 || highK < lowK) {
    return null;
  }
  return { lowK, highK };
}

function validateSalary(raw) {
  const parsed = parseSalaryK(raw);
  if (!parsed) {
    throw new GateError(
      'SALARY_INVALID',
      'salary must be a clear monthly range, e.g. 9-12K',
    );
  }
  // Inclusive interval intersection with [9K, 12K].
  if (!(parsed.lowK <= 12 && parsed.highK >= 9)) {
    throw new GateError(
      'SALARY_NOT_INTERSECT',
      'salary range does not intersect 9-12K',
      { lowK: parsed.lowK, highK: parsed.highK },
    );
  }
  return parsed;
}

function legacyRole(input) {
  const jd = compactText(input.jd);
  if (!/测试|test|qa/i.test(jd) || !/软件|接口|web|app|系统功能|前端|后端|playwright|selenium/i.test(jd)
      || /硬件|嵌入式|产线|流水线|质检|游戏|销售|运营岗|标注员|电话客服|培训贷|招生|学徒|实习|校招|兼职|已关闭|停止招聘/.test(jd)
      || /校招|应届|客服|产线|标注|质检/.test(input.title)) {
    throw new GateError('JOB_EXCLUDED', 'JD is ambiguous or outside software testing');
  }
  const titleNorm = compactText(input.title) === '测试工程师' ? '测试工程师' : validateTitle(input.title);
  return titleNorm;
}

function validateJob(input) {
  const p = input.policy;
  if (p === undefined) return { cityNorm: validateCity(input.city), titleNorm: legacyRole(input), salaryK: validateSalary(input.salary) };
  const bad = () => { throw new GateError('INVALID_POLICY', 'Invalid job policy'); };
  if (!p || typeof p !== 'object' || Array.isArray(p)) bad();
  if (p.platform !== undefined && (!['boss','job51','zhaopin','liepin','nowcoder'].includes(p.platform)
      || (input.platform && input.platform !== p.platform))) bad();
  for (const k of ['cities', 'includeKeywords', 'titleExclude']) {
    if (p[k] !== undefined && (!Array.isArray(p[k]) || p[k].some(v => typeof v !== 'string' || !v.trim()))) bad();
  }
  for (const k of ['allowAnyCity','allowAnySalary','allowAnyRole','qaStrict','excludeIntern','excludeRemote']) {
    if (p[k] !== undefined && typeof p[k] !== 'boolean') bad();
  }
  const city = s => s.normalize('NFKC').split(/[·•-]/)[0].trim().replace(/市$/, '');
  const cityNorm = city(input.city);
  const cities = (p.cities || []).map(city);
  if (!cityNorm || (!p.allowAnyCity && cities.length && !cities.includes('全国') && !cities.includes(cityNorm))) {
    throw new GateError('CITY_NOT_ALLOWED', 'City outside policy');
  }
  const titleNorm = compactText(input.title);
  const raw = (input.title + '\n' + input.jd).toLowerCase();
  const contains = word => raw.includes(word.toLowerCase());
  const matches = expr => {
    if (!expr) return false;
    if (typeof expr !== 'string' || expr.length > 1024) bad();
    try { return new RegExp(expr.replace(/^\(\?i\)/, ''), 'i').test(input.title); } catch { bad(); }
  };
  if (p.titleExclude?.some(contains) || matches(p.offDomainRegex)
      || /已关闭|已下线|职位关闭|停止招聘|暂停招聘|培训贷/.test(raw)
      || (p.excludeIntern && /实习|兼职|校招|应届|intern|part[- ]?time/.test(raw))
      || (p.excludeRemote && /远程|居家办公|remote|work from home/.test(raw))) {
    throw new GateError('JOB_EXCLUDED', 'Excluded by job policy');
  }
  if (p.qaStrict) legacyRole(input);
  else if (!p.allowAnyRole && (p.titleIncludeRegex || p.includeKeywords?.length)
      && !matches(p.titleIncludeRegex) && !p.includeKeywords?.some(contains)) {
    throw new GateError('JOB_NOT_ALLOWED', 'Role outside policy');
  }
  const min = p.minSalaryK ?? 0, max = p.maxSalaryK ?? 0, floor = p.salaryFloorK ?? 0;
  if (![min,max,floor].every(v => Number.isFinite(v) && v >= 0) || (max && max < min)) bad();
  const salaryK = parseSalaryK(input.salary);
  if (!p.allowAnySalary && (floor || min || max)) {
    if (!salaryK) throw new GateError('SALARY_INVALID', 'Expected monthly salary range');
    if (salaryK.lowK < floor || salaryK.highK < min || (max && salaryK.lowK > max))
      throw new GateError('SALARY_NOT_INTERSECT', 'Salary outside policy');
  }
  return { cityNorm, titleNorm, salaryK };
}

function validateReserve(input, nowMs, { manual = false } = {}) {
  const requiredFields = manual
    ? [...REQUIRED_RESERVE_FIELDS, 'insertedAt']
    : REQUIRED_RESERVE_FIELDS;
  for (const field of requiredFields) {
    if (typeof input[field] !== 'string' || input[field].trim() === '') {
      throw new GateError('MISSING_FIELD', `Missing or empty field: ${field}`, {
        field,
      });
    }
  }

  let searchMs;
  let insertedAtIso = null;
  if (manual) {
    searchMs = validateManualSearchAt(input.searchAt, nowMs);
    const insertedMs = validateInsertedAt(input.insertedAt, searchMs, nowMs);
    insertedAtIso = new Date(insertedMs).toISOString();
  } else {
    searchMs = validateSearchAt(input.searchAt, nowMs);
  }

  const failedFlags = REQUIRED_TRUE_FLAGS.filter((flag) => input[flag] !== true);
  if (failedFlags.length > 0) {
    throw new GateError(
      'PRECONDITIONS_NOT_MET',
      'All required safety flags must be true',
      { fields: failedFlags },
    );
  }

  const { cityNorm, titleNorm, salaryK } = validateJob(input);

  const companyNorm = normalizeCompany(input.company);
  const hrNorm = compactText(input.hrId);
  if (companyNorm === '') {
    throw new GateError('MISSING_FIELD', 'company normalizes to empty', {
      field: 'company',
    });
  }
  if (hrNorm === '') {
    throw new GateError('MISSING_FIELD', 'hrId normalizes to empty', {
      field: 'hrId',
    });
  }
  if (titleNorm === '') {
    throw new GateError('MISSING_FIELD', 'title normalizes to empty', {
      field: 'title',
    });
  }

  // Keep existing hashes and untagged records valid for the default account.
  const key = makeDedupeKey(companyNorm, titleNorm, hrNorm);
  const dedupeKey = input.profileId === DEFAULT_PROFILE_ID ? key : `${input.profileId}::${key}`;

  return {
    searchMs,
    insertedAt: insertedAtIso,
    cityNorm,
    titleNorm,
    salaryK,
    companyNorm,
    hrNorm,
    dedupeKey,
  };
}

function defaultLedger() {
  return {
    version: 1,
    halted: false,
    haltedAt: null,
    haltReason: null,
    lastSuccessAt: null,
    reservations: {},
    dedupe: {},
  };
}

function loadLedger(ledgerPath) {
  if (!fs.existsSync(ledgerPath)) return defaultLedger();
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  } catch {
    throw new GateError('LEDGER_CORRUPT', 'Ledger file is not valid JSON');
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    !parsed.reservations ||
    typeof parsed.reservations !== 'object' ||
    Array.isArray(parsed.reservations) ||
    !parsed.dedupe ||
    typeof parsed.dedupe !== 'object' ||
    Array.isArray(parsed.dedupe)
  ) {
    throw new GateError('LEDGER_CORRUPT', 'Ledger structure is invalid');
  }
  if (typeof parsed.halted !== 'boolean') throw new GateError('LEDGER_CORRUPT', 'Missing risk state');
  return parsed;
}

function atomicWriteJson(filePath, obj) {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  const data = `${JSON.stringify(obj, null, 2)}\n`;
  let fd;
  try {
    fd = fs.openSync(tmpPath, 'wx', 0o600);
    fs.writeFileSync(fd, data, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, filePath);
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore cleanup failure
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // renamed or never created
    }
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function maybeRemoveStaleLock(lockPath) {
  try {
    const stat = fs.statSync(lockPath);
    if (Date.now() - stat.mtimeMs < 30_000) return;
    let info = null;
    try {
      info = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    } catch {
      return;
    }
    if (info && isProcessAlive(info.pid)) return;
    fs.unlinkSync(lockPath);
  } catch {
    // Another process may have released it.
  }
}

function acquireLock(dataDir) {
  const lockPath = path.join(dataDir, 'gate.lock');
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, at: new Date().toISOString() }),
          'utf8',
        );
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return () => {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // lock already gone
        }
      };
    } catch (err) {
      if (!err || err.code !== 'EEXIST') {
        throw new GateError('LOCK_ERROR', 'Unable to acquire gate lock');
      }
      maybeRemoveStaleLock(lockPath);
      sleepSync(10);
    }
  }
  throw new GateError('GATE_BUSY', 'Gate ledger is busy; retry later');
}

function withLedgerLock(dataDir, fn) {
  fs.mkdirSync(dataDir, { recursive: true });
  const release = acquireLock(dataDir);
  try {
    return fn();
  } finally {
    release();
  }
}

function markSuccess(ledger, profileId, nowIso) {
  if (profileId === DEFAULT_PROFILE_ID) ledger.lastSuccessAt = nowIso;
  else (ledger.lastSuccessByProfile ??= {})[`profile:${profileId}`] = nowIso;
}

function cooldownWaitSeconds(lastSuccessAt, nowMs) {
  if (typeof lastSuccessAt !== 'string') return 0;
  const lastMs = Date.parse(lastSuccessAt);
  if (!Number.isFinite(lastMs)) return 0;
  const remaining = lastMs + COOLDOWN_MS - nowMs;
  if (remaining <= 0) return 0;
  return Math.min(COOLDOWN_MS / 1000, Math.max(1, Math.ceil(remaining / 1000)));
}

// A verified pre-click outcome keeps every dedupe key but is not a sent receipt.
// ALREADY_CONTACTED resolves the lock (real contact exists) but keeps dedupe and
// prior reservation blocks. Explicit non-sent outcomes release their dedupe key
// and no longer block re-precheck. Unknown and pending block every platform for
// that profile. Risk stops remain global.
const nativePlatforms = new Set(['zhaopin','job51','nowcoder','liepin']);
const noClick = new Set(['OFFLINE','ALREADY_CONTACTED','PREPARED_HANDOFF','AUTH_EXPIRED','VERIFICATION_REQUIRED','LIMIT']);
function unresolved(record) {
  return !(record.status === 'sent' || record.status === 'already_contacted'
    || (record.status === 'not_submitted'
      && nativePlatforms.has(record.platform) && noClick.has(record.receipt?.outcome) && !record.uncertain));
}

function handleReserve(input, { manual = false } = {}) {
  const nowMs = getNowMs();
  const v = validateReserve(input, nowMs, { manual });
  const dataDir = getDataDir();
  const ledgerPath = path.join(dataDir, 'ledger.json');
  const checkAction = manual ? 'manualCheck' : 'check';
  const reserveAction = manual ? 'manualReserve' : 'reserve';

  return withLedgerLock(dataDir, () => {
    const ledger = loadLedger(ledgerPath);

    if (ledger.halted) {
      throw new GateError('RISK_STOPPED', 'Gate is risk-stopped', {
        haltReason: ledger.haltReason ?? null,
      });
    }

    if (hasOwn(ledger.dedupe, v.dedupeKey)) {
      throw new GateError(
        'DUPLICATE',
        'Duplicate reservation for company + title + HR',
        { existingTicket: ledger.dedupe[v.dedupeKey] },
      );
    }

    const prior = Object.values(ledger.reservations).filter(
      r => sameProfile(r, input.profileId) && !(r.status === 'not_submitted' && !r.uncertain),
    );
    if (prior.some(r => r.companyNorm === v.companyNorm || r.jobId === input.jobId.trim()
        || compactText(r.hrId) === v.hrNorm)) {
      throw new GateError('DUPLICATE', 'Company, job or recruiter already reserved');
    }

    const lastSuccessAt = input.profileId === DEFAULT_PROFILE_ID
      ? ledger.lastSuccessAt : ledger.lastSuccessByProfile?.[`profile:${input.profileId}`];
    const waitSeconds = cooldownWaitSeconds(lastSuccessAt, nowMs);
    if (waitSeconds > 0) {
      throw new GateError(
        'COOLDOWN',
        'Reservation succeeded recently; wait before next check or reserve',
        {
          waitSeconds,
          cooldownUntil: new Date(Date.parse(lastSuccessAt) + COOLDOWN_MS).toISOString(),
        },
      );
    }

    if (prior.some(unresolved)) throw new GateError('PENDING', 'Unresolved reservation');
    if (input.action === checkAction) {
      return { ok: true, action: checkAction };
    }
    const nowIso = new Date(nowMs).toISOString();
    const ticket = `og_${crypto.randomUUID()}`;
    const record = {
      ticket,
      profileId: input.profileId,
      dedupeKey: v.dedupeKey,
      ...(input.policy?.platform ? { platform: input.policy.platform } : {}),
      jobId: input.jobId.trim(),
      hrId: input.hrId.trim(),
      company: input.company.trim(),
      companyNorm: v.companyNorm,
      title: input.title.trim(),
      titleNorm: v.titleNorm,
      city: input.city.trim(),
      cityNorm: v.cityNorm,
      salary: input.salary.trim(),
      salaryK: v.salaryK,
      searchAt: new Date(v.searchMs).toISOString(),
      ...(v.insertedAt ? { insertedAt: v.insertedAt } : {}),
      status: 'locked',
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    ledger.reservations[ticket] = record;
    ledger.dedupe[v.dedupeKey] = ticket;
    markSuccess(ledger, input.profileId, nowIso);
    atomicWriteJson(ledgerPath, ledger);

    return {
      ok: true,
      action: reserveAction,
      ticket,
      status: 'locked',
    };
  });
}

function handleReceipt(input) {
  if (typeof input.ticket !== 'string' || input.ticket.trim() === '') {
    throw new GateError('MISSING_FIELD', 'Missing or empty field: ticket', {
      field: 'ticket',
    });
  }
  const status = input.status;
  if (status !== 'sent' && status !== 'unknown' && status !== 'not_submitted') {
    throw new GateError(
      'INVALID_RECEIPT_STATUS',
      'Receipt status must be sent or unknown',
    );
  }

  const ticket = input.ticket.trim();
  const nowMs = getNowMs();
  const nowIso = new Date(nowMs).toISOString();
  const dataDir = getDataDir();
  const ledgerPath = path.join(dataDir, 'ledger.json');

  return withLedgerLock(dataDir, () => {
    const ledger = loadLedger(ledgerPath);
    if (!hasOwn(ledger.reservations, ticket) || !sameProfile(ledger.reservations[ticket], input.profileId)) {
      throw new GateError('NOT_FOUND', 'Unknown ticket', { ticket });
    }
    const record = ledger.reservations[ticket];

    if (status === 'not_submitted') {
      if (record.status !== 'locked' || record.uncertain || !nativePlatforms.has(record.platform)
          || !noClick.has(input.outcome) || input.submitted !== false || ledger.halted)
        throw new GateError('INVALID_RECEIPT_STATUS', 'Cannot resolve this ticket');
      record.updatedAt = nowIso;
      record.receipt = { status, outcome: input.outcome, at: nowIso };
      if (input.outcome === 'ALREADY_CONTACTED') {
        record.status = 'already_contacted';
      } else {
        record.status = status;
        if (record.dedupeKey && ledger.dedupe[record.dedupeKey] === ticket) {
          delete ledger.dedupe[record.dedupeKey];
        }
      }
      atomicWriteJson(ledgerPath, ledger);
      return { ok:true, action:'receipt', status: record.status, ticket, unlocked:true };
    }
    if (record.status === 'not_submitted') throw new GateError('INVALID_RECEIPT_STATUS', 'Ticket closed');
    if (status === 'unknown') {
      if (nativePlatforms.has(record.platform) && record.status === 'locked') {
        record.uncertain = true;
        atomicWriteJson(ledgerPath, ledger);
      }
      return {
        ok: true,
        action: 'receipt',
        ticket,
        status: record.status,
        unlocked: record.status === 'sent',
        unchanged: true,
      };
    }

    if (record.status === 'risk') {
      throw new GateError(
        'RISK_LOCKED',
        'Risk-locked ticket cannot be unlocked by receipt',
        { ticket },
      );
    }

    if (record.status === 'sent') {
      return {
        ok: true,
        action: 'receipt',
        ticket,
        status: 'sent',
        unlocked: true,
        unchanged: true,
      };
    }

    record.status = 'sent';
    record.updatedAt = nowIso;
    record.receipt = { status: 'sent', at: nowIso };
    markSuccess(ledger, input.profileId, nowIso);
    atomicWriteJson(ledgerPath, ledger);

    return {
      ok: true,
      action: 'receipt',
      ticket,
      status: 'sent',
      unlocked: true,
    };
  });
}

function handleRisk(input) {
  let ticket = null;
  if (input.ticket !== undefined && input.ticket !== null) {
    if (typeof input.ticket !== 'string') {
      throw new GateError('INVALID_FIELD', 'ticket must be a string', {
        field: 'ticket',
      });
    }
    if (input.ticket.trim() !== '') ticket = input.ticket.trim();
  }

  const reason =
    typeof input.reason === 'string' && input.reason.trim() !== ''
      ? input.reason.trim().slice(0, 500)
      : 'risk';

  const nowMs = getNowMs();
  const nowIso = new Date(nowMs).toISOString();
  const dataDir = getDataDir();
  const ledgerPath = path.join(dataDir, 'ledger.json');

  return withLedgerLock(dataDir, () => {
    const ledger = loadLedger(ledgerPath);

    ledger.halted = true;
    ledger.haltedAt = nowIso;
    ledger.haltReason = reason;

    let ticketFound = null;
    let ticketStatus = null;
    if (ticket) {
      if (hasOwn(ledger.reservations, ticket) && sameProfile(ledger.reservations[ticket], input.profileId)) {
        ticketFound = true;
        const record = ledger.reservations[ticket];
        if (record.status !== 'sent') {
          record.status = 'risk';
          record.updatedAt = nowIso;
          record.risk = { reason, at: nowIso };
        }
        ticketStatus = record.status;
      } else {
        ticketFound = false;
      }
    }

    atomicWriteJson(ledgerPath, ledger);

    return {
      ok: true,
      action: 'risk',
      halted: true,
      ticket,
      ticketFound,
      ticketStatus,
    };
  });
}

function main() {
  let action = null;
  try {
    const raw = fs.readFileSync(0, 'utf8');
    let input;
    try {
      input = JSON.parse(raw);
    } catch {
      throw new GateError('INVALID_JSON', 'stdin must be valid JSON');
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new GateError('INVALID_INPUT', 'stdin JSON must be an object');
    }

    action = typeof input.action === 'string' ? input.action : null;
    if (!action) {
      throw new GateError('MISSING_ACTION', 'action is required');
    }

    input.profileId = readProfileId(input);
    let result;
    if (action === 'manualStatus') {
      const ledger = loadLedger(path.join(getDataDir(), 'ledger.json'));
      if (ledger.halted) throw new GateError('RISK_STOPPED','Gate is risk-stopped');
      if (Object.values(ledger.reservations).some(r => sameProfile(r, input.profileId) && unresolved(r))) {
        throw new GateError('PENDING','Unresolved reservation');
      }
      result = {ok:true,action};
    } else if (action === 'reserve' || action === 'check') {
      result = handleReserve(input);
    } else if (action === 'manualReserve' || action === 'manualCheck') {
      result = handleReserve(input, { manual: true });
    } else if (action === 'receipt') {
      result = handleReceipt(input);
    } else if (action === 'risk') {
      result = handleRisk(input);
    } else {
      throw new GateError('UNKNOWN_ACTION', `Unknown action: ${action}`);
    }

    emit(result, 0);
  } catch (err) {
    if (err instanceof GateError) {
      const out = {
        ok: false,
        action,
        code: err.code,
        message: err.message,
      };
      if (err.details !== undefined) out.details = err.details;
      emit(out, 1);
      return;
    }
    emit(
      {
        ok: false,
        action,
        code: 'INTERNAL_ERROR',
        message: err && err.message ? String(err.message) : 'Internal error',
      },
      1,
    );
  }
}

main();

