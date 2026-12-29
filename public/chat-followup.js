/* T-116 · 昨日未读跟进纯函数与 UI 片段生成器
 * 标准浏览器 + Node 双兼容 ES Module；零顶层 DOM 依赖。
 * 时间口径统一为北京时间（UTC+8），绝不使用 updatedAt / lastSyncedAt / fetched_at 判定首招呼日期。
 */

const BEIJING_OFFSET_MS = 8 * 3600_000;
const DAY_MS = 24 * 3600_000;
const TEN_MIN_MS = 10 * 60_000;

const ATTACHMENT_KINDS = new Set(["image", "resume", "platform_card", "file", "attachment"]);
const BOSS_REPLIED_STAGES = new Set(["CHATTING", "INTERVIEW", "EXCHANGED"]);
const INACTIVE_KEYWORDS = ["不合适", "已关闭", "停止招聘", "已下架", "已结束", "失效", "OFFLINE", "JOB_UNAVAILABLE"];
const LEDGER_SENT_SET = new Set(["SENT", "SENT_CONFIRMED", "DELIVERED", "SUCCESS", "FOLLOWED", "FOLLOWED_UP", "SENT_OK", "OK"]);
const LEDGER_UNKNOWN_SET = new Set([
  "UNKNOWN", "PENDING", "UNKNOWN_RESULT", "RECEIPT_UNKNOWN", "TIMEOUT",
  "RISK_BLOCKED", "BLOCKED", "LOCKED", "PENDING_CONFIRM", "IN_PROGRESS", "UNKNOWN_LOCKED",
]);

const STATUS_REASON = {
  ELIGIBLE: "昨天的招呼对方还没读，可以再跟进一次。",
  UNSUPPORTED_PLATFORM: "仅 BOSS 直聘支持昨日未读跟进。",
  FOLLOWED_UP: "已跟进 · 本次会话已锁定，不会重复发送。",
  LOCKED_UNKNOWN: "上次跟进结果未知，已锁定停发，请先核实原会话。",
  JOB_INACTIVE_OR_REJECTED: "岗位已失效、已关闭或已被拒绝，不可跟进。",
  HR_REPLIED: "对方已回复或收件箱有未读消息，请在普通会话中继续沟通。",
  PREVIEW_ONLY_UNKNOWN: "仅有预览或暂无可用消息，无法确认首轮回执。",
  ALREADY_FOLLOWED_UP: "首招呼之后已有追加消息，不再按昨日未读跟进。",
  DELIVERED_ONLY: "首招呼仅送达，未确认对方未读，不可跟进。",
  ALREADY_READ: "对方已读首招呼，无需按昨日未读跟进。",
  RECEIPT_UNKNOWN: "首招呼回执未知或异常，未确认未读，不可跟进。",
  NOT_YESTERDAY: "首招呼不在北京时间昨天。",
};

function pad2(n) {
  return String(n).padStart(2, "0");
}

function validYmd(y, mo, d) {
  if (!Number.isFinite(y) || !Number.isFinite(mo) || !Number.isFinite(d)) return false;
  if (y < 1970 || y > 9999 || mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function validDateKey(v) {
  if (typeof v !== "string") return null;
  const s = v.trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (!validYmd(y, mo, d)) return null;
  return s;
}

function toEpochMs(value) {
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? t : null;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    if (value <= 0) return value === 0 ? 0 : null;
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === "string") {
    const s = value.trim();
    if (!s) return null;
    if (/^\d+(?:\.\d+)?$/.test(s)) {
      const n = Number(s);
      if (!Number.isFinite(n) || n <= 0) return null;
      return n < 1e12 ? n * 1000 : n;
    }
    const t = Date.parse(s);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

export function escHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&": return "&amp;";
      case "<": return "&lt;";
      case ">": return "&gt;";
      case '"': return "&quot;";
      case "'": return "&#39;";
      default: return ch;
    }
  });
}

export function beijingDateKey(tsMs) {
  const ms = toEpochMs(tsMs);
  if (ms == null || !Number.isFinite(ms)) return "";
  const d = new Date(ms + BEIJING_OFFSET_MS);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

export function beijingYesterdayKey(nowMs = Date.now()) {
  const ms = toEpochMs(nowMs);
  if (ms == null || !Number.isFinite(ms)) return "";
  return beijingDateKey(ms - DAY_MS);
}

function parseExplicitDateTime(value) {
  if (value == null) return null;
  if (value instanceof Date) {
    const ms = toEpochMs(value);
    return ms != null ? { ts: ms } : null;
  }
  if (typeof value === "number") {
    const ms = toEpochMs(value);
    return ms != null && ms > 0 ? { ts: ms } : null;
  }
  const s = String(value).trim();
  if (!s) return null;
  if (/^\d{10,}$/.test(s)) {
    const ms = toEpochMs(s);
    return ms != null ? { ts: ms } : null;
  }
  const dateOnly = validDateKey(s);
  if (dateOnly) return { dateKey: dateOnly };
  const m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[T\s]+(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:\s*(Z|[+-]\d{2}:?\d{2}))?$/i);
  if (m) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    const h = Number(m[4]);
    const mi = Number(m[5]);
    const sec = Number(m[6] || 0);
    if (!validYmd(y, mo, d) || h > 23 || mi > 59 || sec > 59) return null;
    if (m[7]) {
      let tz = m[7].toUpperCase();
      if (tz !== "Z" && !tz.includes(":")) tz = `${tz.slice(0, 3)}:${tz.slice(3)}`;
      const iso = `${m[1]}-${pad2(mo)}-${pad2(d)}T${pad2(h)}:${pad2(mi)}:${pad2(sec)}${tz}`;
      const t = Date.parse(iso);
      return Number.isFinite(t) ? { ts: t } : null;
    }
    // 无时区的显式日期时间按北京时间墙钟解析。
    return { ts: Date.UTC(y, mo - 1, d, h - 8, mi, sec) };
  }
  if (/^\d{4}-\d{2}-\d{2}T/i.test(s)) {
    const t = Date.parse(s);
    return Number.isFinite(t) ? { ts: t } : null;
  }
  return null;
}

function isExplicitDateTimeString(s) {
  const text = String(s ?? "").trim();
  if (!text) return false;
  return /^\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[T\s]|$)/.test(text) || /^\d{4}-\d{2}-\d{2}T/i.test(text);
}

function extractClock(value) {
  const text = String(value ?? "").trim();
  if (!text) return "";
  const m = text.match(/(?:^|[\sT])(\d{1,2})[:：](\d{2})(?::\d{2})?(?:\s*$)/);
  if (!m) return "";
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) return "";
  return `${pad2(h)}:${pad2(mi)}`;
}

function msgExactTs(m) {
  if (!m || typeof m !== "object") return null;
  // 1. 结构化精确时间戳字段（绝不读取 fetched_at）。
  const numericCandidates = [
    m.msg_ts_ms, m.msgTsMs, m.msg_time_ms, m.msgTimeMs, m.message_ts_ms,
    m.ts, m.timestamp_ms, m.timestampMs,
  ];
  for (const raw of numericCandidates) {
    if (raw === undefined || raw === null || raw === "") continue;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) continue;
    return n < 1e12 ? n * 1000 : n;
  }
  // 2. 显式发送/创建/消息时间字段（ISO 或完整日期时间）。
  const explicitFields = [
    m.sent_at, m.sentAt, m.created_at, m.createdAt,
    m.message_time, m.msg_time, m.msgTime, m.msg_datetime, m.msgDatetime,
    m.datetime, m.date_time, m.iso_time, m.time_iso,
  ];
  for (const raw of explicitFields) {
    if (raw === undefined || raw === null || raw === "") continue;
    const parsed = parseExplicitDateTime(raw);
    if (parsed?.ts) return parsed.ts;
  }
  // 3. time / time_raw 仅在本身是显式完整日期时间时采用（相对文本、裸 HH:mm 不用）。
  for (const raw of [m.time, m.time_raw, m.timeRaw]) {
    if (!isExplicitDateTimeString(raw)) continue;
    const parsed = parseExplicitDateTime(raw);
    if (parsed?.ts) return parsed.ts;
  }
  return null;
}

function resolveMessageBeijingTime(m) {
  if (!m || typeof m !== "object") {
    return { dateKey: null, timeText: "", ts: null, precision: "unknown" };
  }
  const ts = msgExactTs(m);
  if (ts != null && ts > 0) {
    const d = new Date(ts + BEIJING_OFFSET_MS);
    if (!Number.isNaN(d.getTime())) {
      return {
        dateKey: `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`,
        timeText: `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`,
        ts,
        precision: "exact",
      };
    }
  }
  const precisionHint = String(m.time_precision ?? m.timePrecision ?? "").trim().toLowerCase();
  const dateKey = validDateKey(m.msg_date ?? m.msgDate ?? m.dateKey ?? m.date_key ?? "");
  if (dateKey) {
    const clock = extractClock(m.time ?? m.time_raw ?? m.timeRaw ?? "");
    return {
      dateKey,
      timeText: clock,
      ts: null,
      precision: precisionHint === "exact" ? "date_only" : (precisionHint || "date_only"),
    };
  }
  // 显式 ISO/日期时间字段（不读取 fetched_at）。
  const explicitFields = [
    m.sent_at, m.sentAt, m.created_at, m.createdAt,
    m.message_time, m.msg_time, m.msgTime, m.msg_datetime, m.msgDatetime,
    m.datetime, m.date_time, m.iso_time, m.time_iso,
  ];
  for (const raw of explicitFields) {
    if (raw === undefined || raw === null || raw === "") continue;
    const parsed = parseExplicitDateTime(raw);
    if (parsed?.ts) {
      const dk = beijingDateKey(parsed.ts);
      const d = new Date(parsed.ts + BEIJING_OFFSET_MS);
      return {
        dateKey: dk || null,
        timeText: Number.isNaN(d.getTime()) ? "" : `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`,
        ts: parsed.ts,
        precision: "exact",
      };
    }
    if (parsed?.dateKey) {
      return { dateKey: parsed.dateKey, timeText: "", ts: null, precision: "date_only" };
    }
  }
  for (const raw of [m.time, m.time_raw, m.timeRaw]) {
    if (!isExplicitDateTimeString(raw)) continue;
    const parsed = parseExplicitDateTime(raw);
    if (parsed?.ts) {
      const d = new Date(parsed.ts + BEIJING_OFFSET_MS);
      return {
        dateKey: beijingDateKey(parsed.ts) || null,
        timeText: `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`,
        ts: parsed.ts,
        precision: "exact",
      };
    }
    if (parsed?.dateKey) {
      return { dateKey: parsed.dateKey, timeText: "", ts: null, precision: "date_only" };
    }
  }
  return { dateKey: null, timeText: "", ts: null, precision: "unknown" };
}

function fallbackEntryGreetingDate(entry) {
  if (!entry || typeof entry !== "object") return null;
  const dateCandidates = [
    entry.firstGreetingDate, entry.first_greeting_date,
    entry.greetingDate, entry.greeting_date,
    entry.yesterdayUnread?.firstGreetingDate, entry.yesterdayUnread?.first_greeting_date,
  ];
  for (const raw of dateCandidates) {
    const dk = validDateKey(raw);
    if (dk) return dk;
  }
  const dtCandidates = [
    entry.firstGreetingAt, entry.first_greeting_at,
    entry.yesterdayUnread?.firstGreetingAt, entry.yesterdayUnread?.first_greeting_at,
  ];
  for (const raw of dtCandidates) {
    const parsed = parseExplicitDateTime(raw);
    if (parsed?.ts) return beijingDateKey(parsed.ts) || null;
    if (parsed?.dateKey) return parsed.dateKey;
  }
  return null;
}

function senderOf(m) {
  return String(m?.sender ?? "").trim().toUpperCase();
}

function isTextMessage(m) {
  if (!m || senderOf(m) !== "ME") return false;
  const kind = String(m.kind ?? "").trim().toLowerCase();
  if (ATTACHMENT_KINDS.has(kind)) return false;
  return Boolean(String(m.text ?? "").trim());
}

function findFirstGreeting(entry, messages) {
  const list = Array.isArray(messages)
    ? messages
    : (Array.isArray(entry?.messages) ? entry.messages : []);
  const meMsgs = list.filter((m) => m && typeof m === "object" && senderOf(m) === "ME");
  if (!meMsgs.length) return null;
  const nonPreview = meMsgs.filter((m) => m.preview !== true);
  const pool = nonPreview.length ? nonPreview : meMsgs;
  const withText = pool.find((m) => isTextMessage(m));
  return withText || pool[0];
}

export function resolveFirstGreetingBeijingDate(entry, messages) {
  const e = entry && typeof entry === "object" ? entry : {};
  const msg = findFirstGreeting(e, messages);
  if (msg) {
    const info = resolveMessageBeijingTime(msg);
    if (info.dateKey) return info.dateKey;
  }
  return fallbackEntryGreetingDate(e);
}

function resolveConversationKeys(entry) {
  const e = entry && typeof entry === "object" ? entry : {};
  const job = e.job && typeof e.job === "object" ? e.job : {};
  const platform = String(e.platform ?? job.platform ?? "boss").trim().toLowerCase() || "boss";
  const rawJobId = e.jobId ?? e.idKey ?? job.id ?? e.id ?? "";
  const jobId = rawJobId == null ? "" : String(rawJobId);
  const rawRecruiter = e.recruiterKey ?? e.recruiter_key ?? e.hrId ?? e.hr_id
    ?? e.recruiterId ?? e.recruiter_id ?? job.recruiter_id ?? job.recruiterId ?? "";
  const recruiterName = e.hrName ?? e.recruiterName ?? e.recruiter_name
    ?? job.recruiter_name ?? job.recruiterName ?? "";
  let recruiterKey = String(rawRecruiter ?? "").trim();
  if (!recruiterKey && recruiterName) {
    recruiterKey = `${platform}:${String(recruiterName).trim()}`;
  } else if (recruiterKey && !recruiterKey.includes(":")) {
    recruiterKey = `${platform}:${recruiterKey}`;
  }
  let threadKey = String(
    e.threadKey ?? e.thread_key ?? e.conversationKey ?? e.conversation_key
    ?? e.conversationId ?? e.conversation_id ?? e.chatId ?? e.chat_id
    ?? e.sessionId ?? e.session_id ?? ""
  ).trim();
  if (!threadKey && jobId) threadKey = `${platform}:${jobId}`;
  if (!threadKey && recruiterKey) threadKey = recruiterKey;
  return { platform, jobId, threadKey, recruiterKey };
}

function ledgerStatusFromValue(value) {
  if (value == null) return "";
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (typeof value === "object") {
    const st = value.status ?? value.state ?? value.result ?? value.outcome
      ?? value.outcome_code ?? value.code ?? value.ledgerStatus ?? value.ledger_status ?? "";
    if (st) return String(st);
    if (value.locked === true || value.unknown === true) return "UNKNOWN";
    if (value.followedUp === true || value.followed_up === true || value.sent === true) return "SENT";
  }
  return "";
}

function classifyLedgerStatus(status) {
  const s = String(status ?? "").trim().toUpperCase().replace(/[\s-]+/g, "_");
  if (!s) return "";
  if (LEDGER_SENT_SET.has(s) || s.includes("FOLLOWED_UP")
    || (s.includes("SENT") && !s.includes("NOT_SENT") && !s.includes("UNSENT"))) {
    return "SENT";
  }
  if (LEDGER_UNKNOWN_SET.has(s) || s.includes("UNKNOWN") || s.includes("PENDING")) {
    return "UNKNOWN";
  }
  return "";
}

function lookupLedgerValues(ledgerLocks, keys) {
  const found = [];
  if (!ledgerLocks) return found;
  const pushValue = (v) => {
    if (v === undefined || v === null) return;
    found.push(v);
  };
  if (ledgerLocks instanceof Map) {
    for (const k of keys) {
      if (ledgerLocks.has(k)) pushValue(ledgerLocks.get(k));
    }
    return found;
  }
  if (Array.isArray(ledgerLocks)) {
    for (const item of ledgerLocks) {
      if (!item || typeof item !== "object") continue;
      const itemKeys = [
        item.threadKey, item.thread_key, item.conversationId, item.conversation_id,
        item.jobId, item.job_id, item.recruiterKey, item.recruiter_key,
        item.recruiterId, item.recruiter_id, item.hrId, item.hr_id,
      ].filter((v) => v !== undefined && v !== null && String(v).trim() !== "").map(String);
      if (itemKeys.some((ik) => keys.includes(ik))) pushValue(item);
    }
    return found;
  }
  if (typeof ledgerLocks === "object") {
    const containers = [
      ledgerLocks,
      ledgerLocks.byThread, ledgerLocks.threads,
      ledgerLocks.byRecruiter, ledgerLocks.recruiters,
      ledgerLocks.locks,
    ];
    for (const container of containers) {
      if (!container || typeof container !== "object" || Array.isArray(container)) continue;
      for (const k of keys) {
        if (Object.prototype.hasOwnProperty.call(container, k)) {
          pushValue(container[k]);
        }
      }
    }
  }
  return found;
}

function resolveLedgerState(entry, ledgerLocks, keys) {
  const e = entry && typeof entry === "object" ? entry : {};
  const yu = e.yesterdayUnread && typeof e.yesterdayUnread === "object" ? e.yesterdayUnread : {};
  const job = e.job && typeof e.job === "object" ? e.job : {};
  const lookupKeys = Array.from(new Set([
    keys.threadKey, keys.recruiterKey, keys.jobId,
    e.jobId != null ? String(e.jobId) : "", e.idKey != null ? String(e.idKey) : "",
    e.threadKey, e.recruiterKey, e.conversationId, e.chatId, e.sessionId,
    e.hrId, e.hr_id, e.recruiterId, e.recruiter_id,
    job.recruiter_id, job.recruiterId,
  ].filter((v) => v !== undefined && v !== null && String(v).trim() !== "").map(String)));

  const rawStatuses = [];
  const locksSource = ledgerLocks ?? e.ledgerLocks ?? e.ledger_locks;
  for (const v of lookupLedgerValues(locksSource, lookupKeys)) {
    const st = ledgerStatusFromValue(v);
    if (st) rawStatuses.push(st);
  }
  const entryValues = [
    e.ledgerStatus, e.ledger_status, e.followupStatus, e.followup_status, e.follow_up_status,
    e.ledger?.status, e.ledger?.state, e.followup?.status, e.followUp?.status,
    e.yesterdayFollowup?.status, e.yesterday_followup?.status,
    e.followedUp === true || e.followed_up === true || e.isFollowedUp === true ? "SENT" : "",
    e.locked === true || e.followupLocked === true || e.unknownLock === true ? "UNKNOWN" : "",
    yu.followedUp === true || yu.followed_up === true ? "SENT" : "",
    yu.locked === true ? "UNKNOWN" : "",
    yu.status === "FOLLOWED_UP" ? "SENT" : "",
    yu.status === "LOCKED_UNKNOWN" ? "UNKNOWN" : "",
  ];
  for (const raw of entryValues) {
    const st = ledgerStatusFromValue(raw);
    if (st) rawStatuses.push(st);
  }
  let state = "";
  for (const raw of rawStatuses) {
    const cls = classifyLedgerStatus(raw);
    if (cls === "SENT") return "SENT";
    if (cls === "UNKNOWN") state = "UNKNOWN";
  }
  return state;
}

function classifyReceipt(m) {
  if (!m || typeof m !== "object") return "UNKNOWN";
  const raw = String(
    m.receipt ?? m.read_receipt ?? m.readReceipt ?? m.read_status_text
    ?? m.readMark ?? m.read_mark ?? ""
  ).trim();
  const rs = String(m.read_status ?? m.readStatus ?? "").trim().toUpperCase();
  if (raw === "已读" || rs === "READ" || rs === "READ_BY_HR" || rs === "ALREADY_READ") return "READ";
  if (raw === "送达" || raw === "已送达" || rs === "DELIVERED" || rs === "DELIVERED_ONLY") return "DELIVERED";
  if (raw === "未读" || rs === "UNREAD") return "UNREAD";
  return "UNKNOWN";
}

function receiptDisplay(m) {
  if (!m || typeof m !== "object") return "";
  const raw = String(
    m.receipt ?? m.read_receipt ?? m.readReceipt ?? m.read_status_text
    ?? m.readMark ?? m.read_mark ?? ""
  ).trim();
  if (raw) return raw;
  const rs = String(m.read_status ?? m.readStatus ?? "").trim().toUpperCase();
  if (rs === "UNREAD") return "未读";
  if (rs === "READ" || rs === "READ_BY_HR" || rs === "ALREADY_READ") return "已读";
  if (rs === "DELIVERED" || rs === "DELIVERED_ONLY") return "送达";
  return "";
}

function stageTexts(entry) {
  const e = entry && typeof entry === "object" ? entry : {};
  const job = e.job && typeof e.job === "object" ? e.job : {};
  return {
    statuses: [e.status, job.status, e.bossStage, e.boss_stage, job.boss_stage, job.bossStage]
      .filter((v) => v !== undefined && v !== null && String(v).trim() !== "")
      .map((v) => String(v).trim().toUpperCase()),
    bossStages: [e.bossStage, e.boss_stage, job.boss_stage, job.bossStage, e.boss_stage_key, job.boss_stage_key]
      .filter((v) => v !== undefined && v !== null && String(v).trim() !== "")
      .map((v) => String(v).trim().toUpperCase()),
    inactiveTexts: [
      e.platformStage, e.platform_stage, job.platform_stage,
      e.platform_stage_key, job.platform_stage_key,
      e.recruiterActive, e.recruiter_active, job.recruiter_active,
      e.status, job.status, e.bossStage, e.boss_stage, job.boss_stage, job.bossStage,
    ]
      .filter((v) => v !== undefined && v !== null && String(v).trim() !== "")
      .map((v) => String(v).trim().toUpperCase()),
    recruiterInactive: e.recruiterActive === false || e.recruiter_active === false || job.recruiter_active === false,
  };
}

function isJobInactiveOrRejected(entry) {
  const e = entry && typeof entry === "object" ? entry : {};
  const job = e.job && typeof e.job === "object" ? e.job : {};
  const st = stageTexts(e);
  if (String(e.status ?? "").trim().toUpperCase() === "REJECTED") return true;
  if (String(job.status ?? "").trim().toUpperCase() === "REJECTED") return true;
  if (String(e.bossStage ?? e.boss_stage ?? job.boss_stage ?? job.bossStage ?? "").trim().toUpperCase() === "NOT_INTERESTED") return true;
  if (st.recruiterInactive) return true;
  return st.inactiveTexts.some((text) => INACTIVE_KEYWORDS.some((kw) => text.includes(kw.toUpperCase())));
}

function hasHrRepliedOrUnread(entry, messages) {
  const e = entry && typeof entry === "object" ? entry : {};
  const job = e.job && typeof e.job === "object" ? e.job : {};
  const unreadRaw = e.unreadCount ?? e.unread_count ?? e.inboxUnreadCount ?? e.inbox_unread_count
    ?? job.unread_count ?? job.unreadCount ?? 0;
  const unread = Number(unreadRaw);
  if (Number.isFinite(unread) && unread > 0) return true;
  const list = Array.isArray(messages) ? messages : [];
  if (list.some((m) => m && typeof m === "object"
    && (senderOf(m) === "HR" || String(m.kind ?? "").trim() === "resume_request"))) {
    return true;
  }
  const st = stageTexts(e);
  if (st.bossStages.some((s) => BOSS_REPLIED_STAGES.has(s))) return true;
  return false;
}

function normalizeBackendYu(yu, base) {
  const y = yu && typeof yu === "object" ? yu : {};
  const rawStatus = String(y.status ?? "").trim().toUpperCase();
  const eligible = y.eligible === true;
  const status = rawStatus || (eligible ? "ELIGIBLE" : "INELIGIBLE");
  const locked = y.locked === true || status === "LOCKED_UNKNOWN" || status === "FOLLOWED_UP";
  const followedUp = y.followedUp === true || y.followed_up === true || status === "FOLLOWED_UP";
  return {
    ...base,
    eligible,
    status,
    reason: String(y.reason ?? "").trim() || STATUS_REASON[status] || "",
    platformSupported: y.platformSupported !== undefined ? Boolean(y.platformSupported) : base.platformSupported,
    firstGreetingDate: y.firstGreetingDate || y.first_greeting_date || base.firstGreetingDate || null,
    firstGreetingTime: y.firstGreetingTime || y.first_greeting_time || base.firstGreetingTime || "",
    firstGreetingText: y.firstGreetingText || y.first_greeting_text || base.firstGreetingText || "",
    receipt: y.receipt ?? base.receipt ?? "",
    threadKey: y.threadKey || y.thread_key || base.threadKey,
    recruiterKey: y.recruiterKey || y.recruiter_key || base.recruiterKey,
    locked,
    followedUp,
  };
}

export function evaluateYesterdayUnread(entry, { nowMs = Date.now(), ledgerLocks } = {}) {
  const e = entry && typeof entry === "object" ? entry : {};
  const job = e.job && typeof e.job === "object" ? e.job : {};
  const platform = String(e.platform ?? job.platform ?? "boss").trim().toLowerCase() || "boss";
  const keys = resolveConversationKeys(e);
  const messages = Array.isArray(e.messages) ? e.messages : null;

  const greeting = findFirstGreeting(e, messages || []);
  const greetingInfo = greeting
    ? resolveMessageBeijingTime(greeting)
    : { dateKey: null, timeText: "", ts: null, precision: "unknown" };
  const firstGreetingDate = greetingInfo.dateKey || fallbackEntryGreetingDate(e) || null;
  const firstGreetingTime = greetingInfo.timeText || "";
  const firstGreetingText = greeting ? String(greeting.text ?? "").trim() : "";
  const greetingReceipt = greeting ? receiptDisplay(greeting) : "";

  const base = {
    eligible: false,
    status: "",
    reason: "",
    platformSupported: platform === "boss",
    firstGreetingDate,
    firstGreetingTime,
    firstGreetingText,
    receipt: greetingReceipt,
    threadKey: keys.threadKey,
    recruiterKey: keys.recruiterKey,
    locked: false,
    followedUp: false,
  };
  const result = (status, extra = {}) => ({
    ...base,
    status,
    reason: extra.reason || STATUS_REASON[status] || "",
    ...extra,
  });

  // 1. 平台支持
  if (platform !== "boss") return result("UNSUPPORTED_PLATFORM", { platformSupported: false });

  // 2. 账本防重与未知锁定（优先级高于本地消息判定）
  const ledgerState = resolveLedgerState(e, ledgerLocks, keys);
  if (ledgerState === "SENT") return result("FOLLOWED_UP", { followedUp: true, locked: true });
  if (ledgerState === "UNKNOWN") return result("LOCKED_UNKNOWN", { locked: true, followedUp: false });

  // 3. 岗位失效 / 拒绝
  if (isJobInactiveOrRejected(e)) return result("JOB_INACTIVE_OR_REJECTED");

  // 无本地消息列表但后端下发了结构化结果：在平台/账本/岗位检查后可直接信任。
  if (!messages && e.yesterdayUnread && typeof e.yesterdayUnread === "object") {
    return normalizeBackendYu(e.yesterdayUnread, base);
  }

  // 4. HR 来信 / 收件箱未读 / 已进入沟通阶段
  if (hasHrRepliedOrUnread(e, messages || [])) return result("HR_REPLIED");

  // 5. 空消息 / 全预览
  const validMessages = (messages || []).filter((m) => m && typeof m === "object");
  if (!validMessages.length || validMessages.every((m) => m.preview === true)) {
    return result("PREVIEW_ONLY_UNKNOWN");
  }

  const meMsgs = validMessages.filter((m) => senderOf(m) === "ME" && m.preview !== true);
  if (!meMsgs.length) return result("PREVIEW_ONLY_UNKNOWN");

  // 6. 已追加跟进：第 2 条我方文字消息，或晚于首条 >10 分钟的我方追加消息
  const meTextMsgs = meMsgs.filter((m) => isTextMessage(m));
  if (meTextMsgs.length >= 2) return result("ALREADY_FOLLOWED_UP", { followedUp: true });
  const anchorMsg = greeting && senderOf(greeting) === "ME" && greeting.preview !== true ? greeting : meMsgs[0];
  const anchorInfo = resolveMessageBeijingTime(anchorMsg);
  const anchorTs = anchorInfo.ts || greetingInfo.ts || null;
  if (anchorTs) {
    for (const m of meMsgs) {
      if (m === anchorMsg) continue;
      const info = resolveMessageBeijingTime(m);
      if (info.ts && info.ts - anchorTs > TEN_MIN_MS) {
        return result("ALREADY_FOLLOWED_UP", { followedUp: true });
      }
    }
  }

  // 7. 回执严格红线：首轮我方消息必须全部明确「未读」
  let hasRead = false;
  let hasDelivered = false;
  let hasUnknown = false;
  for (const m of meMsgs) {
    const cls = classifyReceipt(m);
    if (cls === "READ") hasRead = true;
    else if (cls === "DELIVERED") hasDelivered = true;
    else if (cls === "UNREAD") continue;
    else hasUnknown = true;
  }
  if (hasRead) return result("ALREADY_READ");
  if (hasDelivered) return result("DELIVERED_ONLY");
  if (hasUnknown) return result("RECEIPT_UNKNOWN");

  // 8. 北京时间昨天自然日
  const yesterdayKey = beijingYesterdayKey(nowMs);
  if (!firstGreetingDate || firstGreetingDate !== yesterdayKey) {
    return result("NOT_YESTERDAY", { yesterdayKey });
  }

  return result("ELIGIBLE", {
    eligible: true,
    locked: false,
    followedUp: false,
    receipt: greetingReceipt || "未读",
  });
}

export function decideYesterdayDraftApply({ currentReplyText = "", composerFromAi = false, aiText = "" } = {}) {
  const current = currentReplyText ?? "";
  const currentTrimmed = String(current).trim();
  const ai = aiText == null ? "" : String(aiText);
  if (!ai.trim()) {
    return {
      action: "noop",
      nextReplyText: current,
      preservedManual: Boolean(currentTrimmed),
    };
  }
  if (currentTrimmed && !composerFromAi) {
    return {
      action: "keep_manual",
      nextReplyText: current,
      preservedManual: true,
      notice: "已保留你手写的内容，AI 建议展示在上方供参考或手动替换。",
    };
  }
  return {
    action: "fill_input",
    nextReplyText: ai.trim(),
    preservedManual: false,
  };
}

export function shouldAcceptYesterdayAiResult({
  originJobId,
  activeJobId,
  originToken,
  currentToken,
  originMsgKey,
  currentMsgKey,
  stillEligible,
} = {}) {
  if (String(originJobId ?? "") !== String(activeJobId ?? "")) {
    return { accept: false, reason: "job_changed" };
  }
  if (originToken !== currentToken) {
    return { accept: false, reason: "token_expired" };
  }
  if (String(originMsgKey ?? "") !== String(currentMsgKey ?? "")) {
    return { accept: false, reason: "messages_changed" };
  }
  if (stillEligible !== true) {
    return { accept: false, reason: "not_eligible" };
  }
  return { accept: true, reason: "" };
}

export function pickNextJobId(visibleIds, currentJobId, { removedCurrent = false } = {}) {
  const list = Array.isArray(visibleIds) ? visibleIds : [];
  if (!list.length) return null;
  const curKey = String(currentJobId ?? "");
  const findIndex = (arr) => arr.findIndex((id) => String(id ?? "") === curKey);
  const idx = findIndex(list);

  if (!removedCurrent) {
    if (list.length <= 1) return currentJobId ?? list[0] ?? null;
    if (idx < 0) return list[0];
    return list[(idx + 1) % list.length];
  }

  // 发送/移出后：兼容传入「仍含当前项」与「已移除当前项」两种列表。
  if (idx < 0) {
    // 列表已移除当前项：按原位置首位（下一位）兜底。
    return list[0] ?? null;
  }
  const remaining = list.filter((_, i) => i !== idx);
  if (!remaining.length) return null;
  if (idx >= remaining.length) return remaining[remaining.length - 1];
  return remaining[idx];
}

export function buildYesterdayUnreadTagHtml(evalRes) {
  if (!evalRes || !evalRes.eligible) return "";
  return `<span class="cr-yu-tag">对方未读</span>`;
}

export function buildYesterdayContextBannerHtml(evalRes) {
  if (!evalRes || typeof evalRes !== "object") return "";
  if (evalRes.eligible) {
    return `<div class="cr-yu-banner is-eligible" role="status">昨天的招呼对方还没读，可以再跟进一次。</div>`;
  }
  if (evalRes.followedUp || evalRes.status === "FOLLOWED_UP") {
    return `<div class="cr-yu-banner is-followed" role="status">已跟进 · 本次会话已锁定，不会重复发送。</div>`;
  }
  if (evalRes.locked || evalRes.status === "LOCKED_UNKNOWN") {
    return `<div class="cr-yu-banner is-locked" role="status">上次跟进结果未知，已锁定停发，请先核实原会话。</div>`;
  }
  return "";
}

export function buildYesterdayComposerTopHtml({
  eligible = false,
  locked = false,
  followedUp = false,
  busy = false,
  errorMsg = "",
  preservedManual = false,
  hasAiDraft = false,
} = {}) {
  const parts = [];
  if (eligible && !locked && !followedUp) {
    parts.push(`<div class="cr-yu-toolbar">
  <button type="button" class="btn btn-secondary btn-xs cr-yu-generate-btn" data-cr-yu-generate ${busy ? "disabled" : ""}>${busy ? "生成中…" : "跟进一下"}</button>
  <span class="cr-yu-toolbar-hint">填入建议话术，可编辑</span>${hasAiDraft ? `<span class="cr-yu-ai-flag">AI 建议已生成</span>` : ""}
</div>`);
    if (busy) {
      parts.push(`<div class="cr-yu-status-note is-busy" role="status">AI 正在结合当前岗位与首招呼生成跟进建议…</div>`);
    }
  }
  if (followedUp) {
    parts.push(`<div class="cr-yu-status-note is-locked" role="status">已跟进 · 本次会话已锁定，不会重复发送。</div>`);
  } else if (locked) {
    parts.push(`<div class="cr-yu-status-note is-locked" role="status">上次跟进结果未知，已锁定停发，请先核实原会话。</div>`);
  } else if (!eligible) {
    parts.push(`<div class="cr-yu-status-note is-muted">此会话不符合昨日未读条件。</div>`);
  }
  if (preservedManual) {
    parts.push(`<div class="cr-yu-status-note is-manual" role="status">已保留你手写的内容，AI 建议展示在上方供参考或手动替换。</div>`);
  }
  if (errorMsg) {
    parts.push(`<div class="cr-yu-status-note is-error" role="alert">${escHtml(errorMsg)}</div>`);
  }
  return parts.join("\n");
}

export function buildYesterdayComposerActionsHtml({ sending = false, disabled = false, hasNext = true } = {}) {
  return `<div class="cr-yu-composer-actions">
  <button type="button" class="btn btn-secondary btn-sm cr-yu-next-btn" data-cr-yu-next ${sending || !hasNext ? "disabled" : ""}>下一位</button>
  <button type="button" class="btn btn-boss btn-sm cr-send-btn cr-yu-send-btn" data-cr-yu-send ${sending || disabled ? "disabled" : ""}>${sending ? "发送中…" : "发送跟进"}</button>
</div>`;
}

export function buildFollowupConfirmModel(entry = {}, draftText = "", evalRes = {}) {
  const e = entry && typeof entry === "object" ? entry : {};
  const job = e.job && typeof e.job === "object" ? e.job : {};
  const er = evalRes && typeof evalRes === "object" ? evalRes : {};
  const platform = String(e.platform ?? job.platform ?? "boss").trim().toLowerCase() || "boss";
  const platformLabel = platform === "boss" ? "BOSS 直聘" : (er.platformLabel || platform);
  const company = String(e.company ?? e.companyName ?? job.company_name ?? "未命名公司");
  const title = String(e.title ?? e.jobTitle ?? job.job_title ?? "");
  const recipientName = String(e.hrName ?? e.recruiterName ?? job.recruiter_name ?? er.recipientName ?? er.recruiterName ?? "");
  const recipientTitle = String(e.hrTitle ?? e.recruiterTitle ?? job.recruiter_title ?? er.recipientTitle ?? er.recruiterTitle ?? "");
  const recipient = [recipientName, recipientTitle].filter(Boolean).join(" · ") || "原会话招聘者";

  const messages = Array.isArray(e.messages) ? e.messages : [];
  const greeting = findFirstGreeting(e, messages);
  const greetingInfo = greeting
    ? resolveMessageBeijingTime(greeting)
    : { dateKey: null, timeText: "", ts: null, precision: "unknown" };
  const firstGreetingDate = er.firstGreetingDate || greetingInfo.dateKey || fallbackEntryGreetingDate(e) || "";
  const firstGreetingTime = er.firstGreetingTime || greetingInfo.timeText || "";
  const firstGreetingText = er.firstGreetingText
    || (greeting ? String(greeting.text ?? "").trim() : "")
    || String(e.firstGreetingText ?? e.first_greeting_text ?? "");
  const keys = resolveConversationKeys(e);
  const finalText = String(draftText ?? "").trim();

  return {
    platform,
    platformLabel,
    company,
    companyName: company,
    title,
    jobTitle: title,
    recipient,
    recipientName,
    recipientTitle,
    hrName: recipientName,
    hrTitle: recipientTitle,
    jobId: e.jobId ?? job.id ?? keys.jobId ?? "",
    threadKey: er.threadKey || e.threadKey || keys.threadKey || "",
    recruiterKey: er.recruiterKey || e.recruiterKey || keys.recruiterKey || "",
    conversationId: e.conversationId ?? e.conversation_id ?? e.chatId ?? e.sessionId ?? "",
    firstGreetingText,
    firstGreetingTime,
    firstGreetingDate,
    greetingText: firstGreetingText,
    greetingTime: [firstGreetingDate, firstGreetingTime].filter(Boolean).join(" "),
    draftText: finalText,
    finalText,
    body: finalText,
    submitting: false,
  };
}

export function buildFollowupConfirmHtml(model = {}, options = {}) {
  const m = model && typeof model === "object" ? model : {};
  const submitting = Boolean(options?.submitting ?? m.submitting ?? m.busy ?? false);
  const recipient = String(
    m.recipient || [m.recipientName, m.recipientTitle].filter(Boolean).join(" · ") || "原会话招聘者"
  );
  const originTime = [m.firstGreetingDate, m.firstGreetingTime].filter(Boolean).join(" ") || "时间未知";
  const firstGreetingText = String(m.firstGreetingText ?? m.greetingText ?? "");
  const finalText = String(m.finalText ?? m.draftText ?? m.body ?? "");
  const threadKey = String(m.threadKey || m.conversationId || "");
  const jobId = String(m.jobId ?? "");

  return `<dialog id="cr-followup-confirm" class="cr-yu-confirm-dialog" aria-labelledby="cr-yu-confirm-title" data-cr-yu-job-id="${escHtml(jobId)}" data-cr-yu-thread-key="${escHtml(threadKey)}">
  <div class="cr-yu-confirm-card" role="document">
    <header class="cr-yu-confirm-head">
      <h2 id="cr-yu-confirm-title" class="cr-yu-confirm-title">确认发送跟进</h2>
      <p class="cr-yu-confirm-sub">请核对准确收件人与最终正文；确认后仅向原会话发送一条。</p>
    </header>
    <div class="cr-yu-confirm-grid">
      <div class="cr-yu-confirm-field"><span class="cr-yu-confirm-label">平台</span><span class="cr-yu-confirm-value">${escHtml(m.platformLabel || m.platform || "BOSS 直聘")}</span></div>
      <div class="cr-yu-confirm-field"><span class="cr-yu-confirm-label">公司</span><span class="cr-yu-confirm-value">${escHtml(m.company || m.companyName || "未命名公司")}</span></div>
      <div class="cr-yu-confirm-field"><span class="cr-yu-confirm-label">岗位</span><span class="cr-yu-confirm-value">${escHtml(m.title || m.jobTitle || "未填写岗位")}</span></div>
      <div class="cr-yu-confirm-field is-recipient"><span class="cr-yu-confirm-label">收件人</span><span class="cr-yu-confirm-value">${escHtml(recipient)}</span></div>
    </div>
    <section class="cr-yu-confirm-origin">
      <h3 class="cr-yu-confirm-section-title">原会话首招呼</h3>
      <div class="cr-yu-confirm-origin-meta">${escHtml(originTime)}${threadKey ? ` · 会话标识 ${escHtml(threadKey)}` : ""}</div>
      <blockquote class="cr-yu-confirm-quote">${escHtml(firstGreetingText || "（无首招呼原文）")}</blockquote>
    </section>
    <section class="cr-yu-confirm-final">
      <h3 class="cr-yu-confirm-section-title">最终发送正文</h3>
      <div class="cr-yu-confirm-body">${escHtml(finalText || "（正文为空）")}</div>
    </section>
    <footer class="cr-yu-confirm-actions">
      <button type="button" class="btn btn-secondary cr-yu-confirm-cancel" data-cr-yu-cancel ${submitting ? "disabled" : ""}>取消</button>
      <button type="button" class="btn btn-primary cr-yu-confirm-submit" data-cr-yu-confirm ${submitting ? "disabled" : ""}>${submitting ? "发送中…" : "确认发送"}</button>
    </footer>
  </div>
</dialog>`;
}
