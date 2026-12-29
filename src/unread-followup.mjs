/**
 * R-004 昨日未读跟进（Node 侧纯逻辑 + SQLite 账本 + AI 草稿 + 发送闸门）
 *
 * 设计约束：
 * - 只依赖 Node 内置能力（node:crypto / 全局 fetch / 传入的 node:sqlite DatabaseSync），零新增 npm 依赖。
 * - 固定按北京时间（UTC+8）划分自然日，不依赖本机时区。
 * - 只信任真实消息时间（msg_ts_ms / msg_date / 显式时间原文），绝不回退 updated_at / last_synced_at / fetched_at。
 * - 生成阶段绝不发送；发送阶段必须二次确认 + 原子占位 + 发送前即时复核。
 * - 发送结果不明确（风控/超时/异常/非明确 textSent）一律写入 UNKNOWN 永久锁定，不自动重试。
 * - 跟进不写 delivery_logs，不计入今日新增投递数/首招呼数。
 */

import crypto from "node:crypto";

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
export const MAX_FOLLOWUP_TEXT_LENGTH = 300;

const ACTIVE_LEDGER_STATUSES = ["PENDING", "SENT", "UNKNOWN"];
const ALLOWED_COMPLETE_STATUSES = new Set(["SENT", "UNKNOWN", "CANCELLED"]);
const CLOSED_JOB_STATUSES = new Set([
  "REJECTED",
  "CLOSED",
  "INVALID",
  "EXPIRED",
  "OFFLINE",
  "CANCELLED",
  "CANCELED",
  "STOPPED",
  "FAILED",
]);
const REPLIED_JOB_STATUSES = new Set(["REPLIED", "INTERVIEW"]);
const RISK_ERROR_RE = /VERIFICATION|CAPTCHA|RISK|SECURITY|STOPPED|BLOCKED|风控|验证码|安全验证|账号异常|账号受限/i;

function pad2(n) {
  return String(n).padStart(2, "0");
}

function safeJsonParse(text, fallback) {
  if (text && typeof text === "object") return text;
  try {
    return text ? JSON.parse(String(text)) : fallback;
  } catch {
    return fallback;
  }
}

function sha1Hex(text) {
  return crypto.createHash("sha1").update(String(text ?? "")).digest("hex");
}

function normalizePlatformValue(platform) {
  const p = String(platform ?? "").trim().toLowerCase();
  return p || "boss";
}

function normalizeJobPlatform(job) {
  return normalizePlatformValue(job?.platform);
}

function getJobMeta(job) {
  if (job?.external_meta && typeof job.external_meta === "object") return job.external_meta;
  const parsed = safeJsonParse(job?.external_meta_json, {});
  return parsed && typeof parsed === "object" ? parsed : {};
}

// ---------------------------------------------------------------------------
// 北京时间与消息时间（AC-01 / AC-09）
// ---------------------------------------------------------------------------

export function beijingDateKey(tsMs) {
  const raw = typeof tsMs === "string" && /^\d+$/.test(tsMs.trim()) ? Number(tsMs.trim()) : Number(tsMs);
  if (!Number.isFinite(raw)) return "";
  const d = new Date(raw + BEIJING_OFFSET_MS);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

export function beijingYesterdayKey(nowMs = Date.now()) {
  const raw = Number(nowMs);
  if (!Number.isFinite(raw)) return "";
  return beijingDateKey(raw - DAY_MS);
}

function validYmd(year, month, day) {
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return "";
  if (y < 1970 || y > 9999 || m < 1 || m > 12 || d < 1 || d > 31) return "";
  const probe = new Date(Date.UTC(y, m - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== m - 1 || probe.getUTCDate() !== d) return "";
  return `${y}-${pad2(m)}-${pad2(d)}`;
}

function parseExplicitMessageDateKey(raw, nowMs) {
  const text = String(raw ?? "").trim();
  if (!text || text === "最新" || text === "未知") return "";

  // epoch seconds / milliseconds
  if (/^\d{12,13}$/.test(text)) return beijingDateKey(Number(text));
  if (/^\d{10}$/.test(text)) return beijingDateKey(Number(text) * 1000);

  // ISO / YYYY-MM-DD HH:mm[:ss]（带时区按绝对时刻换算北京时间，无时区按北京时间墙上时间）
  let m = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/i);
  if (m) {
    const [, y, mo, d, hh, mm, ss, tz] = m;
    if (tz) {
      const tzNorm = tz.toUpperCase() === "Z" ? "Z" : tz.replace(/^([+-]\d{2})(\d{2})$/, "$1:$2");
      const iso = `${y}-${pad2(mo)}-${pad2(d)}T${pad2(hh)}:${pad2(mm)}:${pad2(ss || 0)}${tzNorm}`;
      const ms = Date.parse(iso);
      return Number.isFinite(ms) ? beijingDateKey(ms) : "";
    }
    return validYmd(y, mo, d);
  }

  // YYYY年M月D日 [HH:mm]
  m = text.match(/^(\d{4})年(\d{1,2})月(\d{1,2})日(?:\s*.*)?$/);
  if (m) return validYmd(m[1], m[2], m[3]);

  // YYYY-MM-DD / YYYY/MM/DD（纯日期）
  m = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (m) return validYmd(m[1], m[2], m[3]);

  // 今天 / 昨天 / 前天（可带 HH:mm）
  m = text.match(/^(今天|昨天|前天)(?:\s+\d{1,2}[:：]\d{2}(?::\d{2})?)?$/);
  if (m) {
    const offset = m[1] === "今天" ? 0 : m[1] === "昨天" ? 1 : 2;
    return beijingDateKey(Number(nowMs) - offset * DAY_MS);
  }

  return "";
}

function resolveMessageDateKey(msg, nowMs = Date.now()) {
  if (!msg || typeof msg !== "object") return "";
  const tsRaw = msg.msg_ts_ms ?? msg.msgTsMs;
  if (tsRaw !== null && tsRaw !== undefined && tsRaw !== "" && Number.isFinite(Number(tsRaw)) && Number(tsRaw) > 0) {
    return beijingDateKey(Number(tsRaw));
  }
  const dateRaw = String(msg.msg_date ?? msg.msgDate ?? "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateRaw)) {
    const valid = validYmd(dateRaw.slice(0, 4), dateRaw.slice(5, 7), dateRaw.slice(8, 10));
    if (valid) return valid;
  }
  if (String(msg.time_precision ?? "").trim().toLowerCase() === "unknown") return "";
  // 仅解析显式时间原文；裸 HH:mm / 最新 / fetched_at / updated_at / last_synced_at 一律不猜。
  return parseExplicitMessageDateKey(msg.time_raw ?? msg.time ?? "", nowMs);
}

// ---------------------------------------------------------------------------
// 会话 / 招聘者键
// ---------------------------------------------------------------------------

export function resolveThreadKey(job = {}) {
  const platform = normalizeJobPlatform(job);
  const direct = [
    job.thread_id,
    job.threadId,
    job.conversation_id,
    job.conversationId,
    job.chat_thread_id,
    job.chatThreadId,
    job.external_id,
    job.externalId,
  ]
    .map((v) => String(v ?? "").trim())
    .find(Boolean);
  if (direct) return direct;

  const url = String(job.job_url || job.jobUrl || "").trim();
  if (url) return `url:${sha1Hex(url).slice(0, 24)}`;

  const recruiterKey = resolveRecruiterKey(job);
  const company = String(job.company_name || job.companyName || "").trim().toLowerCase();
  const title = String(job.job_title || job.jobTitle || "").trim().toLowerCase();
  const jobId = job.id !== null && job.id !== undefined ? String(job.id) : "";
  const basis = [platform, company, title, recruiterKey, jobId].join("|");
  if (basis.replace(/\|/g, "")) return `thread:${sha1Hex(basis).slice(0, 24)}`;
  return "thread:unknown";
}

export function resolveRecruiterKey(job = {}) {
  const meta = getJobMeta(job);
  const candidates = [
    job.recruiter_key,
    job.recruiterKey,
    job.peer,
    job.hr_peer,
    job.hrPeer,
    job.recruiter_id,
    job.recruiterId,
    job.hr_id,
    job.hrId,
    meta.recruiter_key,
    meta.recruiterKey,
    meta.peer,
    meta.recruiter_id,
    meta.recruiterId,
    meta.hr_id,
    meta.hrId,
  ];
  for (const c of candidates) {
    const s = String(c ?? "").trim();
    if (s) return s;
  }
  const name = String(job.recruiter_name || job.recruiterName || meta.recruiter_name || meta.recruiterName || "").trim();
  if (name) return `name:${name}`;
  return "";
}

// ---------------------------------------------------------------------------
// 消息解析与未读资格判定（AC-01 / AC-02 / AC-09）
// ---------------------------------------------------------------------------

function getJobMessages(job) {
  if (!job || typeof job !== "object") return [];
  let arr = job.chat_messages;
  if (!Array.isArray(arr)) arr = job.messages;
  if (!Array.isArray(arr) && typeof job.chat_messages_json === "string") arr = safeJsonParse(job.chat_messages_json, []);
  if (!Array.isArray(arr) && typeof job.chat_messages === "string") arr = safeJsonParse(job.chat_messages, []);
  return Array.isArray(arr) ? arr.filter((m) => m && typeof m === "object") : [];
}

function senderKey(m) {
  return String(m?.sender ?? "").trim().toUpperCase();
}

function isMeMessage(m) {
  const s = senderKey(m);
  return s === "ME" || s === "SELF" || s === "我";
}

function isSystemMessage(m) {
  return senderKey(m) === "SYSTEM";
}

function isHrMessage(m) {
  const s = senderKey(m);
  return Boolean(s) && !isMeMessage(m) && !isSystemMessage(m);
}

function isImageMessage(m) {
  return String(m?.kind ?? "").trim().toLowerCase() === "image" || Boolean(m?.imageUrl || m?.image_url);
}

function messageText(m) {
  return String(m?.text ?? "").trim();
}

function findFirstMeMessage(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    if (!m || isSystemMessage(m)) continue;
    if (isMeMessage(m)) return { index: i, message: m };
  }
  return null;
}

function getFirstGreetingTextFromMessages(messages) {
  const first = findFirstMeMessage(messages);
  if (!first) return "";
  return isImageMessage(first.message) ? "" : messageText(first.message);
}

function lookupStatusMap(mapOrObj, key) {
  if (!key || !mapOrObj) return "";
  if (mapOrObj instanceof Map) return String(mapOrObj.get(key) || "");
  if (typeof mapOrObj === "object") return String(mapOrObj[key] || "");
  return "";
}

function findLockRow(rows, scope, key) {
  if (!Array.isArray(rows)) return null;
  return rows.find((r) => {
    if (!r || typeof r !== "object") return false;
    const status = String(r.status ?? "").trim().toUpperCase();
    if (!ACTIVE_LEDGER_STATUSES.includes(status)) return false;
    if (scope === "thread") return String(r.thread_key ?? r.threadKey ?? "") === key;
    return Boolean(key) && String(r.recruiter_key ?? r.recruiterKey ?? "") === key;
  }) || null;
}

function checkLocks(locks, threadKey, recruiterKey) {
  if (!locks) return { locked: false };
  if (Array.isArray(locks)) {
    const hit = findLockRow(locks, "thread", threadKey) || (recruiterKey ? findLockRow(locks, "recruiter", recruiterKey) : null);
    if (!hit) return { locked: false };
    const status = String(hit.status ?? "").trim().toUpperCase();
    const scope = String(hit.thread_key ?? hit.threadKey ?? "") === threadKey ? "thread" : "recruiter";
    return { locked: true, status, scope, entry: hit };
  }
  if (locks instanceof Set) {
    return locks.has(threadKey) ? { locked: true, status: "SENT", scope: "thread" } : { locked: false };
  }
  if (typeof locks !== "object") return { locked: false };

  const threadStatus = lookupStatusMap(locks.threadStatuses, threadKey);
  if (threadStatus) {
    return {
      locked: true,
      status: threadStatus.toUpperCase(),
      scope: "thread",
      entry: findLockRow(locks.rows, "thread", threadKey),
    };
  }
  const recruiterStatus = recruiterKey ? lookupStatusMap(locks.recruiterStatuses, recruiterKey) : "";
  if (recruiterStatus) {
    return {
      locked: true,
      status: recruiterStatus.toUpperCase(),
      scope: "recruiter",
      entry: findLockRow(locks.rows, "recruiter", recruiterKey),
    };
  }
  const threads = locks.threads ?? locks.threadKeys ?? locks.thread_keys;
  const hasThread = threads instanceof Set ? threads.has(threadKey) : Array.isArray(threads) ? threads.includes(threadKey) : false;
  if (hasThread) {
    return { locked: true, status: "SENT", scope: "thread", entry: findLockRow(locks.rows, "thread", threadKey) };
  }
  const recruiters = locks.recruiters ?? locks.recruiterKeys ?? locks.recruiter_keys;
  const hasRecruiter = recruiterKey && (recruiters instanceof Set ? recruiters.has(recruiterKey) : Array.isArray(recruiters) ? recruiters.includes(recruiterKey) : false);
  if (hasRecruiter) {
    return { locked: true, status: "SENT", scope: "recruiter", entry: findLockRow(locks.rows, "recruiter", recruiterKey) };
  }
  if (Array.isArray(locks.rows)) {
    const hit = findLockRow(locks.rows, "thread", threadKey) || (recruiterKey ? findLockRow(locks.rows, "recruiter", recruiterKey) : null);
    if (hit) {
      const status = String(hit.status ?? "").trim().toUpperCase();
      const scope = String(hit.thread_key ?? hit.threadKey ?? "") === threadKey ? "thread" : "recruiter";
      return { locked: true, status, scope, entry: hit };
    }
  }
  return { locked: false };
}

export function evaluateYesterdayUnread(job, locks = null, nowMs = Date.now()) {
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const yesterdayKey = beijingYesterdayKey(now);
  const platform = normalizeJobPlatform(job);
  const threadKey = resolveThreadKey(job || {});
  const recruiterKey = resolveRecruiterKey(job || {});
  const base = {
    eligible: false,
    ok: false,
    code: "",
    reason: "",
    platform,
    threadKey,
    recruiterKey,
    yesterdayKey,
    firstGreeting: null,
    firstGreetingText: "",
    firstGreetingDateKey: "",
    receipt: "",
  };
  const fail = (code, reason, extra = {}) => ({ ...base, ...extra, eligible: false, ok: false, code, reason });

  if (!job || typeof job !== "object") return fail("INVALID_JOB", "岗位数据无效");
  if (platform !== "boss") return fail("UNSUPPORTED_PLATFORM", "仅 BOSS 直聘支持逐条未读回执");

  const meta = getJobMeta(job);
  if (
    job.preview_only === true
    || job.previewOnly === true
    || job.sync_preview_only === true
    || job.messages_preview_only === true
    || meta.preview_only === true
    || meta.previewOnly === true
  ) {
    return fail("PREVIEW_ONLY", "仅有预览消息，尚未同步完整会话");
  }

  const status = String(job.status ?? "").trim().toUpperCase();
  if (CLOSED_JOB_STATUSES.has(status)) return fail("JOB_CLOSED", "岗位已关闭、失效或被拒绝");
  if (
    job.job_closed === true
    || job.jobClosed === true
    || job.closed === true
    || job.invalid === true
    || job.job_invalid === true
    || job.jobInvalid === true
    || job.is_closed === true
    || job.isClosed === true
    || job.rejected === true
    || job.is_rejected === true
    || job.isRejected === true
    || job.valid === false
    || job.is_valid === false
    || job.isValid === false
    || meta.job_closed === true
    || meta.closed === true
    || meta.invalid === true
    || meta.rejected === true
  ) {
    return fail("JOB_CLOSED", "岗位已关闭、失效或被拒绝");
  }
  const stageText = [
    job.platform_stage,
    job.boss_stage,
    meta.platform_stage,
    meta.boss_stage,
    meta.job_status,
    meta.jobStatus,
    job.job_status,
  ]
    .filter(Boolean)
    .join(" ");
  if (/(已关闭|岗位关闭|停止招聘|已下线|失效|已结束|已招满|不合适|已拒绝|拒绝|REJECTED|CLOSED|INVALID|EXPIRED|OFFLINE)/i.test(stageText)) {
    return fail("JOB_CLOSED", "岗位已关闭、失效或被拒绝");
  }
  if (REPLIED_JOB_STATUSES.has(status)) return fail("HAS_HR_REPLY", "对方已有回复");
  if (Number(job.boss_unread_count || 0) > 0) {
    return fail("INBOX_UNREAD", "收件箱仍有未读消息，不属于对方未读我方首招呼");
  }

  const messages = getJobMessages(job);
  const firstMe = findFirstMeMessage(messages);
  if (!firstMe) return fail("NO_FIRST_GREETING", "未找到我方首招呼消息");
  const firstGreeting = firstMe.message;
  const firstGreetingText = messageText(firstGreeting);
  if (!firstGreetingText || isImageMessage(firstGreeting)) {
    return fail("NO_FIRST_GREETING", "首条我方消息不是文字首招呼");
  }
  const receipt = firstGreeting.receipt === null || firstGreeting.receipt === undefined
    ? ""
    : String(firstGreeting.receipt).trim();
  const firstGreetingDateKey = resolveMessageDateKey(firstGreeting, now);
  const info = {
    firstGreeting,
    firstGreetingText,
    firstGreetingDateKey,
    receipt,
    firstGreetingIndex: firstMe.index,
  };

  if (messages.some((m, i) => i !== firstMe.index && isHrMessage(m))) {
    return fail("HAS_HR_REPLY", "对方已有回复", info);
  }
  if (messages.some((m, i) => i > firstMe.index && isMeMessage(m))) {
    return fail("ALREADY_FOLLOWED_UP", "已追加过跟进消息", info);
  }
  if (!receipt) return fail("RECEIPT_UNKNOWN", "首招呼没有明确未读回执", info);
  if (receipt === "已读") return fail("RECEIPT_READ", "首招呼已读", info);
  if (receipt === "送达" || receipt === "已送达") return fail("RECEIPT_DELIVERED", "首招呼仅送达，未明确未读", info);
  if (receipt !== "未读") return fail("RECEIPT_NOT_UNREAD", `首招呼回执为「${receipt}」，不是明确未读`, info);

  if (!firstGreetingDateKey) return fail("TIME_UNKNOWN", "首招呼缺少真实消息时间，不能使用同步时间代替", info);
  if (firstGreetingDateKey !== yesterdayKey) {
    return fail("NOT_YESTERDAY", `首招呼日期 ${firstGreetingDateKey} 不是昨日 ${yesterdayKey}`, info);
  }

  const lockInfo = checkLocks(locks, threadKey, recruiterKey);
  if (lockInfo.locked) {
    const code = lockInfo.status === "UNKNOWN"
      ? "LOCKED_UNKNOWN"
      : lockInfo.status === "PENDING"
        ? "IN_FLIGHT"
        : "ALREADY_FOLLOWED_UP";
    const reason = code === "LOCKED_UNKNOWN"
      ? "该会话/招聘者处于未知回执锁定状态，禁止自动重试"
      : code === "IN_FLIGHT"
        ? "该会话/招聘者正在发送中"
        : "该会话/招聘者已跟进过";
    return fail(code, reason, { ...info, lockStatus: lockInfo.status, lockScope: lockInfo.scope, existing: lockInfo.entry || null });
  }

  return { ...base, ...info, eligible: true, ok: true, code: "ELIGIBLE", reason: "" };
}

// ---------------------------------------------------------------------------
// SQLite 持久化账本与原子防重 / 未知锁（AC-08）
// ---------------------------------------------------------------------------

export function ensureUnreadFollowupSchema(sqliteDb) {
  if (!sqliteDb || typeof sqliteDb.exec !== "function") {
    throw new Error("ensureUnreadFollowupSchema 需要传入 node:sqlite DatabaseSync");
  }
  sqliteDb.exec(`
    CREATE TABLE IF NOT EXISTS unread_followup_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_id TEXT NOT NULL,
      platform TEXT NOT NULL DEFAULT 'boss',
      job_id INTEGER,
      thread_key TEXT NOT NULL,
      recruiter_key TEXT NOT NULL DEFAULT '',
      first_greeting_date TEXT NOT NULL DEFAULT '',
      draft_text TEXT NOT NULL DEFAULT '',
      receipt_before TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'PENDING',
      receipt_after TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT NOT NULL DEFAULT ''
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_unread_followup_active_thread
      ON unread_followup_ledger(profile_id, platform, thread_key)
      WHERE status IN ('PENDING','SENT','UNKNOWN');
    CREATE UNIQUE INDEX IF NOT EXISTS idx_unread_followup_active_recruiter
      ON unread_followup_ledger(profile_id, platform, recruiter_key)
      WHERE recruiter_key != '' AND status IN ('PENDING','SENT','UNKNOWN');
  `);
  return true;
}

function hydrateLedgerRow(row) {
  if (!row) return null;
  return {
    ...row,
    id: Number(row.id),
    profileId: row.profile_id,
    platform: row.platform,
    jobId: row.job_id === null || row.job_id === undefined ? null : Number(row.job_id),
    threadKey: row.thread_key,
    recruiterKey: row.recruiter_key,
    firstGreetingDate: row.first_greeting_date,
    draftText: row.draft_text,
    receiptBefore: row.receipt_before,
    status: row.status,
    receiptAfter: row.receipt_after,
    reason: row.reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}

function findActiveConflictRow(sqliteDb, profileId, platform, threadKey, recruiterKey) {
  const byThread = threadKey
    ? sqliteDb.prepare(`
        SELECT * FROM unread_followup_ledger
        WHERE profile_id = ? AND platform = ? AND thread_key = ?
          AND status IN ('PENDING','SENT','UNKNOWN')
        ORDER BY id DESC LIMIT 1
      `).get(profileId, platform, threadKey)
    : null;
  const byRecruiter = recruiterKey
    ? sqliteDb.prepare(`
        SELECT * FROM unread_followup_ledger
        WHERE profile_id = ? AND platform = ? AND recruiter_key = ?
          AND status IN ('PENDING','SENT','UNKNOWN')
        ORDER BY id DESC LIMIT 1
      `).get(profileId, platform, recruiterKey)
    : null;
  const candidates = [byThread, byRecruiter].filter(Boolean);
  if (candidates.length === 0) return null;
  const priority = { UNKNOWN: 3, PENDING: 2, SENT: 1 };
  candidates.sort((a, b) => (priority[String(b.status).toUpperCase()] || 0) - (priority[String(a.status).toUpperCase()] || 0));
  return candidates[0];
}

export function loadUnreadFollowupLocks(sqliteDb, profileId, platform = "boss") {
  ensureUnreadFollowupSchema(sqliteDb);
  const pid = String(profileId ?? "").trim();
  const plat = normalizePlatformValue(platform);
  const rows = sqliteDb
    .prepare(`
      SELECT * FROM unread_followup_ledger
      WHERE profile_id = ? AND platform = ? AND status IN ('PENDING','SENT','UNKNOWN')
      ORDER BY id ASC
    `)
    .all(pid, plat)
    .map(hydrateLedgerRow);
  const threadStatuses = {};
  const recruiterStatuses = {};
  for (const row of rows) {
    if (row.threadKey) threadStatuses[row.threadKey] = row.status;
    if (row.recruiterKey) recruiterStatuses[row.recruiterKey] = row.status;
  }
  const threads = Object.keys(threadStatuses);
  const recruiters = Object.keys(recruiterStatuses);
  return {
    threads,
    recruiters,
    threadStatuses,
    recruiterStatuses,
    rows,
    threadSet: new Set(threads),
    recruiterSet: new Set(recruiters),
  };
}

export function claimUnreadFollowupAttempt(sqliteDb, params = {}) {
  ensureUnreadFollowupSchema(sqliteDb);
  const profileId = String(params.profileId ?? "").trim();
  const platform = normalizePlatformValue(params.platform);
  const jobId = params.jobId === null || params.jobId === undefined || params.jobId === "" ? null : Number(params.jobId);
  const threadKey = String(params.threadKey ?? "").trim();
  const recruiterKey = String(params.recruiterKey ?? "").trim();
  const firstGreetingDate = String(params.firstGreetingDate ?? "").trim();
  const draftText = String(params.draftText ?? "").trim();
  const receiptBefore = String(params.receiptBefore ?? "").trim();
  const now = Number.isFinite(Number(params.nowMs)) ? Number(params.nowMs) : Date.now();
  const ts = new Date(now).toISOString();

  if (!profileId) return { ok: false, code: "INVALID_ARGUMENT", error: "profileId 不能为空" };
  if (!threadKey) return { ok: false, code: "INVALID_ARGUMENT", error: "threadKey 不能为空" };

  try {
    const info = sqliteDb.prepare(`
      INSERT INTO unread_followup_ledger (
        profile_id, platform, job_id, thread_key, recruiter_key,
        first_greeting_date, draft_text, receipt_before, status,
        receipt_after, reason, created_at, updated_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', '', '', ?, ?, '')
    `).run(
      profileId,
      platform,
      Number.isFinite(jobId) ? jobId : null,
      threadKey,
      recruiterKey,
      firstGreetingDate,
      draftText,
      receiptBefore,
      ts,
      ts
    );
    const ledgerId = Number(info.lastInsertRowid);
    const row = sqliteDb.prepare("SELECT * FROM unread_followup_ledger WHERE id = ?").get(ledgerId);
    return { ok: true, ledgerId, id: ledgerId, status: "PENDING", entry: hydrateLedgerRow(row) };
  } catch (err) {
    const message = String(err?.message || err);
    if (!/UNIQUE constraint failed/i.test(message)) throw err;
    const existing = findActiveConflictRow(sqliteDb, profileId, platform, threadKey, recruiterKey);
    const status = String(existing?.status ?? "").trim().toUpperCase();
    const code = status === "UNKNOWN" ? "LOCKED_UNKNOWN" : status === "PENDING" ? "IN_FLIGHT" : "ALREADY_FOLLOWED_UP";
    const error = code === "LOCKED_UNKNOWN"
      ? "该会话/招聘者处于未知回执锁定状态，禁止自动重试"
      : code === "IN_FLIGHT"
        ? "该会话/招聘者正在发送中"
        : "该会话/招聘者已跟进过";
    return {
      ok: false,
      code,
      error,
      status,
      ledgerStatus: status,
      existing: hydrateLedgerRow(existing),
    };
  }
}

export function completeUnreadFollowup(sqliteDb, ledgerId, patch = {}) {
  ensureUnreadFollowupSchema(sqliteDb);
  const id = Number(ledgerId);
  if (!Number.isInteger(id) || id <= 0) return { ok: false, code: "INVALID_LEDGER_ID", error: "ledgerId 无效" };
  const status = String(patch.status ?? "").trim().toUpperCase();
  if (!ALLOWED_COMPLETE_STATUSES.has(status)) {
    return { ok: false, code: "INVALID_STATUS", error: "status 仅支持 SENT / UNKNOWN / CANCELLED" };
  }
  const receiptAfter = String(patch.receiptAfter ?? "").trim();
  const reason = String(patch.reason ?? "").trim();
  const now = Number.isFinite(Number(patch.nowMs)) ? Number(patch.nowMs) : Date.now();
  const ts = new Date(now).toISOString();
  const info = sqliteDb.prepare(`
    UPDATE unread_followup_ledger
    SET status = ?, receipt_after = ?, reason = ?, updated_at = ?, completed_at = ?
    WHERE id = ?
  `).run(status, receiptAfter, reason, ts, ts, id);
  if (!info.changes) return { ok: false, code: "NOT_FOUND", error: "账本记录不存在" };
  const row = sqliteDb.prepare("SELECT * FROM unread_followup_ledger WHERE id = ?").get(id);
  return { ok: true, ledgerId: id, id, status, entry: hydrateLedgerRow(row) };
}

export function listUnreadFollowupLedger(sqliteDb, profileId) {
  ensureUnreadFollowupSchema(sqliteDb);
  const pid = String(profileId ?? "").trim();
  return sqliteDb
    .prepare("SELECT * FROM unread_followup_ledger WHERE profile_id = ? ORDER BY id DESC")
    .all(pid)
    .map(hydrateLedgerRow);
}

// ---------------------------------------------------------------------------
// 昨日未读草稿护栏（AC-04）
// ---------------------------------------------------------------------------

function normalizeForCompare(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[\s\u3000]+/g, "")
    .replace(/[，。！？、；：,.!?;:"'“”‘’（）()【】\[\]{}<>《》~～\-—_·…]/g, "");
}

function diceCoefficient(a, b) {
  const s1 = [...String(a ?? "")];
  const s2 = [...String(b ?? "")];
  if (s1.length === 0 || s2.length === 0) return 0;
  if (s1.length === 1 || s2.length === 1) return s1.join("") === s2.join("") ? 1 : 0;
  const counts = new Map();
  for (let i = 0; i < s1.length - 1; i++) {
    const bg = s1[i] + s1[i + 1];
    counts.set(bg, (counts.get(bg) || 0) + 1);
  }
  let overlap = 0;
  for (let i = 0; i < s2.length - 1; i++) {
    const bg = s2[i] + s2[i + 1];
    const available = counts.get(bg) || 0;
    if (available > 0) {
      overlap++;
      counts.set(bg, available - 1);
    }
  }
  return (2 * overlap) / ((s1.length - 1) + (s2.length - 1));
}

function resumeCorpusText(resume) {
  if (!resume || typeof resume !== "object") return "";
  const parts = [
    resume.summary,
    resume.raw_text,
    resume.rawText,
    Array.isArray(resume.skills) ? resume.skills.join(" ") : resume.skills,
    JSON.stringify(resume.experiences || []),
    JSON.stringify(resume.projects || []),
    JSON.stringify(resume.education || []),
  ];
  return parts.filter(Boolean).map((p) => String(p)).join(" ").toLowerCase();
}

const PLACEHOLDER_RE = /\{\{|\}\}|\[(?:你的?|姓名|名字|公司|岗位|职位|联系方式|手机号|邮箱|日期|时间|学校|专业)[^\]]*\]|【(?:你的?|姓名|名字|公司|岗位|职位|联系方式|手机号|邮箱)[^】]*】|TODO|PLACEHOLDER|占位符|(?<![A-Za-z])[xX]{3,}(?![A-Za-z])/;
const CONTACT_RE = /(?:\b1[3-9]\d{9}\b)|(?:[\w.+-]+@[\w-]+\.[A-Za-z]{2,})|(?:(?:微信|微信号|wechat|vx|wx|QQ号|qq号|手机号|联系电话|电话号)\s*[:：]?\s*[A-Za-z0-9_-]{3,})|(?:(?:我的|加我|联系我|打我).{0,6}(?:微信|电话|手机|邮箱|QQ))/i;
const CLAIMED_REPLY_PATTERNS = [
  /(?:您|你)(?:已经|已|刚刚?|刚才|之前)(?:回复|回我|答复|回应)/,
  /(?:您|你)回复了/,
  /(?:您|你)的(?:回复|反馈|答复)/,
  /(?:已|已经)收到(?:了)?(?:您|你)的?(?:回复|消息|反馈|答复)/,
  /(?:谢谢|感谢)(?:您|你)?.{0,4}(?:回复|反馈|答复)/,
  /(?:看到|看见)(?:了)?(?:您|你)的?(?:回复|消息|反馈)/,
  /(?:您|你)(?:之前|刚才|刚刚)?(?:说|提到|问|介绍)过/,
  /(?:您|你)(?:已|已经)?(?:看|读)过/,
  /回复了我/,
];
const READ_MONITOR_PATTERNS = [
  /未读|已读|没读|没看|没有看|还没看|还没读|未查看|已查看/,
  /阅读监测|阅读状态|阅读回执|回执|监测|监控|催读|催看|系统显示|后台显示|消息状态/,
];
const RESUME_ATTACH_PATTERNS = [
  /附(?:上|件|带)?(?:我的|个人|一份)?简历/,
  /(?:附件|图片)?简历(?:已|已经)?(?:发|附|随|上传|发送)/,
  /(?:已|已经)(?:发|发送|附上|上传|投递)(?:了)?(?:一份|我的|个人)?(?:附件|图片|个人)?简历/,
  /随(?:信)?附(?:上)?(?:我的)?简历/,
  /简历见附件/,
  /(?:发|发送|给)(?:您|你)(?:一份|我的)?(?:附件|图片)?简历/,
  /把(?:我的)?简历(?:发|附|上传)/,
  /简历(?:放|附)(?:在|到)?(?:附件|聊天|这里)/,
  /简历.{0,8}(?:发给|发您|发你|发送给|发过去|附上)/,
  /(?:发|附|传)(?:您|你)?(?:一份|我的)?简历/,
];
const GENERIC_EXPERIENCE_TOKENS = new Set([
  "项目", "项目里", "项目上", "团队", "团队里", "这里", "那里", "之前", "以前",
  "目前", "现在", "公司", "岗位", "这个", "那个", "日常", "平时", "测试", "开发",
  "业务", "实习", "学校", "贵司", "咱们", "对方", "这边", "那边", "工作",
]);

function hasFabricatedEmployerClaim(draftText, resume) {
  const corpus = resumeCorpusText(resume);
  if (!corpus) {
    // 没有可用简历时，任何“我在 XX 公司/科技工作过”的雇主陈述都视为编造
    return /(?:我|本人).{0,6}(?:在|任职于|就职于|工作于).{0,12}(?:公司|集团|科技|有限|银行|工作室|实验室|研究院)/.test(draftText);
  }
  const corpusCompact = corpus.replace(/\s+/g, "");
  const checkToken = (token, suffix = "") => {
    const cleaned = String(token || "").trim().replace(/^[\s，。,；;]+|[\s，。,；;]+$/g, "");
    if (!cleaned) return false;
    if (GENERIC_EXPERIENCE_TOKENS.has(cleaned)) return false;
    const full = `${cleaned}${suffix || ""}`.toLowerCase();
    const lower = cleaned.toLowerCase();
    return corpusCompact.includes(full) || corpus.includes(lower) || (suffix && corpusCompact.includes(`${lower}${suffix}`));
  };

  // 带公司/机构后缀的雇主陈述
  const suffixRe = /(?:我|本人)?(?:之前|以前|曾经|曾|目前|现在)?在\s*([A-Za-z0-9\u4e00-\u9fa5·]{2,20}?)(公司|集团|科技|有限|银行|工作室|实验室|研究院)/g;
  for (const m of draftText.matchAll(suffixRe)) {
    const token = m[1];
    const suffix = m[2];
    if (GENERIC_EXPERIENCE_TOKENS.has(token)) continue;
    if (!checkToken(token, suffix)) return true;
  }

  // 不带后缀但明确“我/本人在 XX 工作/任职/负责/实习过”的雇主陈述
  const verbRe = /(?:我|本人)(?:曾|曾经|之前|以前)?(?:在|任职于|就职于|工作于)\s*([A-Za-z0-9\u4e00-\u9fa5·]{2,16}?)(?:工作|任职|实习|上班|就职|负责|做过)/g;
  for (const m of draftText.matchAll(verbRe)) {
    const token = m[1];
    if (GENERIC_EXPERIENCE_TOKENS.has(token)) continue;
    if (!checkToken(token)) return true;
  }
  return false;
}

export function validateYesterdayUnreadDraft({ job = {}, resume = {}, firstGreeting = "", draft = "" } = {}) {
  const draftText = String(draft ?? "").trim();
  const errors = [];
  let greetingText = "";
  if (typeof firstGreeting === "string") greetingText = firstGreeting.trim();
  else if (firstGreeting && typeof firstGreeting === "object") greetingText = messageText(firstGreeting);
  if (!greetingText) greetingText = getFirstGreetingTextFromMessages(getJobMessages(job));

  if (!draftText) errors.push("跟进内容不能为空");
  if (draftText.length > MAX_FOLLOWUP_TEXT_LENGTH) {
    errors.push(`跟进内容过长（最多 ${MAX_FOLLOWUP_TEXT_LENGTH} 字）`);
  }

  if (draftText) {
    if (PLACEHOLDER_RE.test(draftText)) errors.push("跟进内容包含占位符");
    if (CONTACT_RE.test(draftText)) errors.push("跟进内容包含联系方式");

    const gNorm = normalizeForCompare(greetingText);
    const dNorm = normalizeForCompare(draftText);
    if (gNorm && dNorm) {
      if (dNorm === gNorm) {
        errors.push("不能重复发送首招呼内容");
      } else if (gNorm.length >= 6 && dNorm.includes(gNorm)) {
        errors.push("跟进内容不能包含/重复首招呼");
      } else if (dNorm.length >= 6 && gNorm.includes(dNorm)) {
        errors.push("跟进内容不能重复首招呼");
      } else if (diceCoefficient(gNorm, dNorm) >= 0.72) {
        errors.push("跟进内容与首招呼过于相似");
      }
    }

    if (CLAIMED_REPLY_PATTERNS.some((re) => re.test(draftText))) {
      errors.push("跟进内容不能声称对方已经回复");
    }
    if (READ_MONITOR_PATTERNS.some((re) => re.test(draftText))) {
      errors.push("跟进内容不能提及未读/已读/阅读监测或催读");
    }
    if (RESUME_ATTACH_PATTERNS.some((re) => re.test(draftText))) {
      errors.push("跟进内容不能附简历或声称已发简历");
    }
    if (hasFabricatedEmployerClaim(draftText, resume)) {
      errors.push("跟进内容不能编造简历中没有的雇主/工作经历");
    }
  }

  const ok = errors.length === 0;
  return {
    ok,
    valid: ok,
    errors,
    error: errors[0] || "",
    reason: errors[0] || "",
    code: ok ? "OK" : "DRAFT_REJECTED",
    draft: draftText,
  };
}

// ---------------------------------------------------------------------------
// 昨日未读专用 AI 草稿（AC-04 / AC-05）
// ---------------------------------------------------------------------------

function buildChatCompletionsUrl(baseUrl) {
  const clean = String(baseUrl ?? "").trim().replace(/\/+$/, "");
  if (!clean) return "";
  return clean.endsWith("/chat/completions") ? clean : `${clean}/chat/completions`;
}

function buildYesterdayUnreadPrompt({ job = {}, resume = {}, messages = [] }) {
  const list = Array.isArray(messages) ? messages : getJobMessages(job);
  const firstGreetingText = getFirstGreetingTextFromMessages(list);
  const threadText = list
    .filter((m) => m && !isSystemMessage(m))
    .slice(-12)
    .map((m) => {
      const who = isMeMessage(m) ? "我" : "对方";
      const body = isImageMessage(m) ? "[图片消息]" : messageText(m);
      const receipt = m.receipt ? `（回执:${m.receipt}）` : "";
      return `${who}${receipt}：${body}`;
    })
    .join("\n");
  const expText = (Array.isArray(resume.experiences) ? resume.experiences : [])
    .map((e) => `${e?.company || ""}｜${e?.role || ""}｜${e?.period || ""}\n${String(e?.content || e?.description || "").trim()}`)
    .filter(Boolean)
    .join("\n")
    .slice(0, 1000);
  const projText = (Array.isArray(resume.projects) ? resume.projects : [])
    .map((p) => `${p?.name || ""}${p?.role ? `（${p.role}）` : ""}\n${String(p?.content || p?.description || "").trim()}`)
    .filter(Boolean)
    .join("\n")
    .slice(0, 800);

  return [
    "你是求职者的 Boss 直聘沟通跟进助手。当前场景：昨天发出的首招呼对方明确未读，今天需要生成一条轻量、自然的跟进短句。",
    "",
    "【硬性规则】",
    "1. 只输出 1 条 35～95 字的中文短句，口语自然，不写列表/标题/引号。",
    "2. 绝对不能重复首招呼内容，也不能和首招呼高度相似。",
    "3. 绝对不能声称对方已经回复、已读、看过、说过什么。",
    "4. 绝对不能提及未读、已读、没看、阅读监测、回执、系统提示或催读。",
    "5. 严格基于候选人真实简历，不能编造简历里没有的雇主、公司或经历；没有可用经历时只问一个与岗位相关的问题。",
    "6. 绝对不能附简历、不能说已经发过简历/附件。",
    "7. 不能包含占位符（如 {{姓名}}）、手机号、邮箱、微信等联系方式。",
    "",
    `【目标岗位】${job.company_name || ""} | ${job.job_title || ""} | 薪资:${job.salary_range || ""} | 城市:${job.city || ""}`,
    `【岗位 JD 摘要】${String(job.jd_text || "").slice(0, 700)}`,
    "",
    "【候选人真实简历】",
    `- 经验标签：${resume.years_label || "未填写"}`,
    `- 个人简介：${String(resume.summary || "").slice(0, 400)}`,
    `- 技能：${Array.isArray(resume.skills) ? resume.skills.join("、") : String(resume.skills || "")}`,
    expText ? `- 工作经历：\n${expText}` : "- 工作经历：未填写",
    projText ? `- 项目经历：\n${projText}` : "- 项目经历：未填写",
    "",
    `【我方首招呼原文】${firstGreetingText || "（未找到）"}`,
    `【真实对话记录】\n${threadText || "（仅我方首招呼）"}`,
    "",
    '请只返回合法 JSON 对象（不要 Markdown 代码块）：{"text":"跟进正文"}',
  ].join("\n");
}

function extractLlmDraftText(data) {
  const message = data?.choices?.[0]?.message;
  let raw = message?.content;
  if (Array.isArray(raw)) {
    raw = raw.map((part) => (typeof part === "string" ? part : part?.text || "")).join("");
  }
  const content = String(raw ?? "").trim();
  if (!content) throw new Error("模型返回为空");
  const fenced = content.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const jsonMatch = fenced.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error("模型返回 JSON 解析失败");
  let parsed;
  try {
    parsed = JSON.parse(jsonMatch[0]);
  } catch {
    throw new Error("模型返回 JSON 解析失败");
  }
  if (!parsed || typeof parsed !== "object") throw new Error("模型返回 JSON 解析失败");
  let text = parsed.text ?? parsed.followup_text ?? parsed.followupText ?? parsed.draft ?? parsed.reply;
  if ((text === undefined || text === null || String(text).trim() === "") && Array.isArray(parsed.templates)) {
    text = parsed.templates[0]?.text;
  }
  const draftText = String(text ?? "").trim();
  if (!draftText) throw new Error("模型返回缺少跟进正文");
  return draftText;
}

export async function generateYesterdayUnreadFollowup({
  job = {},
  resume = {},
  messages = null,
  settings = {},
  fetchImpl = fetch,
  timeoutMs = 15000,
} = {}) {
  const baseUrl = String(settings?.llm_base_url ?? "").trim();
  const apiKey = String(settings?.llm_api_key ?? "").trim();
  const model = String(settings?.llm_model ?? "").trim();

  if (!baseUrl || !apiKey || !model) {
    return {
      scenario: "yesterday_unread",
      used_llm: false,
      requires_llm: true,
      intent_label: "未配置 AI 模型",
      strategy_tip: "未配置 AI 模型，可直接手写跟进内容。",
      llm_model: "",
      llm_error: "未配置 AI 模型",
      templates: [],
      autoReplyAllowed: false,
    };
  }

  const failure = (errorMessage) => ({
    scenario: "yesterday_unread",
    used_llm: false,
    requires_llm: false,
    intent_label: "AI 跟进生成失败",
    strategy_tip: "AI 暂不可用，可直接手写跟进内容。",
    llm_model: model,
    response_model: "",
    llm_error: String(errorMessage || "AI 调用失败"),
    templates: [],
    text: "",
    autoReplyAllowed: false,
  });

  const msgList = Array.isArray(messages) ? messages : getJobMessages(job);
  const firstGreetingText = getFirstGreetingTextFromMessages(msgList);
  const endpoint = buildChatCompletionsUrl(baseUrl);
  const prompt = buildYesterdayUnreadPrompt({ job, resume, messages: msgList });
  const timeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : 15000;
  const doFetch = typeof fetchImpl === "function" ? fetchImpl : fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    const res = await doFetch(endpoint, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.4,
        messages: [
          { role: "system", content: "你只输出合法 JSON 对象，不要包含 Markdown 代码块。" },
          { role: "user", content: prompt },
        ],
      }),
    });
    if (!res || typeof res !== "object") throw new Error("AI 网关无响应");
    if (!res.ok) {
      let bodyText = "";
      try {
        bodyText = await res.text();
      } catch {}
      throw new Error(`AI 网关返回 HTTP ${res.status}${bodyText ? `: ${String(bodyText).slice(0, 120)}` : ""}`);
    }
    let data;
    try {
      data = await res.json();
    } catch {
      throw new Error("AI 响应 JSON 解析失败");
    }
    const draftText = extractLlmDraftText(data);
    const guard = validateYesterdayUnreadDraft({
      job,
      resume,
      firstGreeting: firstGreetingText,
      draft: draftText,
    });
    if (!guard.ok) {
      return failure(`草稿未通过安全护栏：${guard.error || "内容不合规"}`);
    }
    const responseModel = String(data?.model ?? model).trim() || model;
    return {
      scenario: "yesterday_unread",
      used_llm: true,
      requires_llm: false,
      intent_label: "昨日未读跟进",
      strategy_tip: "AI 已生成轻量跟进草稿，发送前会再次复核会话状态。",
      llm_model: model,
      response_model: responseModel,
      llm_error: "",
      templates: [{ label: "昨日未读跟进", tag: "AI草稿", text: draftText }],
      text: draftText,
      autoReplyAllowed: false,
    };
  } catch (err) {
    const aborted = controller.signal.aborted || String(err?.name || "") === "AbortError";
    if (aborted) return failure(`AI 调用超时（${timeout}ms）`);
    return failure(String(err?.message || "AI 调用失败"));
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// 确认发送、即时复核、幂等防重与未知锁定主流程（AC-06 / AC-07 / AC-08）
// ---------------------------------------------------------------------------

function messagesFingerprint(messages) {
  const list = Array.isArray(messages) ? messages : [];
  return list
    .filter((m) => m && typeof m === "object" && !isSystemMessage(m))
    .map((m) => [
      senderKey(m),
      String(m.kind ?? ""),
      messageText(m),
      m.msg_ts_ms !== null && m.msg_ts_ms !== undefined ? String(m.msg_ts_ms) : "",
      String(m.msg_date ?? ""),
      String(m.receipt ?? ""),
    ].join("|"));
}

function isRiskError(err) {
  const text = `${err?.code || ""} ${err?.status || ""} ${err?.message || ""}`;
  return RISK_ERROR_RE.test(text);
}

function mergeRecheckResult(job, result) {
  if (result === null || result === undefined) return { job, explicitIneligible: null };
  if (result === false) {
    return { job, explicitIneligible: { code: "FOLLOWUP_NO_LONGER_ELIGIBLE", reason: "发送前复核未通过" } };
  }
  if (typeof result !== "object") return { job, explicitIneligible: null };

  const src = result.job && typeof result.job === "object" ? { ...result, ...result.job } : { ...result };
  const merged = { ...job };
  const passthroughFields = [
    "platform",
    "status",
    "platform_stage",
    "boss_stage",
    "boss_unread_count",
    "preview_only",
    "previewOnly",
    "job_closed",
    "jobClosed",
    "closed",
    "invalid",
    "job_invalid",
    "jobInvalid",
    "is_closed",
    "isClosed",
    "rejected",
    "is_rejected",
    "isRejected",
    "valid",
    "is_valid",
    "isValid",
    "external_meta",
    "external_meta_json",
  ];
  for (const field of passthroughFields) {
    if (src[field] !== undefined) merged[field] = src[field];
  }
  if (Array.isArray(src.chat_messages)) merged.chat_messages = src.chat_messages;
  else if (Array.isArray(src.messages)) merged.chat_messages = src.messages;

  if (src.closed === true || src.job_closed === true || src.jobClosed === true || src.job_invalid === true || src.invalid === true) {
    merged.status = "CLOSED";
  }

  if (src.hasHrReply === true || src.hrReplied === true || src.replied === true || src.has_hr_reply === true) {
    const list = [...getJobMessages(merged)];
    if (!list.some((m) => isHrMessage(m))) {
      list.push({ sender: "HR", kind: "text", text: "[recheck] HR reply detected" });
    }
    merged.chat_messages = list;
  }

  const readFlag = src.read === true
    || src.isRead === true
    || src.firstGreetingRead === true
    || src.first_greeting_read === true;
  const receiptUpdate = src.receipt ?? src.latest_receipt ?? src.receiptAfter ?? (readFlag ? "已读" : undefined);
  if (receiptUpdate !== undefined && receiptUpdate !== null && String(receiptUpdate).trim() !== "") {
    const list = [...getJobMessages(merged)].map((m) => ({ ...m }));
    const firstMe = findFirstMeMessage(list);
    if (firstMe) list[firstMe.index] = { ...firstMe.message, receipt: String(receiptUpdate).trim() };
    merged.chat_messages = list;
  }

  const explicitIneligible = result.eligible === false || src.eligible === false || result.removed === true
    ? {
        code: result.code || src.code || "FOLLOWUP_NO_LONGER_ELIGIBLE",
        reason: result.reason || src.reason || "发送前复核判定会话已移出昨日未读",
        receiptAfter: result.receiptAfter || src.receiptAfter || "",
      }
    : null;

  return { job: merged, explicitIneligible };
}

function isExplicitSentResult(sendRes) {
  if (!sendRes || typeof sendRes !== "object") return false;
  if (sendRes.ok !== true || sendRes.textSent !== true) return false;
  if (sendRes.unknown === true || sendRes.blocked === true || sendRes.risk === true) return false;
  const status = String(sendRes.status ?? "").trim().toUpperCase();
  if (["VERIFICATION_REQUIRED", "STOPPED", "UNKNOWN", "FAILED", "RISK", "CAPTCHA", "BLOCKED", "TIMEOUT", "ERROR"].includes(status)) {
    return false;
  }
  return true;
}

function beijingTimeHm(tsMs) {
  const d = new Date(Number(tsMs) + BEIJING_OFFSET_MS);
  if (Number.isNaN(d.getTime())) return "";
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}

function buildSentMessage(text, tsMs, receiptAfter) {
  return {
    sender: "ME",
    kind: "text",
    text,
    time: beijingTimeHm(tsMs),
    msg_ts_ms: tsMs,
    msg_date: beijingDateKey(tsMs),
    time_precision: "exact",
    receipt: receiptAfter || "已送达",
  };
}

export async function executeYesterdayUnreadSend({
  sqliteDb,
  job,
  profileId,
  replyText,
  confirmed,
  expectedMessages,
  recheckFn,
  sendFn,
  persistSentMessageFn,
  nowMs = Date.now(),
  breakerActive = false,
} = {}) {
  const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const fail = (statusCode, code, extra = {}) => ({ statusCode, ok: false, code, sent: false, ...extra });

  if (!sqliteDb || typeof sqliteDb.prepare !== "function") {
    return fail(500, "LEDGER_UNAVAILABLE", { error: "缺少 SQLite 账本，无法安全发送" });
  }
  ensureUnreadFollowupSchema(sqliteDb);

  if (confirmed !== true) {
    return fail(400, "CONFIRMATION_REQUIRED", { error: "必须二次确认后才能发送昨日未读跟进" });
  }

  const text = String(replyText ?? "").trim();
  if (!text) return fail(400, "INVALID_REPLY", { error: "跟进内容不能为空" });
  if (text.length > MAX_FOLLOWUP_TEXT_LENGTH) {
    return fail(400, "INVALID_REPLY", { error: `跟进内容不能超过 ${MAX_FOLLOWUP_TEXT_LENGTH} 字` });
  }

  if (breakerActive === true) {
    return fail(429, "BREAKER_ACTIVE", { error: "账号或平台处于风控熔断状态，已停止发送" });
  }

  const pid = String(profileId ?? "").trim();
  if (!pid) return fail(400, "INVALID_PROFILE", { error: "缺少 profileId" });

  const platform = normalizeJobPlatform(job);
  const locks = loadUnreadFollowupLocks(sqliteDb, pid, platform);
  const evalInitial = evaluateYesterdayUnread(job, locks, ts);
  if (!evalInitial.eligible) {
    if (["ALREADY_FOLLOWED_UP", "LOCKED_UNKNOWN", "IN_FLIGHT"].includes(evalInitial.code)) {
      return fail(409, evalInitial.code, {
        error: evalInitial.reason,
        reason: evalInitial.reason,
        detailCode: evalInitial.code,
        ledgerStatus: evalInitial.lockStatus || "",
        locked: evalInitial.code === "LOCKED_UNKNOWN",
        existing: evalInitial.existing || null,
        removeFromList: false,
        stage: "initial",
      });
    }
    return fail(409, "FOLLOWUP_NO_LONGER_ELIGIBLE", {
      error: evalInitial.reason,
      reason: evalInitial.reason,
      detailCode: evalInitial.code,
      ledgerStatus: "",
      locked: false,
      removeFromList: true,
      stage: "initial",
    });
  }

  if (Array.isArray(expectedMessages)) {
    const expectedFp = JSON.stringify(messagesFingerprint(expectedMessages));
    const currentFp = JSON.stringify(messagesFingerprint(getJobMessages(job)));
    if (expectedFp !== currentFp) {
      return fail(409, "FOLLOWUP_STALE_CONTEXT", {
        error: "会话内容已变化，旧草稿与确认授权已失效，请重新生成",
        reason: "会话内容已变化",
        ledgerStatus: "",
        locked: false,
        removeFromList: false,
        stage: "precheck",
      });
    }
  }

  const claim = claimUnreadFollowupAttempt(sqliteDb, {
    profileId: pid,
    platform,
    jobId: job?.id ?? null,
    threadKey: evalInitial.threadKey,
    recruiterKey: evalInitial.recruiterKey,
    firstGreetingDate: evalInitial.firstGreetingDateKey,
    draftText: text,
    receiptBefore: evalInitial.receipt,
    nowMs: ts,
  });
  if (!claim.ok) {
    const status = String(claim.status || claim.existing?.status || "").trim().toUpperCase();
    return fail(409, claim.code || "ALREADY_FOLLOWED_UP", {
      error: claim.error || "该会话已跟进、正在发送或处于未知锁定状态",
      reason: claim.error || "",
      ledgerStatus: status,
      locked: claim.code === "LOCKED_UNKNOWN",
      existing: claim.existing || null,
      removeFromList: false,
      stage: "claim",
    });
  }
  const ledgerId = claim.ledgerId;

  // 发送前即时复核
  let recheckJob = job;
  let explicitIneligible = null;
  if (typeof recheckFn === "function") {
    try {
      const recheckResult = await recheckFn(job);
      const merged = mergeRecheckResult(job, recheckResult);
      recheckJob = merged.job;
      explicitIneligible = merged.explicitIneligible;
    } catch (err) {
      if (isRiskError(err)) {
        const reason = `发送前复核触发风控/验证：${String(err?.message || err)}`;
        completeUnreadFollowup(sqliteDb, ledgerId, {
          status: "UNKNOWN",
          receiptAfter: "RECHECK_RISK",
          reason,
          nowMs: Date.now(),
        });
        return fail(429, "VERIFICATION_REQUIRED", {
          error: "发送前复核触发风控/验证，已永久锁定该会话",
          reason,
          detailCode: "RECHECK_RISK",
          ledgerStatus: "UNKNOWN",
          locked: true,
          ledgerId,
          removeFromList: true,
          stage: "recheck",
        });
      }
      const reason = `发送前复核失败，未发送：${String(err?.message || err)}`;
      completeUnreadFollowup(sqliteDb, ledgerId, {
        status: "CANCELLED",
        receiptAfter: "RECHECK_FAILED",
        reason,
        nowMs: Date.now(),
      });
      return fail(409, "FOLLOWUP_RECHECK_FAILED", {
        error: "发送前复核失败，未发送",
        reason,
        ledgerStatus: "CANCELLED",
        locked: false,
        ledgerId,
        removeFromList: false,
        stage: "recheck",
      });
    }
  }

  const evalRecheck = evaluateYesterdayUnread(recheckJob, locks, ts);
  if (explicitIneligible || !evalRecheck.eligible) {
    const detailCode = explicitIneligible?.code || evalRecheck.code;
    const reason = explicitIneligible?.reason || evalRecheck.reason || "会话状态已变化";
    const receiptAfter = explicitIneligible?.receiptAfter || evalRecheck.receipt || "NO_LONGER_ELIGIBLE";
    completeUnreadFollowup(sqliteDb, ledgerId, {
      status: "CANCELLED",
      receiptAfter,
      reason: `${detailCode}: ${reason}`,
      nowMs: Date.now(),
    });
    return fail(409, "FOLLOWUP_NO_LONGER_ELIGIBLE", {
      error: `发送前复核发现会话已不再符合昨日未读条件：${reason}`,
      reason,
      detailCode,
      ledgerStatus: "CANCELLED",
      locked: false,
      ledgerId,
      removeFromList: true,
      stage: "recheck",
    });
  }

  // 仅单条纯文字发送，禁止附图片简历
  let sendRes = null;
  let sendErr = null;
  try {
    if (typeof sendFn !== "function") throw new Error("sendFn 未提供");
    sendRes = await sendFn({
      job: recheckJob,
      profileId: pid,
      replyText: text,
      sendImageResume: false,
    });
  } catch (err) {
    sendErr = err;
  }

  if (!sendErr && isExplicitSentResult(sendRes)) {
    const receiptAfter = String(sendRes.receiptAfter ?? sendRes.receipt ?? "已送达").trim() || "已送达";
    const completed = completeUnreadFollowup(sqliteDb, ledgerId, {
      status: "SENT",
      receiptAfter,
      reason: "",
      nowMs: Date.now(),
    });
    const sentMessage = buildSentMessage(text, ts, receiptAfter);
    let persistError = "";
    if (typeof persistSentMessageFn === "function") {
      try {
        await persistSentMessageFn({
          job: recheckJob,
          profileId: pid,
          replyText: text,
          ledgerId,
          ledger: completed.entry,
          sentMessage,
          nowMs: ts,
        });
      } catch (err) {
        persistError = String(err?.message || err);
      }
    }
    return {
      statusCode: 200,
      ok: true,
      code: "SENT",
      ledgerStatus: "SENT",
      ledgerId,
      threadKey: evalInitial.threadKey,
      recruiterKey: evalInitial.recruiterKey,
      textSent: true,
      imageSent: false,
      sent: true,
      sentMessage,
      messages: [...getJobMessages(recheckJob), sentMessage],
      removeFromList: true,
      countsAsNewDelivery: false,
      persistError,
      sendResult: sendRes,
      entry: completed.entry,
    };
  }

  const unknownReason = sendErr
    ? `发送异常：${String(sendErr?.message || sendErr)}`
    : `发送回执未明确成功（status=${sendRes?.status ?? ""}, ok=${sendRes?.ok ?? ""}, textSent=${sendRes?.textSent ?? ""}${sendRes?.message ? `, ${sendRes.message}` : ""}）`;
  const receiptAfter = sendErr
    ? "ERROR"
    : String(sendRes?.receiptAfter ?? sendRes?.receipt ?? sendRes?.status ?? "UNKNOWN").trim() || "UNKNOWN";
  completeUnreadFollowup(sqliteDb, ledgerId, {
    status: "UNKNOWN",
    receiptAfter,
    reason: unknownReason,
    nowMs: Date.now(),
  });
  return fail(409, "FOLLOWUP_RESULT_UNKNOWN_LOCKED", {
    error: "发送结果未知，已永久锁定该会话，不会自动重试，请人工核实",
    reason: unknownReason,
    detailCode: "FOLLOWUP_RESULT_UNKNOWN",
    ledgerStatus: "UNKNOWN",
    locked: true,
    ledgerId,
    threadKey: evalInitial.threadKey,
    recruiterKey: evalInitial.recruiterKey,
    removeFromList: true,
    sendResult: sendRes || null,
    stage: "send",
  });
}
