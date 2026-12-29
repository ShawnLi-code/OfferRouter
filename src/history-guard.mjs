/**
 * Company history normalization and conflict classification.
 *
 * Mirrors src-tauri/src/history_guard.rs semantics:
 * - Strict canonical company names (exact equality only, never substring matching).
 * - Delivery log classification distinguishes real applications/contact from
 *   drafts, explicit non-sent receipts, closed jobs, and unknown receipts.
 */

const RE_PARENS = /[\(（][^)）]{1,16}[\)）]/g;
const RE_SUFFIX =
  /(股份有限公司|有限责任公司|集团有限公司|信息技术有限公司|网络科技有限公司|科技有限公司|软件科技有限公司|有限公司|集团|股份|科技|信息|网络)$/;
const RE_WS = /[\s·•.\-_]+/g;

const UNKNOWN_STATUSES = new Set(["PENDING", "UNKNOWN", "VERIFICATION"]);
const REAL_STATUSES = new Set(["DELIVERED", "SENT", "ALREADY_CONTACTED"]);
const CONTACTED_ACTIONS = new Set([
  "BOSS_ALREADY_CONTACTED",
  "ALREADY_CONTACTED",
  "FOLLOWUP_REPLY",
]);
const CLOSED_MARKERS = [
  "已下线",
  "停止招聘",
  "职位关闭",
  "已关闭",
  "JOB_UNAVAILABLE",
  "CLOSED",
];
const PREPARED_UNKNOWN_MARKERS = [
  "未确证完成",
  "CHECK_TARGET",
  "CHECK_TARGET_OR_RISK",
  "CHECK_INCOMING",
  "CHECK_",
  "已触发",
  "已发出",
];
const PREPARED_UNSENT_MARKERS = [
  "预填",
  "请确认后发送",
  "暂不可直接发图",
  "与目标不符",
  "页面未加载",
  "未发送",
  "未提交",
  "PREFILL",
];
const PREPARED_UNKNOWN_OUTCOMES = new Set(["UNKNOWN", "PENDING"]);

function normalizeText(value) {
  return String(value ?? "").trim();
}

function normalizeUpper(value) {
  return normalizeText(value).toUpperCase();
}

function sentFlag(value) {
  if (value === true || value === 1) return true;
  if (typeof value === "string") {
    const s = value.trim().toLowerCase();
    return s === "1" || s === "true";
  }
  return false;
}

function parseProof(log) {
  if (log && typeof log.proof === "object" && log.proof !== null) return log.proof;
  const raw = log?.proof_json ?? log?.proofJson ?? log?.proof;
  if (typeof raw === "string" && raw.trim() !== "") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      // Ignore malformed proof JSON; classification fails closed elsewhere.
    }
  }
  return {};
}

function includesAny(haystackUpper, markers) {
  return markers.some((marker) => haystackUpper.includes(marker.toUpperCase()));
}

/**
 * Strict canonical company normalization compatible with Rust
 * db::normalize_company_name.
 */
export function normalizeCompanyCanonical(name) {
  let s = String(name ?? "").trim();
  if (s === "") return "";
  s = s.replace(RE_PARENS, "");
  for (let i = 0; i < 3; i += 1) {
    const next = s.replace(RE_SUFFIX, "");
    if (next === s) break;
    s = next;
  }
  return s.replace(RE_WS, "").toLowerCase();
}

/**
 * Classify one delivery log / job history record for duplicate protection.
 *
 * Returns one of:
 * - REAL_APPLIED_OR_CONTACTED
 * - UNKNOWN_NEEDS_VERIFY
 * - CLOSED_JOB
 * - RETRYABLE_NON_SENT
 */
export function classifyDeliveryLogForHistory(log = {}) {
  const status = normalizeUpper(log?.status);
  const action = normalizeUpper(log?.action);
  const textSent = sentFlag(log?.text_sent ?? log?.textSent);
  const imageSent = sentFlag(log?.image_sent ?? log?.imageSent);
  const anySent = textSent || imageSent;
  const detail = String(log?.detail ?? "");
  const detailTrimmed = detail.trim();
  const detailUpper = detail.toUpperCase();
  const proof = parseProof(log);
  const proofOutcome = normalizeUpper(proof.outcome ?? proof.result);

  // Pending / unknown / verification statuses always require manual verification.
  if (UNKNOWN_STATUSES.has(status)) return "UNKNOWN_NEEDS_VERIFY";

  // Zero-send email draft imports are drafts, never real contact.
  if (action === "EMAIL_DRAFT_IMPORT" && !anySent) return "RETRYABLE_NON_SENT";

  if (status === "FAILED") {
    if (anySent) return "UNKNOWN_NEEDS_VERIFY";
    if (includesAny(detailUpper, CLOSED_MARKERS)) return "CLOSED_JOB";
    return "RETRYABLE_NON_SENT";
  }

  if (status === "OFFLINE") return "CLOSED_JOB";

  if (REAL_STATUSES.has(status)) return "REAL_APPLIED_OR_CONTACTED";
  if (CONTACTED_ACTIONS.has(action)) return "REAL_APPLIED_OR_CONTACTED";

  if (status === "PREPARED") {
    if (
      detailTrimmed === ""
      || anySent
      || PREPARED_UNKNOWN_OUTCOMES.has(proofOutcome)
      || includesAny(detailUpper, PREPARED_UNKNOWN_MARKERS)
    ) {
      return "UNKNOWN_NEEDS_VERIFY";
    }
    if (includesAny(detailUpper, CLOSED_MARKERS)) return "CLOSED_JOB";
    if (includesAny(detailUpper, PREPARED_UNSENT_MARKERS)) return "RETRYABLE_NON_SENT";
    // Non-empty detail without an explicit non-sent proof is not enough to retry.
    return "UNKNOWN_NEEDS_VERIFY";
  }

  // Explicit real delivery / contact statuses (including history/platform sync).
  if (anySent && !UNKNOWN_STATUSES.has(status) && status !== "FAILED") {
    return "REAL_APPLIED_OR_CONTACTED";
  }

  if (status === "DRAFT") return "RETRYABLE_NON_SENT";
  if (status === "PREPARED_HANDOFF") {
    if (includesAny(detailUpper, CLOSED_MARKERS)) return "CLOSED_JOB";
    return "RETRYABLE_NON_SENT";
  }
  if (
    status === "AUTH_EXPIRED"
    || status === "VERIFICATION_REQUIRED"
    || status === "LIMIT"
  ) {
    return "RETRYABLE_NON_SENT";
  }

  // Zero-send legacy/unknown statuses cannot prove a real send.
  return "RETRYABLE_NON_SENT";
}

/**
 * Evaluate company history conflicts by priority.
 *
 * `options` may include `{ platform, profileId }` so same-account and
 * cross-platform real hits are separated for the current delivery context.
 */
export function evaluateHistoryConflicts(records = [], currentJobId = null, options = {}) {
  const list = Array.isArray(records) ? records : [];
  const currentPlatform = options && options.platform ? String(options.platform) : null;
  const currentProfileId = options && options.profileId ? String(options.profileId) : null;

  const realHits = [];
  const unknownHits = [];
  for (const rec of list) {
    if (!rec || typeof rec !== "object") continue;
    const cls = rec.history_class || classifyDeliveryLogForHistory(rec);
    if (cls === "REAL_APPLIED_OR_CONTACTED") realHits.push(rec);
    else if (cls === "UNKNOWN_NEEDS_VERIFY") unknownHits.push(rec);
    // CLOSED_JOB and RETRYABLE_NON_SENT never block.
  }

  let sameAccountHit = null;
  const crossPlatformHits = [];
  if (currentPlatform) {
    sameAccountHit = realHits.find((h) => {
      const platform = String(h.platform || "boss");
      if (platform !== currentPlatform) return false;
      if (!currentProfileId) return true;
      return !h.profile_id || String(h.profile_id) === currentProfileId;
    }) || null;
    for (const h of realHits) {
      if (String(h.platform || "boss") !== currentPlatform) crossPlatformHits.push(h);
    }
  } else {
    sameAccountHit = realHits.find(
      (h) => currentJobId !== null && currentJobId !== undefined
        && String(h.job_id) === String(currentJobId),
    ) || realHits[0] || null;
    for (const h of realHits) {
      if (h !== sameAccountHit) crossPlatformHits.push(h);
    }
  }

  const unknownHit = unknownHits[0] || null;
  if (unknownHit) {
    return {
      kind: "UNKNOWN_NEEDS_VERIFY",
      hit: unknownHit,
      sameAccountHit,
      crossPlatformHits,
      unknownHit,
    };
  }
  if (realHits.length > 0) {
    return {
      kind: "REAL_APPLIED_OR_CONTACTED",
      hit: sameAccountHit || crossPlatformHits[0] || realHits[0],
      sameAccountHit,
      crossPlatformHits,
      unknownHit: null,
    };
  }
  return {
    kind: "NONE",
    hit: null,
    sameAccountHit: null,
    crossPlatformHits: [],
    unknownHit: null,
  };
}
