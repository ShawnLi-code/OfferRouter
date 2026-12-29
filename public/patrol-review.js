// Patrol review (巡检记录) pure model + HTML renderer.
// No DOM access here so it can be unit-tested in isolation.
// Only real fields from jobs / patrol_runs / send records / patrol_outcomes
// are used; every batch job is classified into exactly one bucket:
// sent + not_sent + receipt_pending + skipped = total.

const CONTACTED_STATUSES = new Set(["PREPARED", "DELIVERED", "REPLIED", "INTERVIEW"]);
const REAL_SENT_LOG_STATUSES = new Set(["DELIVERED", "SENT"]);
const NON_SENT_LOG_STATUSES = new Set(["DRAFT", "PREPARED", "FAILED", "SKIPPED", "CANCELLED"]);
const GREETING_LOG_ACTIONS = new Set(["FIRST_GREETING", "AUTO_SEND", "GREET", "JOB51_APPLY", "NOWCODER_APPLY", "LIEPIN_APPLY", "ZHAOPIN_APPLY"]);
const RUN_WINDOW_TOLERANCE_MS = 2000;
const RECEIPT_PENDING_STATUSES = new Set(["PREPARED", "RECEIPT_UNKNOWN", "PENDING", "UNKNOWN", "SUBMITTED"]);
const RECEIPT_PENDING_NOTE_ZH = "已打开沟通页但未收到平台发送回执，为防重复未自动补发，请打开原页核实";

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function text(value) {
  return String(value ?? "").trim();
}

function numOr(value, fallback) {
  if (value === null || value === undefined || value === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function unique(list) {
  return [...new Set(list)];
}

function outcomeStatusText(outcome) {
  return text(
    outcome?.outcome_code ?? outcome?.outcomeCode
    ?? outcome?.outcome ?? outcome?.status ?? outcome?.result ?? outcome?.state
  ).toUpperCase();
}

function outcomeKind(outcome) {
  if (!outcome || typeof outcome !== "object") return "";
  const s = outcomeStatusText(outcome);
  if (/^(SENT|DELIVERED|SUCCESS|OK|SENT_OK)$/.test(s) || outcome.sent === true) return "sent";
  if (/PARTIAL|PREPARED|RECEIPT|PENDING|UNKNOWN|SUBMITTED/.test(s)) return "receipt_pending";
  if (/FILTERED|BLACKLIST/.test(s)) return "skipped";
  if (/NOT_SENT|UNSENT|NOT_SELECTED|PATROL_ONLY|DRAFT_FAILED|PLATFORM_DISABLED|PLATFORM_BREAKER|DAILY_LIMIT|COMPANY_DEDUP|PROFILE_MISMATCH|SKIPPED|LIMIT|DUPLICATE|BREAKER|DISABLED|COOLDOWN|ALREADY|FAILED|CANCELLED|STOPPED|AUTH_EXPIRED/.test(s)) return "not_sent";
  return "";
}

function displayReason(value) {
  const reason = text(value);
  if (/待同步|等待后端|delivery_logs|不伪造内容|末行.*JSON/i.test(reason)) return "";
  return reason;
}

function outcomeReasonText(outcome) {
  return displayReason(outcome?.reason_text ?? outcome?.reasonText ?? outcome?.reason ?? outcome?.message ?? outcome?.detail);
}

function collectPatrolOutcomes(input = {}) {
  const rawList = [];
  const push = (value, ctx = {}) => {
    if (Array.isArray(value)) {
      for (const item of value) push(item, ctx);
    } else if (value && typeof value === "object") {
      rawList.push({ ...ctx, ...value });
    }
  };
  const ingest = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) push(item);
    } else if (value && typeof value === "object") {
      for (const [key, val] of Object.entries(value)) {
        if (Array.isArray(val)) {
          for (const item of val) push(item, { run_id: item?.run_id ?? item?.runId ?? key });
        } else if (val && typeof val === "object") {
          const hasJobId = val.job_id !== undefined && val.job_id !== null && val.job_id !== "";
          const hasJobIdCamel = val.jobId !== undefined && val.jobId !== null && val.jobId !== "";
          if (hasJobId || hasJobIdCamel) {
            push(val, { run_id: val.run_id ?? val.runId ?? key });
          } else {
            push(val, { job_id: key });
          }
        }
      }
    }
  };
  ingest(input.patrol_outcomes ?? input.patrolOutcomes);
  for (const run of asArray(input.patrol_runs)) {
    if (run?.patrol_outcomes) ingest(run.patrol_outcomes);
    if (run?.outcomes) ingest(run.outcomes);
  }
  for (const job of asArray(input.jobs)) {
    if (job?.patrol_outcome && typeof job.patrol_outcome === "object") push(job.patrol_outcome, { job_id: job.id });
    if (job?.outcome && typeof job.outcome === "object") push(job.outcome, { job_id: job.id });
  }
  const byRunJob = new Map();
  const byJob = new Map();
  for (const row of rawList) {
    const jobId = row.job_id ?? row.jobId;
    const runId = row.run_id ?? row.runId ?? row.patrol_run_id ?? row.batch_id;
    if (jobId === null || jobId === undefined || jobId === "") continue;
    if (runId !== null && runId !== undefined && runId !== "") {
      byRunJob.set(`${runId}:${jobId}`, row);
    } else {
      byJob.set(String(jobId), row);
    }
  }
  return { byRunJob, byJob };
}

function outcomeForJob(outcomeMaps, runId, jobId) {
  if (!outcomeMaps) return null;
  if (runId !== null && runId !== undefined && runId !== "") {
    const hit = outcomeMaps.byRunJob.get(`${runId}:${jobId}`);
    if (hit) return hit;
  }
  return outcomeMaps.byJob.get(String(jobId)) || null;
}

export function parseTimeMs(value) {
  if (value === null || value === undefined || value === "") return NaN;
  if (typeof value === "number") return Number.isFinite(value) ? value : NaN;
  const raw = String(value).trim();
  if (!raw) return NaN;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const [y, m, d] = raw.split("-").map(Number);
    return new Date(y, m - 1, d).getTime();
  }
  const direct = Date.parse(raw);
  if (Number.isFinite(direct)) return direct;
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (m) {
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] || 0)).getTime();
  }
  return NaN;
}

function dayKeyOf(iso) {
  const raw = text(iso);
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10);
  const ms = parseTimeMs(raw);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function runTimeRange(run) {
  const startRaw = parseTimeMs(run?.started_at);
  const endRaw = parseTimeMs(run?.finished_at);
  const dayMs = parseTimeMs(run?.run_date);
  let lo = Number.isFinite(startRaw) ? startRaw : (Number.isFinite(dayMs) ? dayMs : NaN);
  let hi = Number.isFinite(endRaw) ? endRaw : (Number.isFinite(dayMs) ? dayMs + 86400000 - 1 : NaN);
  if (!Number.isFinite(lo) && !Number.isFinite(hi)) return null;
  if (!Number.isFinite(lo)) lo = hi - 86400000 + 1;
  if (!Number.isFinite(hi)) hi = lo + 86400000 - 1;
  if (hi < lo) [lo, hi] = [hi, lo];
  return { start: lo - RUN_WINDOW_TOLERANCE_MS, end: hi + RUN_WINDOW_TOLERANCE_MS };
}

function runKeywordList(run) {
  const out = [];
  for (const kw of asArray(run?.keywords)) {
    const s = typeof kw === "string" ? text(kw) : text(kw?.keyword ?? kw?.name);
    if (s && !out.includes(s)) out.push(s);
  }
  for (const detail of asArray(run?.details)) {
    const s = text(detail?.keyword);
    if (s && !out.includes(s)) out.push(s);
  }
  if (!out.length) {
    const summary = text(run?.summary);
    const match = summary.match(/(?:单词采集|快采)「([^」]+)」/) || summary.match(/关键词「([^」]+)」/);
    const fallback = text(match?.[1]);
    if (fallback) out.push(fallback);
  }
  return out;
}

function runEarlyStopList(run) {
  const out = [];
  const seen = new Set();
  for (const detail of asArray(run?.details)) {
    if (!(detail?.early_stopped === true || detail?.earlyStopped === true)) continue;
    const keyword = text(detail?.keyword);
    if (!keyword || seen.has(keyword)) continue;
    seen.add(keyword);
    out.push({
      keyword,
      scanned: numOr(detail?.early_stop_scanned ?? detail?.earlyStopScanned ?? detail?.scanned, 0),
      knownStreak: numOr(detail?.early_stop_known_streak ?? detail?.earlyStopKnownStreak, 0),
      threshold: numOr(detail?.early_stop_threshold ?? detail?.earlyStopThreshold, 0),
    });
  }
  return out;
}

function isSkippedJob(job) {
  if (!job) return false;
  const filterStatus = text(job.filter_status).toUpperCase();
  const status = text(job.status).toUpperCase();
  const zone = text(job.zone).toUpperCase();
  return filterStatus === "FILTERED" || status === "SKIP" || zone === "SKIP" || job.blacklisted === true;
}

export function skipReasonOf(job) {
  const direct = displayReason(job?.filter_reason);
  if (direct) return direct;
  if (job?.blacklisted) return "命中企业黑名单";
  const filterStatus = text(job?.filter_status).toUpperCase();
  const status = text(job?.status).toUpperCase();
  const zone = text(job?.zone).toUpperCase();
  if (filterStatus === "FILTERED") return "自动过滤";
  if (status === "SKIP" || zone === "SKIP") return displayReason(job?.notes) || "已拦截";
  return "";
}

function logMatchesJob(log, jobId) {
  if (!log || log.job_id === null || log.job_id === undefined || jobId === null || jobId === undefined) return false;
  return String(log.job_id) === String(jobId);
}

function isRealSentLog(log) {
  // Follow-ups, manual status updates and handoffs can also contain draft text.
  if (!GREETING_LOG_ACTIONS.has(text(log?.action).toUpperCase())) return false;
  if (log.text_sent !== true) return false;
  const status = text(log?.status).toUpperCase();
  if (REAL_SENT_LOG_STATUSES.has(status)) return true;
  if (NON_SENT_LOG_STATUSES.has(status)) return false;
  return false;
}

function isPartialDeliveryLog(log) {
  if (!log || !GREETING_LOG_ACTIONS.has(text(log?.action).toUpperCase())) return false;
  if (isRealSentLog(log)) return false;
  const status = text(log?.status).toUpperCase();
  if (["DRAFT", "PREPARED", "SKIPPED"].includes(status)) return false;
  const imageStatus = text(log?.image_status).toUpperCase();
  const imageSent = log?.image_sent === true || imageStatus === "SENT";
  const textSent = log?.text_sent === true && REAL_SENT_LOG_STATUSES.has(status);
  if (imageSent && !textSent) return true;
  if (imageStatus === "UNKNOWN" && !textSent) return true;
  return false;
}

function pickSentLog(job, logs) {
  const rows = asArray(logs).filter((log) => logMatchesJob(log, job?.id) && text(log?.greeting_text) && isRealSentLog(log));
  rows.sort((a, b) => {
    const ta = parseTimeMs(a?.created_at);
    const tb = parseTimeMs(b?.created_at);
    return (ta || Infinity) - (tb || Infinity) || (numOr(a?.id, 0) - numOr(b?.id, 0));
  });
  return rows[0] || null;
}

function pickPartialLog(job, logs) {
  const rows = asArray(logs).filter((log) => logMatchesJob(log, job?.id) && isPartialDeliveryLog(log));
  rows.sort((a, b) => {
    const ta = parseTimeMs(a?.created_at);
    const tb = parseTimeMs(b?.created_at);
    return (tb || 0) - (ta || 0) || (numOr(b?.id, 0) - numOr(a?.id, 0));
  });
  return rows[0] || null;
}

export function resolveJobGreeting(job, logs) {
  if (isSkippedJob(job)) {
    return { state: "skipped", text: "", time: "", rawTime: "", source: "", logId: null, action: "", status: "" };
  }
  const sent = pickSentLog(job, logs);
  if (sent) {
    return {
      state: "sent",
      text: text(sent.greeting_text),
      time: text(sent.created_at),
      rawTime: "",
      source: "delivery_logs",
      logId: sent.id ?? null,
      action: text(sent.action),
      status: text(sent.status),
    };
  }
  const partial = pickPartialLog(job, logs);
  if (partial) {
    return {
      state: "partial",
      text: "",
      time: text(partial.created_at),
      rawTime: "",
      source: "delivery_logs",
      logId: partial.id ?? null,
      action: text(partial.action),
      status: text(partial.status),
      imageSent: partial.image_sent === true || text(partial.image_status).toUpperCase() === "SENT",
      imageStatus: text(partial.image_status).toUpperCase(),
      reason: text(partial.reason || partial.detail),
    };
  }
  const matchingLogs = asArray(logs).filter((log) => logMatchesJob(log, job?.id) && !isRealSentLog(log));
  const receiptLog = matchingLogs.find((log) => RECEIPT_PENDING_STATUSES.has(text(log?.status).toUpperCase()))
    || matchingLogs.find((log) => text(log?.greeting_text))
    || matchingLogs[0]
    || null;
  return {
    state: "pending",
    text: "",
    time: "",
    rawTime: "",
    source: receiptLog ? "delivery_logs" : "",
    logId: receiptLog?.id ?? null,
    action: text(receiptLog?.action),
    status: text(receiptLog?.status),
    reason: text(receiptLog?.reason || receiptLog?.detail),
  };
}

function buildJobView(job, logs, outcome = null) {
  let skipped = isSkippedJob(job);
  let skipReason = skipped ? skipReasonOf(job) : "";
  const outcomeKindValue = outcomeKind(outcome);
  if (!skipped && outcomeKindValue === "skipped") {
    skipped = true;
    skipReason = displayReason(outcome?.filter_reason ?? outcome?.filterReason) || outcomeReasonText(outcome) || "初筛规则过滤";
  }
  let greeting = skipped
    ? { state: "skipped", text: "", time: "", rawTime: "", source: "", logId: null, action: "", status: "" }
    : resolveJobGreeting(job, logs);
  if (!skipped && outcomeKindValue === "sent" && greeting.state !== "sent") {
    greeting = {
      state: "sent",
      text: text(outcome?.greeting_text ?? outcome?.greetingText),
      time: text(outcome?.created_at ?? outcome?.createdAt ?? job?.created_at),
      rawTime: "",
      source: "outcome_record",
      logId: null,
      action: "",
      status: "SENT",
    };
  }
  const statusRaw = text(job?.status) || "NEW";
  const statusUpper = statusRaw.toUpperCase();
  const keyword = text(job?.matched_query) || "未知来源";
  const chatList = Array.isArray(job?.["chat_" + "messages"]) ? job["chat_" + "messages"] : [];
  const chatCount = chatList.length;
  const contacted = !skipped && (CONTACTED_STATUSES.has(statusUpper) || greeting.state === "sent" || chatCount > 0);
  return {
    id: job?.id,
    company: text(job?.company_name) || "（未填写公司）",
    title: text(job?.job_title) || "（未填写岗位）",
    city: text(job?.city),
    salary: text(job?.salary_range),
    platform: text(job?.platform) || "boss",
    keyword,
    createdAt: text(job?.created_at || job?.updated_at),
    statusRaw,
    statusUpper,
    isSkipped: skipped,
    skipReason,
    contacted,
    hasChat: !skipped && (contacted || greeting.state === "sent" || greeting.state === "partial" || chatCount > 0),
    greeting,
    patrolOutcome: outcome || null,
    bucket: skipped ? "skipped" : "",
    notSentReason: "",
    notSentReasonKey: "",
    receiptReason: "",
  };
}

function compareJobs(a, b) {
  const ta = parseTimeMs(a?.created_at || a?.updated_at);
  const tb = parseTimeMs(b?.created_at || b?.updated_at);
  return ((Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0))
    || (numOr(b?.id, 0) - numOr(a?.id, 0));
}

function assignJobToRun(job, runs) {
  const jobMs = parseTimeMs(job?.created_at || job?.updated_at);
  if (!Number.isFinite(jobMs)) return null;
  const jobKeyword = text(job?.matched_query).toLowerCase();
  let best = null;
  let bestScore = -Infinity;
  for (const run of runs) {
    if (!run._range || jobMs < run._range.start || jobMs > run._range.end) continue;
    const kwHit = Boolean(jobKeyword) && run._keywords.some((kw) => kw.toLowerCase() === jobKeyword);
    if (run.mode === "SINGLE" && run._keywords.length && jobKeyword && !kwHit) continue;
    const score = (kwHit ? 1e15 : 0) + run._startMs;
    if (score > bestScore) {
      best = run;
      bestScore = score;
    }
  }
  return best;
}

// A batch summary that explicitly records zero actual greetings and stopped on
// invalid JSON at the script's final output line is not evidence of a pending
// write-back: no send record exists at all. Never infer this from job status.
function autoGreetStopContext(run) {
  const summary = text(run?.summary);
  if (!summary) return null;
  const zeroSent = /(?:^|[·\s])实际招呼\s*0(?=$|[\s·,，;；])/.test(summary);
  const invalidJsonStop = /(?:脚本)?末行不是有效\s*JSON|末行无效\s*JSON/i.test(summary);
  if (!zeroSent || !invalidJsonStop) return null;
  const reasonMatch = summary.match(/零发送原因[:：]\s*([^·]+)/);
  return { reason: text(reasonMatch?.[1]) || summary };
}

function zeroSendReasonText(summary) {
  const raw = text(summary);
  if (!raw) return "";
  const match = raw.match(/零发送原因[:：]\s*([\s\S]*?)(?=\s*·\s*(?:实际浏览|跳过 已存|提前停止原因)|$)/);
  return text(match?.[1]);
}

// Explicit per-job skip lines emitted by this round's auto-greet log, e.g.
// "跳过岗位 3600：同公司已有历史投递/沟通记录：某公司". Only trust an
// explicit job id + reason in this round's zero-send summary; never infer
// skips from missing records or unknown receipts.
function autoGreetExplicitSkips(run) {
  const summary = text(run?.summary);
  if (!summary) return new Map();
  const zeroSent = /(?:^|[·\s])实际招呼\s*0(?=$|[\s·,，;；])/.test(summary);
  if (!zeroSent) return new Map();
  const reasonText = zeroSendReasonText(summary);
  if (!reasonText) return new Map();
  const skips = new Map();
  for (const line of reasonText.split(/\r?\n/)) {
    const match = line.trim().match(/^跳过岗位\s+(\d+)\s*[：:]\s*(.+)$/);
    if (!match) continue;
    const reason = text(match[2]);
    if (reason) skips.set(match[1], reason);
  }
  return skips;
}

function applyAutoGreetExplicitSkips(views, logs, skips) {
  if (!skips || !skips.size) return;
  for (const view of views) {
    if (view.isSkipped || view.greeting.state !== "pending" || outcomeKind(view.patrolOutcome) || view.statusUpper === "PREPARED") continue;
    const reason = skips.get(String(view.id));
    if (!reason) continue;
    if (view.contacted || view.hasChat) continue;
    // Any delivery log row is an existing receipt (PENDING/UNKNOWN/etc.) and
    // must keep its verification semantics instead of being labeled skipped.
    if (asArray(logs).some((log) => logMatchesJob(log, view.id))) continue;
    view.isSkipped = true;
    view.skipReason = reason;
    view.contacted = false;
    view.hasChat = false;
    view.greeting = {
      state: "skipped",
      text: "",
      time: "",
      rawTime: "",
      source: "",
      logId: null,
      action: "",
      status: "",
    };
  }
}

function applyAutoGreetStopContext(views, logs, context) {
  if (!context) return;
  for (const view of views) {
    if (view.isSkipped || view.greeting.state !== "pending" || outcomeKind(view.patrolOutcome) || view.statusUpper === "PREPARED") continue;
    if (view.greeting.logId !== null && view.greeting.logId !== undefined) continue;
    // Any delivery log row (PENDING/UNKNOWN/DRAFT/FAILED...) is a receipt that
    // still needs verification and must keep the existing pending semantics.
    if (asArray(logs).some((log) => logMatchesJob(log, view.id))) continue;
    view.greeting = {
      ...view.greeting,
      state: "unconfirmed",
      reason: context.reason,
      noSendRecord: true,
    };
  }
}

function extractZeroSendReason(summary) {
  const raw = text(summary);
  const match = raw.match(/零发送原因[:：]\s*([\s\S]*?)(?=\s*·\s*(?:实际浏览|跳过 已存|提前停止原因)|$)/);
  return text(match?.[1]);
}

function deriveNotSentReason(view, run) {
  const summary = text(run?.summary);
  const zeroRaw = extractZeroSendReason(summary);
  const zero = zeroRaw.replace(/跳过岗位\s+\d+\s*[：:][^\n·]+/g, " ");
  const outcome = view?.patrolOutcome;
  const outcomeCode = outcomeStatusText(outcome);
  const hay = [
    zero,
    text(view?.greeting?.reason),
    outcomeCode,
    outcomeReasonText(outcome),
  ].join(" ");
  const runMode = text(run?.mode) || "PATROL";
  if (/未开启本站自动首招呼|未开启自动|仅巡检未开启/.test(summary)) {
    return { key: "patrolReview.reason.patrolOnly", zh: "本轮仅巡检未开启自动打招呼" };
  }
  if (/熔断|BREAKER/i.test(hay)) {
    return { key: "patrolReview.reason.breaker", zh: "平台熔断暂停发送" };
  }
  if (/同公司|已有历史|防重|已沟通|重复|ALREADY|DUPLICATE|COMPANY_DEDUP/i.test(hay)) {
    return { key: "patrolReview.reason.duplicate", zh: "该公司近期已沟通，防重未发" };
  }
  if (/上限|LIMIT|NOT_SELECTED_CAP/i.test(hay)) {
    return { key: "patrolReview.reason.limit", zh: "本轮自动打招呼已达发送上限，该岗位保留在岗位池未发送" };
  }
  if (/验证|风控|登录|AUTH|VERIFY|CAPTCHA/i.test(hay)) {
    return { key: "patrolReview.reason.verify", zh: "平台需要安全验证，已暂停发送" };
  }
  if (/解析失败|脚本.*失败|输出.*异常|超时|TIMEOUT|PARSE/i.test(hay)) {
    return { key: "patrolReview.reason.scriptError", zh: "平台页面响应异常，已暂停自动打招呼，岗位保留在岗位池" };
  }
  if (/停止|取消|STOP|CANCEL/i.test(hay)) {
    return { key: "patrolReview.reason.stopped", zh: "本轮任务已手动停止，该岗位未发送" };
  }
  if (/没有新插入岗位|未进入|NO_NEW|PATROL_ONLY/i.test(hay)) {
    return { key: "patrolReview.reason.patrolOnly", zh: "本轮仅巡检未开启自动打招呼" };
  }
  if (/DRAFT_FAILED|草稿|draft/i.test(hay) || text(view?.greeting?.status).toUpperCase() === "DRAFT") {
    return { key: "patrolReview.reason.draft", zh: "首招呼草稿未发送，岗位保留在岗位池" };
  }
  if (runMode === "DAY" || !run) {
    return { key: "patrolReview.reason.archive", zh: "历史归档批次未触发自动打招呼" };
  }
  if (/仅巡检/.test(summary)) {
    return { key: "patrolReview.reason.patrolOnly", zh: "本轮仅巡检未开启自动打招呼" };
  }
  return { key: "patrolReview.reason.generic", zh: "没有找到发送记录，具体原因未知" };
}

function finalizeBatchViews(views, run) {
  for (const view of views) {
    finalizeOneView(view, run);
    view.category = view.bucket;
  }
}

function finalizeOneView(view, run) {
  if (view.isSkipped) {
    view.bucket = "skipped";
    view.notSentReason = "";
    view.notSentReasonKey = "";
    view.receiptReason = "";
    return;
  }
  const g = view.greeting;
  const outcome = view.patrolOutcome;
  const outcomeK = outcomeKind(outcome);
  const outcomeReason = outcomeReasonText(outcome);
  if (outcomeK === "receipt_pending") {
    view.bucket = "receipt_pending";
    view.receiptReason = outcomeReason || displayReason(g.reason);
    return;
  }
  if (g.state === "sent" || outcomeK === "sent") {
    view.bucket = "sent";
    return;
  }
  if (g.state === "partial") {
    view.bucket = "receipt_pending";
    view.receiptReason = outcomeReason || displayReason(g.reason);
    return;
  }
  const logStatus = text(g.status).toUpperCase();
  const receiptPending = RECEIPT_PENDING_STATUSES.has(logStatus)
    || view.statusUpper === "PREPARED";
  if (receiptPending) {
    view.bucket = "receipt_pending";
    view.receiptReason = outcomeReason || displayReason(g.reason);
    return;
  }
  view.bucket = "not_sent";
  const explicitReason = outcomeReason || displayReason(g.reason);
  if (explicitReason && !/^[A-Z_]+$/.test(explicitReason)) {
    view.notSentReason = explicitReason;
    view.notSentReasonKey = "";
  } else {
    const derived = deriveNotSentReason(view, run);
    view.notSentReason = derived.zh;
    view.notSentReasonKey = derived.key;
  }
}

function makeBatch({
  id, run, runId, runDate, mode, status, summary, started_at, finished_at, startMs,
  keywords, earlyStops, plannedQuota, scanned, newCount, kept, filtered, views,
}) {
  const total = views.length;
  const skipped = views.filter((v) => v.isSkipped).length;
  const contacted = views.filter((v) => !v.isSkipped && v.contacted).length;
  const greetingSynced = views.filter(v => v.bucket === "sent").length;
  const greetingPartial = views.filter((v) => v.greeting.state === "partial").length;
  const greetingPending = views.filter((v) => v.greeting.state === "pending").length;
  const greetingUnconfirmed = views.filter((v) => v.greeting.state === "unconfirmed").length;
  const sentCount = views.filter((v) => v.bucket === "sent").length;
  const notSentCount = views.filter((v) => v.bucket === "not_sent").length;
  const receiptPendingCount = views.filter((v) => v.bucket === "receipt_pending").length;
  const skippedCount = views.filter((v) => v.bucket === "skipped").length;
  const reasonCounts = {};
  const notSentReasonCounts = {};
  views.forEach((v) => {
    if (v.bucket === "skipped") {
      const key = v.skipReason || "未说明原因";
      reasonCounts[key] = (reasonCounts[key] || 0) + 1;
    } else if (v.bucket === "not_sent") {
      const key = v.notSentReason || "未说明原因";
      notSentReasonCounts[key] = (notSentReasonCounts[key] || 0) + 1;
    }
  });
  const platforms = unique(views.map((v) => v.platform).filter(Boolean));
  const resolvedStart = started_at ?? text(run?.started_at);
  const resolvedEnd = finished_at ?? text(run?.finished_at);
  const resolvedDate = runDate || text(run?.run_date) || dayKeyOf(resolvedStart);
  const parsedStart = parseTimeMs(resolvedStart);
  const sortMs = Number.isFinite(startMs) ? startMs : (Number.isFinite(parsedStart) ? parsedStart : (parseTimeMs(resolvedDate) || 0));
  const defaultKept = views.filter((v) => !v.isSkipped).length;
  return {
    id,
    runId: runId ?? null,
    run_date: resolvedDate,
    mode: mode || text(run?.mode) || "PATROL",
    status: status || text(run?.status) || "OK",
    summary: summary ?? text(run?.summary),
    started_at: resolvedStart,
    finished_at: resolvedEnd,
    startMs: sortMs,
    keywords: keywords || [],
    earlyStops: asArray(earlyStops),
    plannedQuota: numOr(plannedQuota ?? run?.planned_quota, 0),
    scanned: numOr(scanned ?? run?.scanned_count, total),
    newCount: numOr(newCount ?? run?.new_count, total),
    kept: numOr(kept ?? run?.kept_count, defaultKept),
    filtered: numOr(filtered ?? run?.filtered_count, skipped),
    total,
    contacted,
    skipped,
    skippedCount,
    sentCount,
    notSentCount,
    receiptPendingCount,
    sent: sentCount,
    notSent: notSentCount,
    receiptPending: receiptPendingCount,
    greetingSynced,
    greetingPartial,
    greetingPending,
    greetingUnconfirmed,
    reasonCounts,
    notSentReasonCounts,
    platforms,
    jobs: views,
    jobIds: views.map((v) => v.id),
  };
}

export function buildPatrolReviewModel(input = {}) {
  const jobs = asArray(input.jobs).filter((job) => job && job.id !== null && job.id !== undefined && text(job.filter_status).toUpperCase() !== "CHAT_ONLY");
  const logs = asArray(input.logs ?? input["delivery_" + "logs"]);
  const outcomeMaps = collectPatrolOutcomes(input);
  const runs = asArray(input.patrol_runs).map((run, index) => {
    const range = runTimeRange(run);
    const startMs = parseTimeMs(run?.started_at);
    const fallbackStart = Number.isFinite(startMs)
      ? startMs
      : (Number.isFinite(parseTimeMs(run?.finished_at)) ? parseTimeMs(run.finished_at) : (parseTimeMs(run?.run_date) || 0));
    return {
      ...run,
      _idx: index,
      _keywords: runKeywordList(run),
      _earlyStops: runEarlyStopList(run),
      _range: range,
      _startMs: fallbackStart,
    };
  });
  const runsSorted = [...runs].sort((a, b) => (b._startMs - a._startMs) || (numOr(b.id, 0) - numOr(a.id, 0)));
  const byRun = new Map(runs.map((run) => [run, []]));
  const leftovers = [];
  for (const job of jobs) {
    const hit = assignJobToRun(job, runsSorted);
    if (hit) byRun.get(hit).push(job);
    else leftovers.push(job);
  }

  const batches = [];
  for (const run of runsSorted) {
    const batchJobs = byRun.get(run).slice().sort(compareJobs);
    const views = batchJobs.map((job) => buildJobView(job, logs, outcomeForJob(outcomeMaps, run.id, job.id)));
    applyAutoGreetExplicitSkips(views, logs, autoGreetExplicitSkips(run));
    applyAutoGreetStopContext(views, logs, autoGreetStopContext(run));
    finalizeBatchViews(views, run);
    batches.push(makeBatch({
      id: `run-${run.id ?? run._idx}`,
      run,
      runId: run.id ?? null,
      runDate: text(run.run_date),
      mode: text(run.mode) || "PATROL",
      status: text(run.status) || "OK",
      summary: text(run.summary),
      started_at: text(run.started_at),
      finished_at: text(run.finished_at),
      startMs: run._startMs,
      keywords: run._keywords,
      earlyStops: run._earlyStops,
      plannedQuota: run.planned_quota,
      scanned: run.scanned_count,
      newCount: run.new_count,
      kept: run.kept_count,
      filtered: run.filtered_count,
      views,
    }));
  }

  const leftoverByDay = new Map();
  for (const job of leftovers) {
    const day = dayKeyOf(job.created_at || job.updated_at) || "unknown";
    if (!leftoverByDay.has(day)) leftoverByDay.set(day, []);
    leftoverByDay.get(day).push(job);
  }
  for (const [day, list] of [...leftoverByDay.entries()].sort((a, b) => b[0].localeCompare(a[0]))) {
    const batchJobs = list.slice().sort(compareJobs);
    const views = batchJobs.map((job) => buildJobView(job, logs, outcomeForJob(outcomeMaps, null, job.id)));
    finalizeBatchViews(views, null);
    const keywords = unique(views.map((v) => v.keyword).filter((kw) => kw && kw !== "未知来源"));
    batches.push(makeBatch({
      id: `day-${day}`,
      run: null,
      runId: null,
      runDate: day,
      mode: "DAY",
      status: "ARCHIVED",
      summary: "",
      started_at: "",
      finished_at: "",
      startMs: parseTimeMs(day) || 0,
      keywords,
      plannedQuota: 0,
      scanned: views.length,
      newCount: views.length,
      kept: views.filter((v) => !v.isSkipped).length,
      filtered: views.filter((v) => v.isSkipped).length,
      views,
    }));
  }

  batches.sort((a, b) => (b.startMs - a.startMs)
    || String(b.run_date).localeCompare(String(a.run_date))
    || String(b.id).localeCompare(String(a.id)));
  return { batches };
}

export function filterPatrolReviewBatches(batches, activeDate) {
  const list = asArray(batches);
  if (!activeDate || activeDate === "ALL") return list;
  return list.filter((batch) => batch.run_date === activeDate
    || asArray(batch.jobs).some((job) => text(job.createdAt).slice(0, 10) === activeDate));
}

export function filterBatchJobs(batch, view = {}) {
  const status = view.status || "all";
  const tokens = text(view.search).toLowerCase().split(/\s+/).filter(Boolean);
  return asArray(batch?.jobs).filter((job) => {
    if (status === "skipped" && job.bucket !== "skipped" && !job.isSkipped) return false;
    if ((status === "sent" || status === "contacted") && job.bucket !== "sent") return false;
    if (status === "not_sent" && job.bucket !== "not_sent") return false;
    if ((status === "receipt_pending" || status === "partial") && job.bucket !== "receipt_pending") return false;
    if (status === "pending" && job.greeting.state !== "pending") return false;
    if (status === "unconfirmed" && (job.bucket !== "not_sent" || job.greeting.state !== "unconfirmed")) return false;
    if (tokens.length) {
      const haystack = `${job.company} ${job.title} ${job.keyword} ${job.skipReason} ${job.platform} ${job.notSentReason || ""} ${job.receiptReason || ""} ${job.greeting.reason || ""}`.toLowerCase();
      if (!tokens.every((tok) => haystack.includes(tok))) return false;
    }
    return true;
  });
}

function defaultEsc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fallbackClock(value) {
  const raw = text(value);
  if (!raw) return "";
  const ms = parseTimeMs(raw);
  if (!Number.isFinite(ms)) return raw.slice(11, 16) || raw;
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function fallbackDayClock(value) {
  const raw = text(value);
  if (!raw) return "";
  const ms = parseTimeMs(raw);
  if (!Number.isFinite(ms)) return raw.slice(5, 16) || raw;
  const d = new Date(ms);
  return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${fallbackClock(raw)}`;
}

function batchDateTitle(batch, t) {
  const date = text(batch.run_date);
  const m = date.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const dateLabel = m ? t("patrolReview.monthDay", `${Number(m[2])}月${Number(m[3])}日`, { m: Number(m[2]), d: Number(m[3]) }) : (date || "—");
  const clock = fallbackClock(batch.started_at);
  const modeLabel = batch.mode === "SINGLE"
    ? t("funnel.runs.modeSingle", "单词快采")
    : batch.mode === "DAY"
      ? t("patrolReview.modeDay", "日期归档")
      : t("funnel.runs.modeDaily", "每日巡检");
  return `${dateLabel}${clock ? ` ${clock}` : ""} · ${modeLabel}`;
}

function batchTabLabel(batch) {
  const date = text(batch.run_date);
  const clock = fallbackClock(batch.started_at);
  const shortDate = date.length >= 10 ? date.slice(5) : (date || "—");
  const mode = batch.mode === "SINGLE" ? "快采" : batch.mode === "DAY" ? "归档" : "巡检";
  return `${shortDate}${clock ? ` ${clock}` : ""} · ${mode}`;
}

function statusClassOf(job) {
  if (job.bucket === "skipped" || job.isSkipped) return "is-skipped";
  if (job.bucket === "sent") return "is-contacted";
  if (job.bucket === "receipt_pending") return "is-prepared";
  if (job.bucket === "not_sent") return "is-new";
  return "is-new";
}

function localizedNotSentReason(job, t) {
  const key = job.notSentReasonKey;
  if (!key) return job.notSentReason || "";
  switch (key) {
    case "patrolReview.reason.breaker": return t("patrolReview.reason.breaker", "平台熔断暂停发送");
    case "patrolReview.reason.duplicate": return t("patrolReview.reason.duplicate", "该公司近期已沟通，防重未发");
    case "patrolReview.reason.limit": return t("patrolReview.reason.limit", "本轮自动打招呼已达发送上限，该岗位保留在岗位池未发送");
    case "patrolReview.reason.verify": return t("patrolReview.reason.verify", "平台需要安全验证，已暂停发送");
    case "patrolReview.reason.stopped": return t("patrolReview.reason.stopped", "本轮任务已手动停止，该岗位未发送");
    case "patrolReview.reason.noNew": return t("patrolReview.reason.noNew", "本轮没有新插入岗位，未进入自动打招呼");
    case "patrolReview.reason.draft": return t("patrolReview.reason.draft", "首招呼草稿未发送，岗位保留在岗位池");
    case "patrolReview.reason.archive": return t("patrolReview.reason.archive", "历史归档批次未触发自动打招呼");
    case "patrolReview.reason.patrolOnly": return t("patrolReview.reason.patrolOnly", "本轮仅巡检未开启自动打招呼");
    default: return t("patrolReview.reason.generic", "没有找到发送记录，具体原因未知");
  }
}

function greetingExpandHtml(job, helpers) {
  const { esc, t, fmtTime } = helpers;
  if (job.bucket === "skipped" || job.isSkipped) {
    return `<div class="pr-expand">
      <div class="pr-greet-panel is-skip">
        <div class="pr-greet-head">
          <span class="pr-greet-badge is-skip">${esc(t("patrolReview.bucket.skipped", "已跳过"))}</span>
          <span class="pr-greet-meta">${esc(job.createdAt ? fmtTime(job.createdAt) : "")}</span>
        </div>
        <div class="pr-skip-box">
          <strong>${esc(t("patrolReview.skipReason", "跳过原因"))}</strong>
          <p>${esc(job.skipReason || t("patrolReview.skipReasonEmpty", "未提供具体原因"))}</p>
        </div>
      </div>
    </div>`;
  }
  const g = job.greeting;
  if (job.bucket === "sent") {
    const timeText = g.time ? fmtTime(g.time) : (job.createdAt ? fmtTime(job.createdAt) : "");
    const charCount = Array.from(g.text || "").length;
    const meta = [
      timeText,
      charCount ? t("patrolReview.charCount", `${charCount} 字`, { n: charCount }) : "",
    ].filter(Boolean).join(" · ");
    const textHtml = g.text
      ? `<blockquote class="pr-greet-text">${esc(g.text)}</blockquote>`
      : `<div class="pr-pending-box"><p>${esc(t("patrolReview.sentNoText", "平台已记录发送成功，未返回可展示的招呼原文。"))}</p></div>`;
    return `<div class="pr-expand">
      <div class="pr-greet-panel">
        <div class="pr-greet-head">
          <span class="pr-greet-badge is-sent">${esc(t("patrolReview.bucket.sent", "已发送"))}</span>
          <span class="pr-greet-meta">${esc(meta)}</span>
        </div>
        ${textHtml}
      </div>
    </div>`;
  }
  if (job.bucket === "receipt_pending" || g.state === "partial") {
    const title = g.state === "partial" && g.imageSent
      ? t("patrolReview.partialBoxTitle", "图片简历已送达，文字首招呼未确认")
      : "";
    const reasonLine = job.receiptReason && !/未收到.*回执|未自动补发/.test(job.receiptReason)
      ? `<p class="pr-receipt-detail">${esc(t("patrolReview.receiptDetail", "平台记录：{detail}", { detail: job.receiptReason }))}</p>`
      : "";
    return `<div class="pr-expand">
      <div class="pr-greet-panel is-pending">
        <div class="pr-pending-box">
          ${title ? `<strong>${esc(title)}</strong>` : ""}
          <p>${esc(t("patrolReview.receiptPendingNote", RECEIPT_PENDING_NOTE_ZH))}</p>
          ${reasonLine}
        </div>
      </div>
    </div>`;
  }
  const reason = job.notSentReason
    ? localizedNotSentReason(job, t)
    : t("patrolReview.reason.generic", "没有找到发送记录，具体原因未知");
  return `<div class="pr-expand">
    <div class="pr-greet-panel is-not-sent">
      <div class="pr-pending-box">
        <strong>${esc(t("patrolReview.notSentReason", "未发送原因"))}</strong>
        <p>${esc(reason)}</p>
      </div>
    </div>
  </div>`;
}

function jobRowHtml(job, batch, expandedId, helpers) {
  const { esc, t, platformBadgeHtml, fmtDayClock, kwDisplayName } = helpers;
  const expanded = String(expandedId ?? "") === String(job.id);
  const cls = statusClassOf(job);
  const bucket = job.bucket || (job.isSkipped ? "skipped" : job.greeting.state === "sent" ? "sent" : "not_sent");
  const statusText = bucket === "skipped"
    ? t("patrolReview.bucket.skipped", "已跳过")
    : bucket === "sent"
      ? t("patrolReview.bucket.sent", "已发送")
      : bucket === "receipt_pending"
        ? t("patrolReview.bucket.receiptPending", "回执待核实")
        : t("patrolReview.bucket.notSent", "未发送");
  const keywordText = job.keyword === "未知来源" && kwDisplayName ? kwDisplayName(job.keyword) : job.keyword;
  const subParts = [job.title, job.city, job.salary].filter(Boolean);
  let stateSub = "";
  if (bucket === "skipped") {
    stateSub = `<div class="pr-state-sub is-reason" title="${esc(job.skipReason)}">${esc(job.skipReason || t("patrolReview.skipReasonEmpty", "未提供具体原因"))}</div>`;
  } else if (bucket === "sent") {
    const greetTime = job.greeting.time ? fmtDayClock(job.greeting.time) : "";
    stateSub = `<div class="pr-state-sub is-sent">${esc(greetTime ? t("patrolReview.sentAt", `发送成功 · ${greetTime}`, { time: greetTime }) : t("patrolReview.bucket.sent", "已发送"))}</div>`;
  } else if (bucket === "receipt_pending") {
    stateSub = `<div class="pr-state-sub is-pending">${esc(t("patrolReview.greetReceiptPending", "回执待核实，请打开原页核对"))}</div>`;
  } else {
    const reason = job.notSentReason ? localizedNotSentReason(job, t) : "";
    if (!expanded && reason) stateSub = `<div class="pr-state-sub is-reason">${esc(reason)}</div>`;
  }
  const toggleLabel = bucket === "skipped"
    ? t("patrolReview.skipDetail", "跳过详情")
    : bucket === "sent"
      ? t("patrolReview.greetingOriginal", "首招呼原文")
      : bucket === "receipt_pending"
        ? t("patrolReview.receiptDetailToggle", "回执详情")
        : t("patrolReview.notSentDetail", "未发送原因");
  const chatBtn = job.hasChat
    ? `<button type="button" class="pr-btn pr-btn-outline" data-pr-open-job="${esc(job.id)}" data-pr-batch-id="${esc(batch.id)}" aria-label="${esc(t("patrolReview.openJobChatAria", `查看 ${job.company} 的沟通会话`, { company: job.company }))}">${esc(t("patrolReview.openJobChat", "看沟通 →"))}</button>`
    : "";
  const greetingTextLine = bucket === "sent" && job.greeting.text
    ? `<div class="pr-subline pr-first-text" title="${esc(job.greeting.text)}">我 · ${esc(job.greeting.text)}</div>`
    : "";
  return `<article class="pr-job ${expanded ? "is-open" : ""}" role="listitem" data-pr-job="${esc(job.id)}">
    <div class="pr-job-line">
      <div class="pr-job-main">
        <div class="pr-company-line">
          <strong class="pr-company" title="${esc(job.company)}">${esc(job.company)}</strong>
          <span class="pr-kw">${esc(keywordText)}</span>
        </div>
        <div class="pr-subline" title="${esc(subParts.join(" · "))}">
          ${esc(subParts.join(" · ") || "—")}
        </div>
        ${greetingTextLine}
      </div>
      <div class="pr-platform">${platformBadgeHtml ? platformBadgeHtml(job.platform) : esc(job.platform)}</div>
      <div class="pr-time" title="${esc(job.createdAt)}">${esc(job.createdAt ? fmtDayClock(job.createdAt) : "—")}</div>
      <div class="pr-state">
        <span class="pr-status ${cls}">${esc(statusText)}</span>
        ${stateSub}
      </div>
      <div class="pr-actions">
        <button type="button" class="pr-btn pr-btn-ghost" data-pr-toggle-greeting="${esc(job.id)}" aria-expanded="${expanded}">${esc(toggleLabel)} <span class="pr-caret" aria-hidden="true">▾</span></button>
        ${chatBtn}
      </div>
    </div>
    ${expanded ? greetingExpandHtml(job, helpers) : ""}
  </article>`;
}

function emptyStateHtml(message, hint) {
  return `<div class="pr-empty">
    <strong>${defaultEsc(message)}</strong>
    ${hint ? `<p>${defaultEsc(hint)}</p>` : ""}
  </div>`;
}

function isAutoGreetBatch(batch) {
  if (!batch) return false;
  const summary = text(batch.summary);
  if (/未开启本站自动首招呼/.test(summary)) return false;
  if (batch.mode === "DAY") return false;
  if (batch.sentCount || batch.receiptPendingCount) return true;
  if (/实际招呼\s*[1-9]\d*/.test(summary)) return true;
  return false;
}

export function renderPatrolReviewHtml(model, view = {}, helpers = {}) {
  const esc = helpers.esc || defaultEsc;
  const t = helpers.t || ((_key, zh) => zh);
  const statusLabel = helpers.statusLabel || ((status) => status || "");
  const platformBadgeHtml = helpers.platformBadgeHtml || ((platform) => `<span class="pr-plat">${esc(platform || "boss")}</span>`);
  const fmtTime = helpers.fmtTime || ((value) => text(value));
  const fmtDayClock = helpers.fmtDayClock || fallbackDayClock;
  const kwDisplayName = helpers.kwDisplayName || ((kw) => kw);
  const h = { esc, t, statusLabel, platformBadgeHtml, fmtTime, fmtDayClock, kwDisplayName };

  const allBatches = asArray(model?.batches);
  if (!allBatches.length) {
    return emptyStateHtml(
      t("patrolReview.emptyBatches", "当前日期暂无巡检批次"),
      t("patrolReview.emptyBatchesHint", "完成一次巡检或切换其他日期后，可在这里查看本批岗位明细与发送结果。")
    );
  }

  const greetFilter = view.greetFilter || "all";
  const batches = allBatches.filter((b) => {
    if (greetFilter === "greet") return isAutoGreetBatch(b);
    if (greetFilter === "patrol") return !isAutoGreetBatch(b);
    return true;
  });

  const greetModeFilterHtml = `<div class="pr-greet-filter" role="group" aria-label="${esc(t("patrolReview.greetFilterAria", "按打招呼模式筛选"))}">
    <button type="button" class="pr-greet-btn ${greetFilter === "all" ? "active" : ""}" data-pr-greet-filter="all">${esc(t("patrolReview.filterAll", "全部"))} <span>${allBatches.length}</span></button>
    <button type="button" class="pr-greet-btn ${greetFilter === "greet" ? "active" : ""}" data-pr-greet-filter="greet">${esc(t("patrolReview.greetEnabled", "自动打招呼"))}</button>
    <button type="button" class="pr-greet-btn ${greetFilter === "patrol" ? "active" : ""}" data-pr-greet-filter="patrol">${esc(t("patrolReview.patrolOnly", "仅巡检"))}</button>
  </div>`;

  const dateFilterBannerHtml = view.dateFilter && view.dateFilter !== "ALL"
    ? `<div class="pr-date-filter-chip">
        <span>${esc(view.dateFilter)}</span>
        <button type="button" class="pr-date-clear" data-pr-clear-date title="${esc(t("patrolReview.showAllDates", "查看全部日期"))}">${esc(t("patrolReview.showAllDatesShort", "看全部 ×"))}</button>
      </div>`
    : "";

  if (!batches.length) {
    return `<div class="pr-workspace">
      <aside class="pr-workspace-rail">
        <div class="pr-rail-head">${greetModeFilterHtml}${dateFilterBannerHtml}</div>
        <div class="pr-batch-tabs" role="tablist"></div>
      </aside>
      <div class="pr-workspace-detail">
        ${emptyStateHtml(
          t("patrolReview.emptyFilteredBatches", "该筛选下暂无巡检批次"),
          t("patrolReview.emptyFilteredBatchesHint", "可切换「全部」或清空日期筛选查看其他批次。")
        )}
      </div>
    </div>`;
  }

  let batch = view.activeBatch && batches.some((b) => b.id === view.activeBatch.id) ? view.activeBatch : batches[0];
  if (!batch) batch = batches[0];

  const tabsHtml = batches.map((b) => {
    const active = b.id === batch.id;
    const autoGreet = isAutoGreetBatch(b);
    const modeTag = b.mode === "SINGLE"
      ? t("funnel.runs.modeSingle", "快采")
      : b.mode === "DAY"
        ? t("patrolReview.modeDay", "归档")
        : t("funnel.runs.modeDaily", "巡检");
    const platText = b.platforms.length
      ? b.platforms.map((p) => (helpers.platformShortLabel ? helpers.platformShortLabel(p) : p)).join("/")
      : "";
    const kwPreview = b.keywords.slice(0, 3).map((kw) => `<span class="pr-rail-kw">${esc(kwDisplayName(kw))}</span>`).join("");
    return `<button type="button" role="tab" class="pr-batch-tab ${active ? "active" : ""}" data-pr-batch="${esc(b.id)}" aria-selected="${active}">
      <div class="pr-rail-top">
        <span class="pr-rail-title">${esc(batchTabLabel(b))}</span>
        <span class="pr-tab-count">${esc(b.total)}</span>
      </div>
      <div class="pr-rail-meta">
        <span class="pr-greet-tag ${autoGreet ? "is-on" : "is-off"}">${autoGreet ? "自动打招呼" : "仅巡检"}</span>
        <span class="pr-rail-nums" title="${esc(platText)}">留 <b>${esc(b.kept ?? b.total)}</b> · 发 <b class="${b.sentCount > 0 ? "is-green" : ""}">${esc(b.sentCount ?? 0)}</b></span>
      </div>
      ${kwPreview ? `<div class="pr-rail-kws">${kwPreview}</div>` : `<div class="pr-rail-sub">${esc(modeTag)}</div>`}
    </button>`;
  }).join("");

  const modeLabel = batch.mode === "SINGLE"
    ? t("funnel.runs.modeSingle", "单词快采")
    : batch.mode === "DAY"
      ? t("patrolReview.modeDay", "日期归档")
      : t("funnel.runs.modeDaily", "每日巡检");
  const statusText = batch.status === "OK"
    ? t("patrolReview.batchDone", "巡检完成")
    : batch.status === "VERIFICATION_REQUIRED"
      ? t("patrolReview.batchVerify", "需安全验证")
      : batch.status === "ARCHIVED"
        ? t("patrolReview.batchArchived", "日期归档")
        : batch.status || "—";
  const perKeyword = batch.keywords.length && batch.plannedQuota % batch.keywords.length === 0 ? batch.plannedQuota / batch.keywords.length : 0;
  const configParts = [];
  if (batch.keywords.length) {
    configParts.push(perKeyword > 0
      ? t("patrolReview.configKwQuota", `${batch.keywords.length} 个关键词 × 每词 ${perKeyword} 条`, { n: batch.keywords.length, m: perKeyword })
      : t("patrolReview.configKw", `${batch.keywords.length} 个关键词`, { n: batch.keywords.length }));
  }
  if (batch.plannedQuota > 0) configParts.push(t("patrolReview.configPlan", `计划 ${batch.plannedQuota} 条`, { n: batch.plannedQuota }));
  if (batch.platforms.length) configParts.push(batch.platforms.map((p) => (helpers.platformShortLabel ? helpers.platformShortLabel(p) : p)).join(" / "));
  const startClock = fallbackClock(batch.started_at);
  const endClock = fallbackClock(batch.finished_at);
  if (startClock && endClock) configParts.push(`${startClock}–${endClock}`);
  const kwChips = batch.keywords.slice(0, 6).map((kw) => `<span class="pr-kw-chip">${esc(kw)}</span>`).join("")
    + (batch.keywords.length > 6 ? `<span class="pr-kw-chip is-more">+${batch.keywords.length - 6}</span>` : "");
  const earlyStops = asArray(batch.earlyStops);
  const earlyStopNames = earlyStops.slice(0, 3).map((item) => item.keyword).join("、")
    + (earlyStops.length > 3 ? ` 等 ${earlyStops.length} 词` : "");
  const earlyStopNote = earlyStops.length
    ? `<div class="pr-batch-note" role="note" title="${esc(t("patrolReview.earlyStopTitle", "连续命中已知岗位后自动切换到下一关键词，属于正常去重，不是故障"))}">${esc(t("patrolReview.earlyStopNote", `正常提前切词 ${earlyStops.length} 词：${earlyStopNames}（连续命中已知岗位后自动切词，非故障）`, { n: earlyStops.length, kws: earlyStopNames }))}</div>`
    : "";
  const summaryText = displayReason(batch.summary);
  const kwFallback = asArray(batch.keywords).map((kw) => text(kw)).find(Boolean) || "";
  const latestSummary = batch.greetingSynced > 0 && /实际招呼\s*0\s*·/.test(summaryText)
    ? `已同步首招呼 ${batch.greetingSynced} 条 · 采集结束时的记录：${summaryText}` : summaryText;
  const displaySummary = latestSummary
    .replace(/关键词「\s*」/g, `关键词「${kwFallback || "未知"}」`)
    .replace(/(单词采集|快采)「\s*」/g, `$1「${kwFallback || "未知"}」`);
  const summaryNote = displaySummary
    ? `<div class="pr-batch-result" role="note" title="${esc(displaySummary)}">${esc(displaySummary)}</div>`
    : "";
  const hasLog = Boolean(earlyStopNote || summaryNote);
  const showLog = Boolean(view.showLog);
  const reasonTop = Object.entries(batch.reasonCounts || {})
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2)
    .map(([reason, count]) => `${reason} ${count}`)
    .join(" · ");
  const notSentTop = Object.entries(batch.notSentReasonCounts || {})
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2)
    .map(([reason, count]) => `${reason} ${count}`)
    .join(" · ");

  const filterDefs = [
    { key: "all", label: t("patrolReview.metricTotal", "本批岗位"), count: batch.total,
      hint: t("patrolReview.metricTotalSub", "扫描 {scanned} · 新抓 {n}", { scanned: batch.scanned, n: batch.newCount }) },
    { key: "sent", label: t("patrolReview.metricSent", "已发送"), count: batch.sentCount,
      hint: t("patrolReview.metricSentSub", "平台已确认发送") },
    { key: "not_sent", label: t("patrolReview.metricNotSent", "未发送"), count: batch.notSentCount,
      hint: notSentTop || t("patrolReview.metricNotSentSub", "本轮未触发自动打招呼") },
    { key: "receipt_pending", label: t("patrolReview.metricReceiptPending", "回执待核实"), count: batch.receiptPendingCount,
      hint: t("patrolReview.metricReceiptPendingSub", "已打开聊天页或提交但未收到明确回执") },
    { key: "skipped", label: t("patrolReview.filterSkipped", "已跳过"), count: batch.skippedCount,
      hint: reasonTop || t("patrolReview.metricSkippedSub", "初筛规则过滤") },
  ];
  const activeFilter = filterDefs.some((f) => f.key === view.status) ? view.status : "all";
  const filterTabsHtml = filterDefs.map((f) => `<button type="button" class="pr-filter-tab ${f.key === activeFilter ? "active" : ""}" title="${esc(f.hint)}" data-pr-filter="${f.key}" aria-pressed="${f.key === activeFilter}">
    ${esc(f.label)} <span class="pr-filter-count">${esc(f.count)}</span>
  </button>`).join("");

  const jobs = filterBatchJobs(batch, { status: activeFilter, search: view.search });
  const jobsHtml = jobs.length
    ? jobs.map((job) => jobRowHtml(job, batch, view.expandedJobId, h)).join("")
    : emptyStateHtml(
      t("patrolReview.emptyJobs", "当前筛选下暂无岗位"),
      t("patrolReview.emptyJobsHint", "可清空搜索或切换筛选条件查看本批全部岗位。")
    );

  return `<div class="pr-workspace">
    <aside class="pr-workspace-rail">
      <div class="pr-rail-head">
        ${greetModeFilterHtml}
        ${dateFilterBannerHtml}
      </div>
      <div class="pr-batch-tabs" role="tablist" aria-label="${esc(t("patrolReview.batchTabsAria", "巡检批次"))}">
        ${tabsHtml}
      </div>
    </aside>
    <div class="pr-workspace-detail">
      <section class="pr-batch-card" aria-label="${esc(t("patrolReview.batchSummaryAria", "本批巡检汇总"))}">
        <div class="pr-batch-summary">
          <div class="pr-batch-head-row">
            <div class="pr-batch-main">
              <div class="pr-kicker">
                <span class="pr-done-dot" aria-hidden="true"></span>
                <span>${esc(statusText)}</span>
                <span class="pr-sep">·</span>
                <span>${esc(batch.runId !== null && batch.runId !== undefined ? `#${batch.runId}` : batch.id)}</span>
                <span class="pr-sep">·</span>
                <span>${esc(batch.run_date || "—")}</span>
              </div>
              <div class="pr-batch-title">${esc(batchDateTitle(batch, t))}</div>
              <div class="pr-batch-config" title="${esc(configParts.join(" · "))}">${esc(configParts.join(" · ") || modeLabel)}</div>
              ${kwChips ? `<div class="pr-kw-chips" aria-label="${esc(t("patrolReview.keywordsAria", "巡检关键词"))}">${kwChips}</div>` : ""}
            </div>
            <div class="pr-batch-action">
              ${hasLog ? `<button type="button" class="pr-btn pr-btn-log ${showLog ? "active" : ""}" data-pr-toggle-log aria-expanded="${showLog}" title="${esc(t("patrolReview.logTitle", "查看本批执行摘要与提前切词说明"))}">${esc(t("patrolReview.logBtn", "日志"))}</button>` : ""}
              <button type="button" class="pr-btn pr-btn-primary" data-pr-open-batch="${esc(batch.id)}" title="${esc(t("patrolReview.openBatchChatsTitle", "只查看本批巡检产生的沟通会话"))}">
                <span>${esc(t("patrolReview.openBatchChats", "看本批沟通"))}</span>
                <span aria-hidden="true">→</span>
              </button>
            </div>
          </div>
          ${hasLog ? `<div class="pr-log-drawer" ${showLog ? "" : "hidden"}>${earlyStopNote}${summaryNote}</div>` : ""}
        </div>
      </section>
      <div class="pr-toolbar">
        <div class="pr-filter-tabs" role="group" aria-label="${esc(t("patrolReview.filterAria", "按状态筛选岗位"))}">${filterTabsHtml}</div>
        <div class="pr-toolbar-right">
          <span class="pr-result-count" aria-live="polite">${esc(t("patrolReview.resultCount", `显示 ${jobs.length} / ${batch.total} 岗`, { n: jobs.length, total: batch.total }))}</span>
          <input type="search" class="pr-search" data-pr-search value="${esc(view.search || "")}" placeholder="${esc(t("patrolReview.searchPlaceholder", "搜公司 / 岗位 / 关键词"))}" aria-label="${esc(t("patrolReview.searchAria", "搜索公司、岗位或关键词"))}" autocomplete="off">
        </div>
      </div>
      <div class="pr-job-list" role="list" aria-label="${esc(t("patrolReview.jobListAria", "巡检岗位明细"))}">
        ${jobsHtml}
      </div>
    </div>
  </div>`;
}
