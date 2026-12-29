import crypto from "node:crypto";
import {
  DEFAULT_PROFILE_ID,
  PLATFORM_DEFS,
  addDeliveryLog,
  getAccountTracks,
  getPlatformSyncState,
  isPlatformBreakerActive,
  listDeliveryLogs,
  listJobs,
  listPlatformSyncStates,
  normalizeCompanyRoot,
  normalizePlatform,
  pickBestMatchedJobForChat,
  platformLabel,
  recordSyncEvent,
  todayStr,
  tripPlatformBreaker,
  updateDeliveryLogSnapshot,
  updateJobRouting,
  updatePlatformSyncState,
  upsertJob,
} from "./db.mjs";
import { bossAdapter } from "./adapters/boss-adapter.mjs";
import { zhaopinAdapter } from "./adapters/zhaopin-adapter.mjs";
import { job51Adapter } from "./adapters/job51-adapter.mjs";
import { nowcoderAdapter } from "./adapters/nowcoder-adapter.mjs";
import { email163Adapter } from "./adapters/email163-adapter.mjs";

export const DEFAULT_ADAPTERS = {
  boss: bossAdapter,
  zhaopin: zhaopinAdapter,
  job51: job51Adapter,
  nowcoder: nowcoderAdapter,
  email163: email163Adapter,
};

const STATUS_RANK = {
  NEW: 0,
  DRAFT: 1,
  PREPARED: 2,
  DELIVERED: 3,
  REPLIED: 4,
  INTERVIEW: 5,
  REJECTED: 4,
};

function makeDedupKey(parts = []) {
  return crypto.createHash("sha1").update(parts.map((p) => String(p ?? "")).join("|")).digest("hex").slice(0, 24);
}

function shouldAdvanceStatus(prevStatus = "NEW", nextStatus = "DELIVERED") {
  if (!nextStatus || nextStatus === prevStatus) return false;
  if (prevStatus === "DRAFT" && nextStatus === "DELIVERED") return true;
  if (nextStatus === "INTERVIEW" && prevStatus !== "INTERVIEW") return true;
  if (nextStatus === "REJECTED" && prevStatus !== "INTERVIEW" && prevStatus !== "REJECTED") return true;
  return (STATUS_RANK[nextStatus] ?? 0) > (STATUS_RANK[prevStatus] ?? 0);
}

function findMatchingJobForPlatformItem(platform, allJobs, existingLogs, item, profileId) {
  if (item.matched_job_id) {
    const byId = allJobs.find((j) => j.id === Number(item.matched_job_id));
    if (byId) return byId;
  }
  if (item.external_id) {
    const exactExt = allJobs.find((j) => j.external_id && j.external_id === item.external_id);
    if (exactExt) return exactExt;
  }

  const samePlatJobs = allJobs.filter((j) => (j.platform || "boss") === platform);
  if (platform === "boss") {
    return pickBestMatchedJobForChat(samePlatJobs, existingLogs, item, profileId);
  }

  const root = normalizeCompanyRoot(item.company_name);
  const titleLow = String(item.job_title || "").trim().toLowerCase();
  const candidates = samePlatJobs.filter((j) => {
    const jRoot = j.normalized_company || normalizeCompanyRoot(j.company_name);
    const sameComp = (item.company_name && j.company_name === item.company_name)
      || (root && jRoot && root.length >= 2 && jRoot.length >= 2 && (jRoot === root || jRoot.includes(root) || root.includes(jRoot)));
    if (!sameComp) return false;
    if (titleLow && j.job_title) {
      const jt = j.job_title.toLowerCase();
      if (jt === titleLow || jt.includes(titleLow) || titleLow.includes(jt)) return true;
      // 同一平台仅投过该公司 1 个岗时允许直接匹配
      return false;
    }
    return true;
  });

  if (candidates.length > 0) return candidates[0];

  // 兜底：若同平台该公司仅存在唯一记录（例如智联 IM 只显示公司名未带岗位名）
  if (root && root.length >= 2) {
    const compOnly = samePlatJobs.filter((j) => {
      const jRoot = j.normalized_company || normalizeCompanyRoot(j.company_name);
      return jRoot && (jRoot === root || jRoot.includes(root) || root.includes(jRoot));
    });
    if (compOnly.length === 1) return compOnly[0];
  }
  return null;
}

const CHAT_TIME_PRECISION_RANK = { unknown: 0, date_only: 1, exact: 2 };

function pad2(n) {
  return String(n).padStart(2, "0");
}

function localDateStr(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function normalizeReferenceDate(referenceDate) {
  if (referenceDate instanceof Date && !Number.isNaN(referenceDate.getTime())) {
    return new Date(referenceDate.getTime());
  }
  if (typeof referenceDate === "number" && Number.isFinite(referenceDate)) return new Date(referenceDate);
  if (typeof referenceDate === "string" && referenceDate.trim()) {
    const s = referenceDate.trim();
    const ymd = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
    if (ymd) {
      const d = new Date(Number(ymd[1]), Number(ymd[2]) - 1, Number(ymd[3]), 0, 0, 0, 0);
      if (!Number.isNaN(d.getTime())) return d;
    }
    const d = new Date(s);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return new Date();
}

function buildLocalDate(y, mo, day, hh = 0, mm = 0, ss = 0) {
  const d = new Date(y, mo - 1, day, hh, mm, ss, 0);
  if (d.getFullYear() !== y || d.getMonth() !== mo - 1 || d.getDate() !== day) return null;
  if (d.getHours() !== hh || d.getMinutes() !== mm || d.getSeconds() !== ss) return null;
  return d;
}

function parseClockPart(text) {
  const m = String(text || "").trim().match(/^(\d{1,2})[:：](\d{2})(?:[:：](\d{2}))?$/);
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  const ss = Number(m[3] || 0);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) return null;
  return { hh, mm, ss };
}

function chatTimeUnknown(rawText) {
  return { time: "", time_raw: rawText, msg_ts_ms: null, msg_date: null, time_precision: "unknown" };
}

function chatTimeExact(rawText, date) {
  return {
    time: date.toISOString(),
    time_raw: rawText,
    msg_ts_ms: date.getTime(),
    msg_date: localDateStr(date),
    time_precision: "exact",
  };
}

function chatTimeDateOnly(rawText, date) {
  const ds = localDateStr(date);
  return { time: ds, time_raw: rawText, msg_ts_ms: null, msg_date: ds, time_precision: "date_only" };
}

export function parseChatMessageTime(raw, referenceDate = new Date()) {
  const rawText = raw == null ? "" : String(raw).trim();
  const ref = normalizeReferenceDate(referenceDate);
  const unknown = () => chatTimeUnknown(rawText);
  if (!rawText || rawText === "最新") return unknown();
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) return chatTimeExact(rawText, raw);

  // epoch seconds / milliseconds
  if (/^\d{9,13}$/.test(rawText)) {
    const num = Number(rawText);
    const ms = /^\d{9,10}$/.test(rawText) ? num * 1000 : num;
    if (Number.isFinite(ms) && ms >= 946684800000 && ms <= 4102444800000) {
      return chatTimeExact(rawText, new Date(ms));
    }
    return unknown();
  }

  // YYYY-MM-DD HH:mm[:ss] / ISO datetime
  const isoMatch = rawText.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/i);
  if (isoMatch) {
    const [, y, mo, day, hh, mm, ss, tz] = isoMatch;
    if (tz) {
      const iso = `${y}-${pad2(Number(mo))}-${pad2(Number(day))}T${pad2(Number(hh))}:${pad2(Number(mm))}:${pad2(Number(ss || 0))}${tz.toUpperCase()}`;
      const d = new Date(iso);
      return Number.isNaN(d.getTime()) ? unknown() : chatTimeExact(rawText, d);
    }
    const d = buildLocalDate(Number(y), Number(mo), Number(day), Number(hh), Number(mm), Number(ss || 0));
    return d ? chatTimeExact(rawText, d) : unknown();
  }

  // YYYY-MM-DD
  const ymdOnly = rawText.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (ymdOnly) {
    const d = buildLocalDate(Number(ymdOnly[1]), Number(ymdOnly[2]), Number(ymdOnly[3]));
    return d ? chatTimeDateOnly(rawText, d) : unknown();
  }

  // YYYY年M月D日 [HH:mm]
  const cnFull = rawText.match(/^(\d{4})年(\d{1,2})月(\d{1,2})日?(?:\s*(.*))?$/);
  if (cnFull) {
    const rest = String(cnFull[4] || "").trim();
    if (!rest) {
      const d = buildLocalDate(Number(cnFull[1]), Number(cnFull[2]), Number(cnFull[3]));
      return d ? chatTimeDateOnly(rawText, d) : unknown();
    }
    const clock = parseClockPart(rest);
    if (!clock) return unknown();
    const d = buildLocalDate(Number(cnFull[1]), Number(cnFull[2]), Number(cnFull[3]), clock.hh, clock.mm, clock.ss);
    return d ? chatTimeExact(rawText, d) : unknown();
  }

  // 今天 / 昨天 / 前天 [HH:mm]
  const relDay = rawText.match(/^(今天|昨天|前天)(?:\s*(.*))?$/);
  if (relDay) {
    const offset = relDay[1] === "今天" ? 0 : relDay[1] === "昨天" ? 1 : 2;
    const base = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate() - offset, 0, 0, 0, 0);
    const rest = String(relDay[2] || "").trim();
    if (!rest) return chatTimeDateOnly(rawText, base);
    const clock = parseClockPart(rest);
    if (!clock) return unknown();
    const d = buildLocalDate(base.getFullYear(), base.getMonth() + 1, base.getDate(), clock.hh, clock.mm, clock.ss);
    return d ? chatTimeExact(rawText, d) : unknown();
  }

  // 星期X / 周X [HH:mm]
  const weekdayMatch = rawText.match(/^(?:星期|周|礼拜)([日天一二三四五六])(?:\s*(.*))?$/);
  if (weekdayMatch) {
    const dowMap = { 日: 0, 天: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6 };
    const targetDow = dowMap[weekdayMatch[1]];
    const delta = (ref.getDay() - targetDow + 7) % 7;
    const base = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate() - delta, 0, 0, 0, 0);
    const rest = String(weekdayMatch[2] || "").trim();
    if (!rest) return chatTimeDateOnly(rawText, base);
    const clock = parseClockPart(rest);
    if (!clock) return unknown();
    const d = buildLocalDate(base.getFullYear(), base.getMonth() + 1, base.getDate(), clock.hh, clock.mm, clock.ss);
    return d ? chatTimeExact(rawText, d) : unknown();
  }

  // M月D日 / MM-DD [HH:mm] (infer year, roll back one year if future)
  const monthDay = rawText.match(/^(?:(\d{1,2})月(\d{1,2})日|(\d{1,2})[-/](\d{1,2}))(?:\s*(.*))?$/);
  if (monthDay) {
    const mo = Number(monthDay[1] || monthDay[3]);
    const day = Number(monthDay[2] || monthDay[4]);
    const rest = String(monthDay[5] || "").trim();
    let y = ref.getFullYear();
    let base = buildLocalDate(y, mo, day);
    if (!base) return unknown();
    const refEnd = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate(), 23, 59, 59, 999);
    if (base.getTime() > refEnd.getTime()) {
      y -= 1;
      base = buildLocalDate(y, mo, day);
      if (!base) return unknown();
    }
    if (!rest) return chatTimeDateOnly(rawText, base);
    const clock = parseClockPart(rest);
    if (!clock) return unknown();
    const d = buildLocalDate(y, mo, day, clock.hh, clock.mm, clock.ss);
    return d ? chatTimeExact(rawText, d) : unknown();
  }

  // N秒/分钟/小时/天前
  const relAgo = rawText.match(/^(\d+)\s*(秒钟|秒|分钟|分|小时|个小时|天)前$/);
  if (relAgo) {
    const n = Number(relAgo[1]);
    const unit = relAgo[2];
    let ms = 0;
    if (/秒/.test(unit)) ms = n * 1000;
    else if (/分/.test(unit)) ms = n * 60 * 1000;
    else if (/小时/.test(unit)) ms = n * 60 * 60 * 1000;
    else ms = n * 24 * 60 * 60 * 1000;
    return chatTimeExact(rawText, new Date(ref.getTime() - ms));
  }

  if (rawText === "刚刚") return chatTimeExact(rawText, new Date(ref.getTime()));

  // Bare HH:mm[:ss]: anchor to sync date; if more than 2 minutes in the future, roll back one day
  const clock = parseClockPart(rawText);
  if (clock) {
    let d = buildLocalDate(ref.getFullYear(), ref.getMonth() + 1, ref.getDate(), clock.hh, clock.mm, clock.ss);
    if (d && d.getTime() > ref.getTime() + 2 * 60 * 1000) {
      d = buildLocalDate(ref.getFullYear(), ref.getMonth() + 1, ref.getDate() - 1, clock.hh, clock.mm, clock.ss);
    }
    return d ? chatTimeExact(rawText, d) : unknown();
  }

  return unknown();
}

function isNormalizedChatMessage(msg) {
  return Boolean(
    msg
    && typeof msg === "object"
    && typeof msg.time_precision === "string"
    && "msg_ts_ms" in msg
    && "msg_date" in msg
    && "time_raw" in msg
  );
}

export function normalizeChatMessageTime(msg, referenceDate = new Date(), fetchedAt = "") {
  if (!msg || typeof msg !== "object") return msg;
  if (isNormalizedChatMessage(msg)) {
    return { ...msg, fetched_at: msg.fetched_at || fetchedAt || "" };
  }
  const parsed = parseChatMessageTime(msg.time_raw ?? msg.time ?? "", referenceDate);
  return {
    ...msg,
    time: parsed.time,
    time_raw: parsed.time_raw,
    msg_ts_ms: parsed.msg_ts_ms,
    msg_date: parsed.msg_date,
    time_precision: parsed.time_precision,
    fetched_at: msg.fetched_at || fetchedAt || "",
  };
}

function applyParsedTime(target, parsed, fetchedAt = "") {
  target.time = parsed.time;
  target.time_raw = parsed.time_raw;
  target.msg_ts_ms = parsed.msg_ts_ms;
  target.msg_date = parsed.msg_date;
  target.time_precision = parsed.time_precision;
  if (fetchedAt) target.fetched_at = fetchedAt;
}

function normChatText(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

function previewBaseText(text) {
  return normChatText(text).replace(/(?:\.{3,}|…+)\s*$/u, "").trim();
}

function previewTextMatches(existingText, previewText) {
  const et = normChatText(existingText);
  const pt = normChatText(previewText);
  if (!et || !pt) return false;
  if (et === pt) return true;
  const base = previewBaseText(pt);
  return Boolean(base) && et.startsWith(base);
}

function bareClockRaw(msg) {
  for (const candidate of [msg?.time_raw, msg?.time]) {
    const s = String(candidate ?? "").trim();
    if (/^\d{1,2}[:：]\d{2}(?::\d{2})?$/.test(s)) return s;
  }
  return "";
}

function mergePreviewIntoExisting(existing, incoming, referenceDate, fetchedAt) {
  if (!existing || !incoming) return;
  const bare = bareClockRaw(existing);
  if (bare && incoming.time_precision === "date_only" && incoming.msg_date) {
    const parsed = parseChatMessageTime(`${incoming.msg_date} ${bare}`, referenceDate);
    if (parsed.time_precision === "exact") {
      const combinedRaw = `${incoming.time_raw || incoming.msg_date} ${bare}`.trim();
      applyParsedTime(existing, { ...parsed, time_raw: combinedRaw }, incoming.fetched_at || fetchedAt);
      delete existing.preview;
      return;
    }
  }
  const existingRank = CHAT_TIME_PRECISION_RANK[existing.time_precision] ?? 0;
  const incomingRank = CHAT_TIME_PRECISION_RANK[incoming.time_precision] ?? 0;
  const fullOverPreviewExact = existing.preview === true
    && incoming.preview !== true
    && incoming.time_precision === "exact"
    && incoming.time
    && (existing.time_precision !== "exact" || Number(existing.msg_ts_ms) !== Number(incoming.msg_ts_ms));
  if (incomingRank > existingRank || fullOverPreviewExact || (!existing.time && incoming.time)) {
    applyParsedTime(existing, incoming, incoming.fetched_at || fetchedAt);
  }
  if (incoming.preview !== true && existing.preview === true) delete existing.preview;
  if (incoming.preview !== true && String(incoming.text || "").length >= String(existing.text || "").length) {
    existing.text = incoming.text;
  }
  if (!existing.id && incoming.id) existing.id = incoming.id;
  for (const key of ["kind", "file", "imageUrl", "time_source", "time_divider_raw", "peer"]) {
    if (incoming[key] !== undefined && (existing[key] === undefined || existing[key] === "")) existing[key] = incoming[key];
  }
  if (typeof incoming.receipt === "string" && incoming.receipt.trim()) {
    existing.receipt = incoming.receipt.trim();
  }
}

export function mergeChatMessages(existing, incoming, { referenceDate = new Date(), fetchedAt = "" } = {}) {
  const out = (Array.isArray(existing) ? existing : [])
    .filter(Boolean)
    .map((m) => normalizeChatMessageTime({ ...m }, referenceDate, fetchedAt));
  const incomingList = (Array.isArray(incoming) ? incoming : [])
    .filter(Boolean)
    .map((m) => normalizeChatMessageTime({ ...m }, referenceDate, fetchedAt));
  for (const msg of incomingList) {
    const isPreview = msg.preview === true;
    const msgId = String(msg.id || "").trim();
    let match = null;
    if (msgId) {
      match = out.find((m) => String(m.id || "").trim() === msgId
        && (!m.sender || !msg.sender || m.sender === msg.sender)) || null;
    }
    if (!match) {
      for (const m of out) {
        if (String(m.sender || "") !== String(msg.sender || "")) continue;
        const exactText = normChatText(m.text) === normChatText(msg.text);
        const prefixText = (m.preview === true || isPreview)
          && (previewTextMatches(m.text, msg.text) || previewTextMatches(msg.text, m.text));
        if (!exactText && !prefixText) continue;
        const bothExact = m.time_precision === "exact" && msg.time_precision === "exact"
          && Number.isFinite(Number(m.msg_ts_ms)) && Number.isFinite(Number(msg.msg_ts_ms));
        if (!m.preview && !msg.preview && bothExact && Number(m.msg_ts_ms) !== Number(msg.msg_ts_ms)) continue;
        match = m;
        break;
      }
    }
    if (!match && isPreview) {
      match = out.find((m) => String(m.sender || "") === String(msg.sender || "")
        && previewTextMatches(m.text, msg.text)) || null;
    }
    if (!match) {
      out.push(msg);
      continue;
    }
    if (!match.id && msg.id) match.id = msg.id;
    if (msg.preview !== true && match.preview === true) {
      delete match.preview;
      if (String(msg.text || "").length >= String(match.text || "").length) match.text = msg.text;
      for (const key of ["kind", "file", "imageUrl", "time_source", "time_divider_raw", "peer"]) {
        if (msg[key] !== undefined && (match[key] === undefined || match[key] === "")) match[key] = msg[key];
      }
      if (typeof msg.receipt === "string" && msg.receipt.trim()) {
        match.receipt = msg.receipt.trim();
      }
    }
    mergePreviewIntoExisting(match, msg, referenceDate, fetchedAt);
  }
  return out;
}

export function reconcilePlatformItems(platform, items = [], { profileId = DEFAULT_PROFILE_ID, tracks = getAccountTracks(), mode = "" } = {}) {
  const plat = normalizePlatform(platform);
  const tTrack = tracks.find((t) => t.profile_id === profileId) || tracks[0];
  const allJobs = listJobs();
  const existingLogs = listDeliveryLogs(500);
  const syncTs = new Date().toISOString();

  let syncedCount = 0;
  let updatedCount = 0;
  const matchedCompanies = [];
  const newEvents = [];

  for (const item of items || []) {
    if (!item || (!item.company_name && !item.job_title && !item.external_id)) continue;

    let mj = findMatchingJobForPlatformItem(plat, allJobs, existingLogs, item, profileId);
    const isNewRecord = !mj;
    if (!mj && item.company_name) {
      const synthExtId = item.external_id || `${plat}::${item.company_name}::${item.job_title || item.recruiter_name || "chat"}`;
      mj = upsertJob({
        external_id: synthExtId,
        platform: plat,
        platform_stage: item.platform_stage || "",
        job_title: item.job_title || `${platformLabel(plat)} 沟通岗位`,
        company_name: item.company_name,
        salary_range: item.salary_range || "",
        city: item.city || "",
        recruiter_name: item.recruiter_name || "",
        job_url: item.job_url || "",
        source_profile_id: profileId,
        assigned_profile_id: profileId,
        filter_status: "CHAT_ONLY",
        filter_reason: `来自${platformLabel(plat)}只读同步`,
        status: item.mapped_status || (item.hr_replied ? "REPLIED" : "DELIVERED"),
        boss_stage: item.boss_stage || "",
        boss_unread_count: Number(item.unread_count || 0),
        external_meta: item.external_meta || {},
        last_synced_at: syncTs,
      });
      allJobs.unshift(mj);
    }
    if (!mj) continue;

    const prevStatus = mj.status || "NEW";
    const prevStage = mj.platform_stage || "";
    const prevBossStage = mj.boss_stage || "";
    const prevUnread = Number(mj.boss_unread_count || 0);
    const prevMsgs = Array.isArray(mj.chat_messages) ? [...mj.chat_messages] : [];

    const lastText = String(item.last_msg || "").trim();
    const isImgMsg = /^\[图片(?:消息|简历)?\]$/.test(lastText);
    const nextSender = item.last_sender || (plat === "zhaopin" ? "UNKNOWN" : item.hr_replied ? "HR" : "ME");
    const previewRawTime = String(item.last_msg_at_raw ?? item.last_msg_at ?? "").trim();
    const previewTime = parseChatMessageTime(previewRawTime, syncTs);
    const previewMsg = {
      sender: nextSender,
      time: previewTime.time,
      time_raw: previewTime.time_raw,
      msg_ts_ms: previewTime.msg_ts_ms,
      msg_date: previewTime.msg_date,
      time_precision: previewTime.time_precision,
      fetched_at: syncTs,
      text: lastText,
      preview: true,
      ...(isImgMsg ? { kind: "image" } : {}),
    };
    const nextMsgs = lastText
      ? mergeChatMessages(prevMsgs, [previewMsg], { referenceDate: syncTs, fetchedAt: syncTs })
      : prevMsgs;
    const messagesChanged = JSON.stringify(nextMsgs) !== JSON.stringify(prevMsgs);
    const syncModeValue = String(mode || item.sync_mode || item.mode || "").trim().toLowerCase();
    const fullHistory = syncModeValue === "full_history" || syncModeValue === "full" || item.full_history === true;
    const previewIsHistorical = Boolean(previewTime.msg_date) && previewTime.msg_date < todayStr();
    const suppressNewReply = fullHistory || previewIsHistorical;

    const nextUnread = Number(item.unread_count || 0);
    const nextPlatformStage = String(item.platform_stage || prevStage || "").trim();
    const nextBossStage = String(item.boss_stage || prevBossStage || "").trim();
    const statusAdvance = shouldAdvanceStatus(prevStatus, item.mapped_status);
    const nextStatus = statusAdvance ? item.mapped_status : prevStatus;

    const titlePatch = item.job_title && mj.filter_status === "CHAT_ONLY" && item.job_title !== mj.job_title
      ? item.job_title
      : undefined;

    const mergedMeta = {
      ...(mj.external_meta || {}),
      ...(item.external_meta || {}),
    };

    const changed = statusAdvance
      || messagesChanged
      || nextUnread !== prevUnread
      || nextPlatformStage !== prevStage
      || nextBossStage !== prevBossStage
      || Boolean(titlePatch);

    if (changed || isNewRecord) {
      updateJobRouting(mj.id, {
        assigned_profile_id: profileId,
        job_title: titlePatch,
        salary_range: mj.filter_status === "CHAT_ONLY" ? item.salary_range : undefined,
        city: mj.filter_status === "CHAT_ONLY" ? item.city : undefined,
        job_url: !mj.job_url && item.job_url ? item.job_url : undefined,
        recruiter_name: !mj.recruiter_name && item.recruiter_name ? item.recruiter_name : undefined,
        status: statusAdvance ? nextStatus : undefined,
        chat_messages: messagesChanged ? nextMsgs : undefined,
        boss_unread_count: nextUnread,
        boss_stage: nextBossStage !== prevBossStage ? nextBossStage : undefined,
        platform_stage: nextPlatformStage !== prevStage ? nextPlatformStage : undefined,
        external_meta: mergedMeta,
        last_synced_at: syncTs,
      });
      mj.status = nextStatus;
      mj.platform_stage = nextPlatformStage;
      mj.boss_stage = nextBossStage;
      mj.boss_unread_count = nextUnread;
      mj.chat_messages = nextMsgs;
      if (titlePatch) mj.job_title = titlePatch;
    }

    // 写入或更新 delivery_logs 快照
    const existingRow = existingLogs.find((l) => l.job_id === mj.id && (l.status === "DELIVERED" || l.status === "DRAFT"));
    const detailText = `从${platformLabel(plat)}同步：${item.recruiter_name || nextPlatformStage || "动态更新"}${item.hr_replied ? "（HR已回复）" : ""}${lastText ? ` · 「${lastText.slice(0, 48)}」` : ""}`;
    const targetLogStatus = nextStatus === "DRAFT" ? "DRAFT" : "DELIVERED";
    if (!existingRow) {
      const logRow = addDeliveryLog({
        job_id: mj.id,
        company_name: mj.company_name,
        job_title: mj.job_title,
        track_key: tTrack?.track_key || "A",
        profile_id: profileId,
        platform: plat,
        action: plat === "boss" ? "BOSS_HISTORY_SYNC" : "PLATFORM_SYNC",
        greeting_text: lastText,
        text_sent: targetLogStatus !== "DRAFT",
        image_sent: false,
        image_status: mj.tailored_resume?.image_delivery || "NONE",
        status: targetLogStatus,
        detail: detailText,
      });
      existingLogs.unshift(logRow);
      syncedCount++;
      matchedCompanies.push(`${mj.company_name}·${mj.job_title}`);
    } else if (existingRow.greeting_text !== lastText || existingRow.detail !== detailText || existingRow.status !== targetLogStatus || statusAdvance) {
      updateDeliveryLogSnapshot(existingRow.id, {
        greeting_text: lastText || existingRow.greeting_text,
        status: targetLogStatus,
        detail: detailText,
      });
      updatedCount++;
      matchedCompanies.push(`${mj.company_name}·${mj.job_title}`);
    }

    // 生成增量 diff 事件（仅当有真正的新回复/状态跃迁/未读增加/邮件发出）
    const emit = (eventType, signature, summary) => {
      const dedupKey = makeDedupKey([plat, mj.id, eventType, signature]);
      const rec = recordSyncEvent({
        platform: plat,
        job_id: mj.id,
        event_type: eventType,
        dedup_key: dedupKey,
        company_name: mj.company_name,
        job_title: mj.job_title,
        summary,
        payload: {
          platform: plat,
          platform_label: platformLabel(plat),
          status: nextStatus,
          platform_stage: nextPlatformStage,
          unread_count: nextUnread,
          last_msg: lastText,
          job_url: mj.job_url || item.job_url || "",
        },
      });
      if (rec.inserted) newEvents.push(rec.event);
    };

    if (prevStatus === "DRAFT" && nextStatus === "DELIVERED") {
      emit("EMAIL_SENT", `draft->delivered:${mj.external_id}`, `【${platformLabel(plat)}】${mj.company_name} 冷邮件已从草稿箱发出`);
    } else if (nextStatus === "INTERVIEW" && prevStatus !== "INTERVIEW") {
      emit("INTERVIEW_INVITE", `${nextPlatformStage}:${lastText.slice(0, 40)}`, `【${platformLabel(plat)}】${mj.company_name} · ${mj.job_title} 收到面试/笔试进展（${nextPlatformStage}）${lastText ? `：${lastText.slice(0, 60)}` : ""}`);
    } else if (!suppressNewReply && nextMsgs.length > prevMsgs.length && nextSender === "HR") {
      emit("NEW_REPLY", lastText.slice(0, 80), `【${platformLabel(plat)}】${mj.company_name} · ${mj.job_title} 收到新回复：${lastText.slice(0, 70)}`);
    } else if (!suppressNewReply && plat !== "zhaopin" && isNewRecord && (item.hr_replied || nextUnread > 0)) {
      emit("NEW_REPLY", lastText.slice(0, 80) || `${nextPlatformStage}:${nextUnread}`, `【${platformLabel(plat)}】${mj.company_name} · ${mj.job_title} 有待处理回复/未读（${nextUnread}）${lastText ? `：${lastText.slice(0, 70)}` : ""}`);
    } else if (nextUnread > prevUnread || (plat === "zhaopin" && isNewRecord && nextUnread > 0)) {
      emit("UNREAD_INCREASED", `${prevUnread}->${nextUnread}:${lastText.slice(0, 40)}`, `【${platformLabel(plat)}】${mj.company_name} 未读消息增加至 ${nextUnread} 条`);
    } else if (nextPlatformStage && nextPlatformStage !== prevStage && !isNewRecord) {
      emit("STAGE_CHANGE", `${prevStage}->${nextPlatformStage}`, `【${platformLabel(plat)}】${mj.company_name} · ${mj.job_title} 进度变更为「${nextPlatformStage}」`);
    }
  }

  return {
    syncedCount,
    updatedCount,
    matchedCompanies: [...new Set(matchedCompanies)],
    newEvents,
  };
}

export async function syncPlatforms({
  platforms = PLATFORM_DEFS.map((d) => d.platform),
  mode = "interactive",
  profileId = null,
  skipBroken = true,
  adaptersOverride = null,
  onLog = () => {},
} = {}) {
  const tracks = getAccountTracks();
  const activeProfile = profileId || tracks[0]?.profile_id || DEFAULT_PROFILE_ID;
  const adapters = adaptersOverride ? { ...DEFAULT_ADAPTERS, ...adaptersOverride } : DEFAULT_ADAPTERS;
  const targetList = (Array.isArray(platforms) && platforms.length > 0 ? platforms : PLATFORM_DEFS.map((d) => d.platform))
    .map((p) => normalizePlatform(p));
  const uniquePlatforms = [...new Set(targetList)];

  const platformResults = {};
  const skippedBroken = [];
  const allNewEvents = [];

  for (const plat of uniquePlatforms) {
    const adapter = adapters[plat];
    if (!adapter) {
      platformResults[plat] = { status: "ERROR", message: `未注册平台适配器：${plat}` };
      continue;
    }

    const breaker = isPlatformBreakerActive(plat);
    if (skipBroken && breaker) {
      skippedBroken.push({ platform: plat, reason: breaker.reason, status: breaker.status });
      platformResults[plat] = {
        status: "SKIPPED_BROKEN",
        message: `${platformLabel(plat)} 今日已熔断跳过：${breaker.reason}`,
        breaker,
      };
      onLog(`⏭️ 跳过今日已熔断平台【${platformLabel(plat)}】：${breaker.reason}`, "warn");
      continue;
    }

    const syncState = getPlatformSyncState(plat);
    const allJobsSnapshot = listJobs().map((j) => ({
      job_id: j.id,
      platform: j.platform || "boss",
      external_id: j.external_id,
      company_name: j.company_name,
      normalized_company: j.normalized_company,
      job_title: j.job_title,
      status: j.status,
      custom_greeting: j.custom_greeting,
      external_meta: j.external_meta || {},
    }));

    const syncStart = new Date().toISOString();
    try {
      const runAdapter = () =>
        adapter.syncReadOnly({
          profileId: syncState?.profile_id || activeProfile,
          mode,
          cursor: syncState?.last_cursor || {},
          trackedCompanies: allJobsSnapshot,
          onLog,
        });

      let res;
      try {
        res = await runAdapter();
      } catch (err) {
        // Ego 浏览器空闲后被关闭时，首个任务可能拿到已结束的空间；只读同步幂等，自动重试一次
        if (!/no longer assigned|task has ended|browser (?:has been )?closed|Target closed/i.test(String(err?.message || ""))) throw err;
        onLog(`↻ 【${platformLabel(plat)}】Ego 浏览器空间刚被关闭，1.5 秒后自动重试一次...`, "warn");
        await new Promise((r) => setTimeout(r, 1500));
        res = await runAdapter();
      }

      // A page that is merely not ready (still loading, or the browser was busy) is not an auth
      // failure: skip this round without tripping the daily breaker.
      if (res.status === "NOT_READY") {
        const reason = res.message || `${platformLabel(plat)} 页面未就绪，本轮跳过`;
        updatePlatformSyncState(plat, {
          status: "NOT_READY",
          last_sync_at: syncStart,
          last_summary: { skipped: reason },
        });
        platformResults[plat] = { status: "NOT_READY", message: reason, new_events: 0 };
        onLog(`⏭️ 【${platformLabel(plat)}】${reason}`, "warn");
        continue;
      }

      if (res.status === "VERIFICATION_REQUIRED" || res.status === "AUTH_EXPIRED") {
        const reason = res.message || `${platformLabel(plat)} 需要重新登录或完成安全验证`;
        tripPlatformBreaker(plat, reason, res.status);
        const brkEvt = recordSyncEvent({
          platform: plat,
          job_id: null,
          event_type: "BREAKER_TRIPPED",
          dedup_key: `breaker:${plat}:${todayStr()}:${res.status}`,
          company_name: platformLabel(plat),
          job_title: res.status === "AUTH_EXPIRED" ? "登录态失效" : "安全验证触发",
          summary: `【${platformLabel(plat)}】${reason}（已单平台熔断，不影响其他平台）`,
          payload: { platform: plat, status: res.status, url: res.url || "", taskSpaceId: res.taskSpaceId || null },
        });
        if (brkEvt.inserted) allNewEvents.push(brkEvt.event);
        platformResults[plat] = {
          status: res.status,
          message: reason,
          taskSpaceId: res.taskSpaceId || null,
          url: res.url || "",
          new_events: brkEvt.inserted ? 1 : 0,
        };
        onLog(`🛡️ 【${platformLabel(plat)}】${reason}，已单独熔断并继续其他平台`, "warn");
        continue;
      }

      if (res.status !== "OK") {
        const errMsg = res.message || `${platformLabel(plat)} 同步失败`;
        updatePlatformSyncState(plat, {
          status: "ERROR",
          last_sync_at: syncStart,
          last_summary: { error: errMsg },
        });
        platformResults[plat] = { status: "ERROR", message: errMsg, new_events: 0 };
        continue;
      }

      const reconciled = reconcilePlatformItems(plat, res.items || [], {
        profileId: activeProfile,
        tracks,
        mode: res.syncMode || res.mode || mode,
      });
      allNewEvents.push(...reconciled.newEvents);

      updatePlatformSyncState(plat, {
        status: "OK",
        breaker_date: "",
        breaker_reason: "",
        last_sync_at: syncStart,
        last_ok_at: new Date().toISOString(),
        last_cursor: res.nextCursor || {},
        last_summary: {
          fetched: (res.items || []).length,
          syncedCount: reconciled.syncedCount,
          updatedCount: reconciled.updatedCount,
          newEventsCount: reconciled.newEvents.length,
        },
      });

      platformResults[plat] = {
        status: "OK",
        fetched: (res.items || []).length,
        syncedCount: reconciled.syncedCount,
        updatedCount: reconciled.updatedCount,
        matchedCompanies: reconciled.matchedCompanies,
        new_events: reconciled.newEvents.length,
      };
    } catch (err) {
      const msg = String(err?.message || "未知同步异常");
      updatePlatformSyncState(plat, {
        status: "ERROR",
        last_sync_at: syncStart,
        last_summary: { error: msg.slice(0, 240) },
      });
      platformResults[plat] = { status: "ERROR", message: msg, new_events: 0 };
      onLog(`⚠️ 【${platformLabel(plat)}】同步出错：${msg}`, "warn");
    }
  }

  return {
    ok: true,
    mode,
    changed: allNewEvents.length > 0,
    new_events: allNewEvents,
    skipped_broken: skippedBroken,
    platform_results: platformResults,
    platforms_status: listPlatformSyncStates(),
  };
}
