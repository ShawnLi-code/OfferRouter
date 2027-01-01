import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  detectLocaleFromEnv,
  normalizeUiLocalePref,
  resolveUiLocaleBackend,
} from "./locale.mjs";
import {
  ensureUnreadFollowupSchema,
  evaluateYesterdayUnread,
  executeYesterdayUnreadSend,
  generateYesterdayUnreadFollowup,
  listUnreadFollowupLedger,
  loadUnreadFollowupLocks,
} from "./unread-followup.mjs";
import {
  DEFAULT_DAILY_LIMIT,
  DEFAULT_FOLLOWUP_PROMPT,
  DEFAULT_PROFILE_ID,
  PDF_DIR,
  PLATFORM_DEFS,
  PROJECT_ROOT,
  RESUME_ASSETS_DIR,
  VALID_PLATFORMS,
  ackSyncEvents,
  addBlacklistCompanies,
  addDeliveryLog,
  checkBlacklisted,
  clearPlatformBreaker,
  clearTrackBreaker,
  countTodayDeliveries,
  createBlacklistLookup,
  createCompanyHistoryLookup,
  getAccountTracks,
  getCompanyDeliveryHistory,
  getCompanyIntel,
  getFunnelStats,
  getJob,
  getPrimaryResume,
  getResumeByTrack,
  getResumeImageMeta,
  getResumes,
  getScrapeTelemetry,
  getSettings,
  hasJobExternalId,
  isProfileBreakerActive,
  listBlacklist,
  listDeliveryLogs,
  listJobs,
  listKnownExternalIds,
  listPatrolRuns,
  listPlatformSyncStates,
  listSyncEvents,
  normalizeCompanyRoot,
  pickBestMatchedJobForChat,
  platformLabel,
  purgeFilteredJobs,
  recordPatrolRun,
  removeBlacklistCompany,
  saveResume,
  saveResumeImageMeta,
  saveSettings,
  setJobsFavoriteBatch,
  todayStr,
  getRawDb,
  tripProfileBreaker,
  updateAccountTrack,
  updateDeliveryLogSnapshot,
  updateJobRouting,
  upsertJob,
} from "./db.mjs";
import { classifyDeliveryLogForHistory, evaluateHistoryConflicts } from "./history-guard.mjs";
import { mergeChatMessages, syncPlatforms } from "./platform-sync.mjs";
import { normalizePatrolLogLine } from "./patrol-log.mjs";
import { evaluateJobRisk, shouldTriggerWebSearch } from "./scoring.mjs";
import { DEFAULT_TARGET_ROLES, evaluateJobEligibility, evaluateSalaryFit, isVoiceOutboundJob, matchResumeToJob, pickGreetingByTemplateStyle } from "./matcher.mjs";
import { searchCompaniesBatchIntel, searchCompanyBackgroundIntel } from "./websearch.mjs";
import { buildChatCompletionsUrl, isLlmConfigured, refineMatchWithLlm } from "./llm.mjs";
import {
  checkGithubUpdate,
  downloadAndPrepareUpdate,
  getCurrentVersion,
  launchUpdateInstaller,
} from "./updater.mjs";
import { analyzeConversationAndSuggestReplies, generateContextualReplies } from "./reply-advisor.mjs";
import {
  BOSS_CITY_OPTIONS,
  COMPANY_RISK_MODES,
  EXPERIENCE_MODE_OPTIONS,
  LLM_PROVIDER_PRESETS,
  findBossCityByCode,
  findBossCityByName,
  getJobProfilePreset,
  matchesSmartTag,
  parseKeywordList,
  parseSmartTags,
  serializeProfilePresets,
} from "./profiles.mjs";
import {
  abortActiveEgoTask,
  checkEgoEnvironment,
  enrichJobDetailsAndCommuteViaEgo,
  fetchBossConversationMessages,
  fetchBossProfilePhone,
  finishEgoSpace,
  generateResumePdfViaEgo,
  getActiveLock,
  listEgoProfiles,
  openBossJobPage,
  prepareBossDelivery,
  renderResumeImageViaEgo,
  scrapeBossJobs,
  sendBossReplyMessage,
  setPatrolPreemptHook,
  syncBossContactedChats,
  syncResumeFromBoss,
} from "./ego-worker.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(PROJECT_ROOT, "public");
const PORT = Number(process.env.BOSS_ROUTER_PORT || process.env.PORT || 3789);

const sseClients = new Set();
const recentLogs = [];

function broadcast(event, data) {
  const payload = { ts: new Date().toISOString(), ...data };
  if (event === "log") {
    recentLogs.push(payload);
    if (recentLogs.length > 80) recentLogs.shift();
  }
  const msg = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    res.write(msg);
  }
}

function logEvent(message, level = "info", extra = {}) {
  const normalized = normalizePatrolLogLine(message, level);
  broadcast("log", { ...normalized.meta, ...extra, message: normalized.message, level: normalized.level });
}

function earlyStopMeta(scrapeRes) {
  const stats = Array.isArray(scrapeRes?.keywordStats) ? scrapeRes.keywordStats : [];
  const row = stats.find((item) => item?.earlyStopped);
  if (!row) return {};
  return {
    early_stopped: true,
    early_stop_scanned: row.scanned ?? null,
    early_stop_known_streak: row.earlyStopKnownStreak ?? null,
    early_stop_threshold: row.earlyStopThreshold ?? null,
  };
}

function getActiveProfileId(tracks = getAccountTracks()) {
  return tracks[0]?.profile_id || DEFAULT_PROFILE_ID;
}

function resolveEffectiveTrackKey() {
  return "A";
}

function pickMatchPayload(match) {
  return {
    matched_keywords: match.matched_keywords,
    missing_keywords: match.missing_keywords,
    missing_must_haves: match.missing_must_haves,
    matched_clusters: match.matched_clusters,
    dimensions: match.dimensions,
    eligibility: match.eligibility,
    salary_fit: match.salary_fit,
    apply_advice: match.apply_advice,
    advice_label: match.advice_label,
    advice_summary: match.advice_summary,
    revise_suggestions: match.revise_suggestions,
    greeting_templates: match.greeting_templates,
    used_llm: Boolean(match.used_llm),
  };
}

async function scoreAndStoreJob(rawJob, { runWebSearch = true, useLlm = false } = {}) {
  const settings = getSettings();
  const tracks = getAccountTracks();
  const trackMap = Object.fromEntries(tracks.map((t) => [t.track_key, t]));

  const blacklisted = checkBlacklisted(rawJob.company_name);
  const trigger = shouldTriggerWebSearch(rawJob);
  let intel = getCompanyIntel(rawJob.company_name);

  if (!blacklisted && runWebSearch && settings.auto_web_search !== "false" && trigger.required && (!intel || intel.search_status !== "DONE")) {
    logEvent(`触发联网背调补查（${trigger.reason}）：${rawJob.company_name}`);
    intel = await searchCompanyBackgroundIntel(rawJob.company_name);
    await new Promise((r) => setTimeout(r, 900));
  }

  const risk = evaluateJobRisk(rawJob, intel, {
    blacklisted,
    riskMode: settings.company_risk_mode || "strict_bgcheck",
  });
  const activeProfileId = getActiveProfileId(tracks);
  const validProfileIds = new Set(tracks.map((t) => t.profile_id).filter(Boolean));
  const isContacted = ["DELIVERED", "REPLIED", "INTERVIEW"].includes(rawJob.status);
  const assignedProfile = (isContacted && validProfileIds.has(rawJob.assigned_profile_id))
    ? rawJob.assigned_profile_id
    : activeProfileId;

  const resume = getPrimaryResume();
  let match = matchResumeToJob({ ...rawJob, ...risk }, resume, settings);
  if (useLlm && risk.zone !== "SKIP" && match.eligibility?.eligible && isLlmConfigured(settings)) {
    match = await refineMatchWithLlm({ ...rawJob, ...risk }, resume, match);
  }
  const manualRestored = rawJob.filter_reason === "人工放行";
  const finalFilterStatus = manualRestored ? "PASS" : (match.eligibility?.filter_status || "PASS");
  const finalFilterReason = manualRestored ? "人工放行" : (match.eligibility?.filter_reason || "");

  return upsertJob({
    ...rawJob,
    parsed: { ...risk.parsed, search_trigger: trigger },
    risk_score: risk.risk_score,
    zone: risk.zone,
    recommended_track: risk.recommended_track,
    assigned_profile_id: assignedProfile,
    evidence: risk.evidence,
    intel_summary: intel?.summary || (trigger.required ? "待联网补查" : "无需强制补查"),
    match_score: match.match_score,
    apply_advice: manualRestored && match.apply_advice === "LOW_FIT" ? "REVISE_FIRST" : match.apply_advice,
    filter_status: finalFilterStatus,
    filter_reason: finalFilterReason,
    matched_query: rawJob.matched_query || "",
    match: pickMatchPayload(match),
    tailored_resume: match.tailored_resume,
    custom_greeting: match.custom_greeting,
  });
}

async function autoComputeCommuteForJobs(jobs = [], onLog = () => {}) {
  const settings = getSettings();
  const homeAddress = String(settings.home_address || "").trim();
  if (!homeAddress) return;
  const homeCity = String(settings.home_city || settings.search_city_name || "").replace(/全国/, "").trim() || "广州";
  const targets = jobs.filter(
    (j) => (j.filter_status || "PASS") === "PASS" && (j.commute?.status !== "DONE" || j.commute?.home_address !== homeAddress)
  );
  if (targets.length === 0) return;
  try {
    const resEnrich = await enrichJobDetailsAndCommuteViaEgo({
      jobs: targets,
      homeAddress,
      homeCity,
      fetchMissingAddress: false,
      onLog,
    });
    for (const item of resEnrich.items) {
      updateJobRouting(item.id, {
        work_address: item.work_address || undefined,
        longitude: item.longitude ?? undefined,
        latitude: item.latitude ?? undefined,
        commute: item.commute,
      });
    }
  } catch (err) {
    onLog(`通勤自动测算跳过：${err.message}`, "warn");
  }
}

let patrolRunning = false;
let patrolAbortRequested = false;
let dailyAutoSuppressedDate = "";

setPatrolPreemptHook(() => {
  patrolAbortRequested = true;
  dailyAutoSuppressedDate = todayStr();
  broadcast("patrol-progress", { done: true });
});

function resolveBossFilterParams(settings = {}) {
  if (settings.boss_native_filter === "false") {
    return { bossJobType: "", bossExperience: "", bossSalary: "" };
  }
  const bossJobType = settings.filter_exclude_intern !== "false" ? "1901" : "";
  const expMap = {
    fresh_0_1: "102,101,103",
    "1_3_only": "101,103,104",
    prefer_1_3_allow_3_5: "101,103,104,105",
    prefer_3_5: "101,104,105,106",
    all: "",
    prefer_5_plus: "",
  };
  const mode = String(settings.filter_exp_mode || "all");
  const bossExperience = mode in expMap ? expMap[mode] : "";
  return {
    bossJobType,
    bossExperience,
    bossSalary: String(settings.boss_salary_filter || "").trim(),
  };
}

function parseWatchlistKeywords(settings = {}) {
  const parsed = parseKeywordList(settings.watchlist_keywords);
  if (parsed.length > 0) return parsed;
  const preset = getJobProfilePreset(settings.job_profile_preset || "general");
  if (preset.defaultWatchlist?.length > 0) return [...preset.defaultWatchlist];
  return [];
}

async function storeScrapedBatch(scrapedJobs = [], { profileId, query }) {
  const saved = [];
  let newCount = 0;
  let keptCount = 0;
  let filteredCount = 0;
  for (const raw of scrapedJobs) {
    const extId = raw.external_id || `${raw.company_name}::${raw.job_title}::${raw.salary_range || ""}`;
    const existed = hasJobExternalId(extId);
    const stored = await scoreAndStoreJob({ ...raw, source_profile_id: profileId, matched_query: query }, { runWebSearch: false });
    saved.push(stored);
    if (!existed) newCount++;
    if ((stored.filter_status || "PASS") === "PASS") keptCount++;
    else filteredCount++;
  }
  return { saved, newCount, keptCount, filteredCount };
}

async function runDailyPatrol({
  keywords = null,
  city = null,
  maxPerKeyword = null,
  minHrActive = null,
  scanMode = null,
  profileId = null,
} = {}) {
  if (patrolRunning) {
    throw new Error("每日巡检任务已在执行中，请等待当前队列完成");
  }
  patrolRunning = true;
  patrolAbortRequested = false;
  const startedAt = new Date().toISOString();
  try {
    const settings = getSettings();
    const tracks = getAccountTracks();
    const targetKeywords = Array.isArray(keywords) && keywords.length > 0
      ? keywords.map((k) => String(k).trim()).filter(Boolean)
      : parseWatchlistKeywords(settings);
    if (targetKeywords.length === 0) {
      throw new Error("请先在巡检词栏中添加至少 1 个搜索岗位关键词，或打开「新手引导」选择职业赛道");
    }
    const targetCity = city || settings.search_city || "100010000";
    const targetMax = Math.max(1, Math.min(25, Number(maxPerKeyword || settings.scrape_max_jobs || 10)));
    const targetHr = minHrActive || settings.min_hr_active || "week";
    const filterMinSalaryK = settings.filter_min_salary_k === "" || settings.filter_min_salary_k == null ? 0 : Number(settings.filter_min_salary_k);
    const excludeIntern = settings.filter_exclude_intern !== "false";
    const jobProfilePreset = settings.job_profile_preset || (settings.filter_exclude_non_qa === "false" ? "general" : "qa_ai");
    const excludeNonQa = jobProfilePreset === "qa_ai" && settings.filter_exclude_non_qa !== "false";
    const customExcludeKeywords = parseKeywordList(settings.custom_exclude_keywords);
    const cityObj = findBossCityByCode(targetCity);
    const targetCityName = cityObj ? cityObj.name : (settings.search_city_name || "");
    const bossFilters = resolveBossFilterParams(settings);
    const MAX_PROFILE_CLICKS_PER_RUN = 80;

    let targetProfiles = [profileId || getActiveProfileId(tracks)];

    targetProfiles = targetProfiles.filter((pid) => {
      const br = isProfileBreakerActive(pid);
      if (br) {
        logEvent(`跳过今日已熔断账号 ${pid}（${br.reason}）`, "warn");
        return false;
      }
      return true;
    });

    if (targetProfiles.length === 0) {
      throw new Error("所选 Ego 账号今日均已触发防封熔断，请先在设置页确认安全后解除熔断");
    }

    const totalSteps = targetProfiles.length * targetKeywords.length;
    const plannedQuota = totalSteps * targetMax;
    let stepIndex = 0;
    let totalSaved = 0;
    let totalNew = 0;
    let totalKept = 0;
    let totalFiltered = 0;
    const touchedProfiles = [];
    const stepDetails = [];

    for (const pid of targetProfiles) {
      if (patrolAbortRequested) break;
      touchedProfiles.push(pid);
      let profileClicks = 0;
      for (const kw of targetKeywords) {
        if (patrolAbortRequested) break;
        stepIndex++;
        if (profileClicks >= MAX_PROFILE_CLICKS_PER_RUN) {
          logEvent(`🛡️ ${pid} 本轮详情点击已达 ${MAX_PROFILE_CLICKS_PER_RUN} 次风控上限，跳过「${kw}」保护账号`, "warn");
          continue;
        }
        broadcast("patrol-progress", {
          step: stepIndex,
          total: totalSteps,
          profileId: pid,
          keyword: kw,
          savedCount: totalSaved,
        });
        logEvent(`巡检进度 [${stepIndex}/${totalSteps}]：使用 ${pid} 增量扫描「${kw}」...`);

        const knownIds = listKnownExternalIds();
        const scrapeRes = await scrapeBossJobs({
          profileId: pid,
          query: kw,
          city: targetCity,
          maxJobs: targetMax,
          minHrActive: targetHr,
          minDelayMs: settings.delay_min_ms ?? 4500,
          maxDelayMs: settings.delay_max_ms ?? 8500,
          existingIds: knownIds,
          skipExisting: true,
          filterMinSalaryK,
          excludeIntern,
          excludeNonQa,
          jobProfilePreset,
          customExcludeKeywords,
          targetCityName,
          ...bossFilters,
          maxClicksPerStep: Math.min(28, MAX_PROFILE_CLICKS_PER_RUN - profileClicks + 2),
          onLog: (m) => logEvent(m),
        });
        const stepClicks = Number(scrapeRes.stats?.detailClicks || 0);
        profileClicks += stepClicks;

        const scrapedJobs = scrapeRes.jobs || [];
        if (!patrolAbortRequested && scrapeRes.status !== "ABORTED" && settings.auto_web_search !== "false" && scrapedJobs.length > 0) {
          const needSearch = scrapedJobs
            .filter(
              (j) =>
                j?.company_name &&
                !checkBlacklisted(j.company_name) &&
                evaluateJobEligibility(j, settings).eligible &&
                shouldTriggerWebSearch(j).required
            )
            .map((j) => j.company_name);
          if (needSearch.length > 0) {
            await searchCompaniesBatchIntel(needSearch, { profileId: pid, onLog: (m) => logEvent(m) });
          }
        }

        const batch = await storeScrapedBatch(scrapedJobs, { profileId: pid, query: kw });
        totalSaved += batch.saved.length;
        totalNew += batch.newCount;
        totalKept += batch.keptCount;
        totalFiltered += batch.filteredCount;
        stepDetails.push({
          profile_id: pid,
          keyword: kw,
          scanned: batch.saved.length,
          new_count: batch.newCount,
          kept: batch.keptCount,
          skipped_existing: scrapeRes.stats?.skippedExisting || 0,
          skipped_prefilter: scrapeRes.stats?.skippedPreFilter || 0,
          detail_clicks: stepClicks,
          ...earlyStopMeta(scrapeRes),
        });

        if (scrapeRes.status === "VERIFICATION_REQUIRED") {
          tripProfileBreaker(pid, `巡检「${kw}」时触发安全验证`);
          broadcast("verification", scrapeRes);
          const verifySummary = `${new Date().toLocaleString("zh-CN", { hour12: false })} · ${pid} 在「${kw}」触发验证中断，已累计增量入库 ${totalNew} 条`;
          saveSettings({
            last_daily_check_date: todayStr(),
            last_daily_check_summary: verifySummary,
          });
          recordPatrolRun({
            run_date: new Date().toLocaleDateString("sv-SE"),
            mode: "PATROL",
            profiles: touchedProfiles,
            keywords: targetKeywords,
            planned_quota: plannedQuota,
            scanned_count: totalSaved,
            new_count: totalNew,
            kept_count: totalKept,
            filtered_count: totalFiltered,
            status: "VERIFICATION_REQUIRED",
            summary: verifySummary,
            details: stepDetails,
            started_at: startedAt,
            finished_at: new Date().toISOString(),
          });
          return {
            status: "VERIFICATION_REQUIRED",
            taskSpaceId: scrapeRes.taskSpaceId,
            url: scrapeRes.url,
            savedCount: totalSaved,
            stoppedAt: { profileId: pid, keyword: kw },
          };
        }

        if (patrolAbortRequested || scrapeRes.status === "ABORTED") {
          break;
        }

        if (stepIndex < totalSteps) {
          const pauseMs = stepClicks > 0
            ? (3600 + Math.floor(Math.random() * 2600))
            : (1300 + Math.floor(Math.random() * 900));
          await new Promise((r) => setTimeout(r, pauseMs));
        }
      }
    }

    if (patrolAbortRequested) {
      const abortSummary = `${new Date().toLocaleString("zh-CN", { hour12: false })} · 已手动停止巡检（保留本轮已扫到的 ${totalSaved} 条岗位）`;
      logEvent(`⏹️ ${abortSummary}`, "warn");
      return { status: "ABORTED", savedCount: totalSaved, newCount: totalNew, keptCount: totalKept, summary: abortSummary };
    }

    const summary = `${new Date().toLocaleString("zh-CN", { hour12: false })} · 完成 ${targetKeywords.length} 类岗位 × ${touchedProfiles.join("+")} 巡检，保存/更新 ${totalSaved} 条岗位`;
    await autoComputeCommuteForJobs(listJobs().filter((j) => (j.filter_status || "PASS") === "PASS" && j.commute?.status !== "DONE"), (m, lvl) => logEvent(m, lvl));
    saveSettings({
      last_daily_check_date: todayStr(),
      last_daily_check_summary: summary,
    });
    recordPatrolRun({
      run_date: new Date().toLocaleDateString("sv-SE"),
      mode: "PATROL",
      profiles: touchedProfiles,
      keywords: targetKeywords,
      planned_quota: plannedQuota,
      scanned_count: totalSaved,
      new_count: totalNew,
      kept_count: totalKept,
      filtered_count: totalFiltered,
      status: "OK",
      summary,
      details: stepDetails,
      started_at: startedAt,
      finished_at: new Date().toISOString(),
    });
    logEvent(`✅ ${summary}`);
    return { status: "OK", savedCount: totalSaved, newCount: totalNew, keptCount: totalKept, summary };
  } finally {
    patrolRunning = false;
    broadcast("patrol-progress", { done: true });
  }
}

function findChromeExecutable() {
  if (process.platform === "win32") {
    const candidates = [
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe") : "",
    ].filter(Boolean);
    return candidates.find((p) => fs.existsSync(p)) || "";
  }
  if (process.platform === "darwin") {
    const macCandidates = [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ];
    return macCandidates.find((p) => fs.existsSync(p)) || "";
  }
  const linuxNames = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge"];
  const dirs = [
    ...String(process.env.PATH || "").split(path.delimiter).filter(Boolean),
    "/usr/bin",
    "/usr/local/bin",
    "/opt/google/chrome",
  ];
  for (const d of dirs) {
    for (const n of linuxNames) {
      const full = path.join(d, n);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
      } catch {}
    }
  }
  return "";
}

function openExternalHttpsUrl(targetUrl) {
  const raw = String(targetUrl || "").trim();
  if (!raw || raw.length > 2048 || /[\u0000-\u001f\u007f]/.test(raw)) {
    throw new Error("仅允许打开合法的 https:// 外部链接");
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("无效的 URL 格式");
  }
  if (parsed.protocol !== "https:" || !parsed.hostname) {
    throw new Error("仅允许打开合法的 https:// 外部链接");
  }
  const safeUrl = parsed.toString();
  if (process.platform === "win32") {
    const child = spawn("explorer.exe", [safeUrl], { detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
  } else if (process.platform === "darwin") {
    const child = spawn("open", [safeUrl], { detached: true, stdio: "ignore" });
    child.unref();
  } else {
    const child = spawn("xdg-open", [safeUrl], { detached: true, stdio: "ignore" });
    child.unref();
  }
  return { ok: true, url: safeUrl };
}

function openUrlInGoogleChrome(targetUrl) {
  const safeUrl = String(targetUrl || "").trim();
  if (!/^https?:\/\//i.test(safeUrl)) {
    throw new Error("无效的岗位链接");
  }
  const chromePath = findChromeExecutable();
  if (chromePath) {
    const child = spawn(chromePath, [safeUrl], { detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
    return { browser: "Google Chrome", url: safeUrl };
  }
  if (process.platform === "win32") {
    const child = spawn("explorer.exe", [safeUrl], { detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
  } else if (process.platform === "darwin") {
    const child = spawn("open", [safeUrl], { detached: true, stdio: "ignore" });
    child.unref();
  } else {
    const child = spawn("xdg-open", [safeUrl], { detached: true, stdio: "ignore" });
    child.unref();
  }
  return { browser: "系统默认浏览器", url: safeUrl };
}

function toSlimJobSummary(j, lookupHistory, lookupBlacklist, smartTags, settings) {
  const comm = j.commute || {};
  return {
    id: j.id,
    external_id: j.external_id,
    job_title: j.job_title,
    company_name: j.company_name,
    normalized_company: j.normalized_company,
    scale: j.scale,
    financing: j.financing,
    industry: j.industry,
    city: j.city,
    area_district: j.area_district,
    work_address: j.work_address,
    recruiter_title: j.recruiter_title,
    recruiter_name: j.recruiter_name,
    recruiter_active: j.recruiter_active,
    salary_range: j.salary_range,
    experience_req: j.experience_req,
    education_req: j.education_req,
    job_url: j.job_url,
    source_profile_id: j.source_profile_id,
    assigned_profile_id: j.assigned_profile_id,
    risk_score: j.risk_score,
    zone: j.zone,
    recommended_track: j.recommended_track,
    manual_track: j.manual_track,
    match_score: j.match_score,
    matched_query: j.matched_query,
    apply_advice: j.apply_advice,
    filter_status: j.filter_status,
    filter_reason: j.filter_reason,
    status: j.status,
    notes: j.notes,
    platform: j.platform || "boss",
    platform_stage: j.platform_stage || "",
    last_synced_at: j.last_synced_at || "",
    external_meta: j.external_meta || {},
    boss_unread_count: j.boss_unread_count,
    boss_stage: j.boss_stage,
    is_favorite: Boolean(j.is_favorite),
    is_voice_outbound: isVoiceOutboundJob(j),
    smart_tag_ids: smartTags.filter((t) => matchesSmartTag(j, t)).map((t) => t.id),
    jd_text: j.jd_text || "",
    customer_brand: j.customer_brand,
    customer_address: j.customer_address,
    created_at: j.created_at,
    updated_at: j.updated_at,
    commute: comm.status ? {
      status: comm.status,
      effective_min: comm.effective_min,
      distance_km: comm.distance_km,
      prefer_direct_bike: comm.prefer_direct_bike,
      tier: comm.tier,
      tier_label: comm.tier_label,
      summary: comm.summary,
    } : {},
    match: {
      apply_advice: j.match?.apply_advice || j.apply_advice,
      advice_label: j.match?.advice_label || "",
      salary_fit: evaluateSalaryFit(j.salary_range, settings),
      matched_keywords: Array.isArray(j.match?.matched_keywords) ? j.match.matched_keywords.slice(0, 8) : [],
    },
    tailored_resume: {
      image_delivery: j.tailored_resume?.image_delivery || "NONE",
    },
    chat_messages: Array.isArray(j.chat_messages) && j.chat_messages.length > 0 ? j.chat_messages : [],
    company_history: lookupHistory(j.company_name, j.normalized_company),
    blacklisted: lookupBlacklist(j.company_name, j.normalized_company),
  };
}

function buildStatePayload() {
  const settings = getSettings();
  const uiLocalePref = normalizeUiLocalePref(settings.ui_locale) || "auto";
  const systemLocale = detectLocaleFromEnv();
  const resolvedLocale = resolveUiLocaleBackend(settings.ui_locale, systemLocale);
  const tracks = getAccountTracks().map((t) => ({
    ...t,
    today_delivered: countTodayDeliveries(t.profile_id),
  }));
  const maskedSettings = {
    ...settings,
    llm_api_key: settings.llm_api_key ? "******" : "",
    has_llm_key: Boolean(settings.llm_api_key),
  };
  const allJobs = listJobs();
  const rawDb = getRawDb();
  ensureUnreadFollowupSchema(rawDb);
  const activePid = getActiveProfileId(tracks);
  const yuNowMs = Number(process.env.OFFERROUTER_TEST_NOW_MS) || Date.now();
  const yuLocks = loadUnreadFollowupLocks(rawDb, activePid, "boss");
  const yuLedger = listUnreadFollowupLedger(rawDb, activePid);
  const smartTags = parseSmartTags(settings.custom_smart_tags);
  const lookupHistory = createCompanyHistoryLookup();
  const lookupBlacklist = createBlacklistLookup();
  const jobs = allJobs.map((j) => ({
    ...toSlimJobSummary(j, lookupHistory, lookupBlacklist, smartTags, settings),
    yesterday_unread: evaluateYesterdayUnread(j, yuLocks, yuNowMs),
  }));
  return {
    version: getCurrentVersion(),
    settings: maskedSettings,
    llmConfigured: isLlmConfigured(settings),
    defaultFollowupPrompt: DEFAULT_FOLLOWUP_PROMPT,
    tracks,
    resumes: getResumes(),
    resume_image: getResumeImageMeta(),
    jobs,
    unread_followup_ledger: yuLedger,
    blacklist: listBlacklist(),
    funnel: getFunnelStats(allJobs),
    patrol_runs: listPatrolRuns(25),
    scrape_telemetry: getScrapeTelemetry(allJobs),
    logs: listDeliveryLogs(400),
    platform_defs: PLATFORM_DEFS,
    platforms_status: listPlatformSyncStates(),
    unnotified_events: listSyncEvents({ unnotifiedOnly: true, limit: 50 }),
    recentEvents: recentLogs,
    activeLock: getActiveLock(),
    patrolRunning,
    defaultWatchlist: parseWatchlistKeywords(settings),
    profile_presets: serializeProfilePresets(),
    city_options: BOSS_CITY_OPTIONS,
    llm_presets: LLM_PROVIDER_PRESETS,
    risk_modes: COMPANY_RISK_MODES,
    exp_modes: EXPERIENCE_MODE_OPTIONS,
    smart_tags: smartTags,
    ui_locale: uiLocalePref,
    system_locale: systemLocale,
    resolved_locale: resolvedLocale,
    os_info: { platform: process.platform, arch: process.arch },
  };
}

function sendJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

function readBody(req, maxBytes = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > maxBytes) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname;

  try {
    if (req.method === "GET" && pathname === "/api/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(`event: ready\ndata: ${JSON.stringify({ ok: true, activeLock: getActiveLock() })}\n\n`);
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }

    if (req.method === "GET" && pathname === "/api/health") {
      return sendJson(res, 200, {
        ok: true,
        app: "offerrouter",
        legacy_app: "boss-ai-router",
        version: getCurrentVersion(),
        platform: process.platform,
        arch: process.arch,
        node: process.version,
      });
    }

    if (req.method === "GET" && pathname === "/api/preflight") {
      const settings = getSettings();
      const probeProfiles = url.searchParams.get("probeProfiles") === "1";
      const ego = await checkEgoEnvironment(settings.ego_browser_path || "", { probeProfiles });
      return sendJson(res, 200, {
        ok: true,
        os: { platform: process.platform, arch: process.arch, release: os.release() },
        node: { version: process.version, ok: true },
        chrome_detected: Boolean(findChromeExecutable()),
        ego,
        llm: {
          configured: isLlmConfigured(settings),
          base_url: settings.llm_base_url || "",
          model: settings.llm_model || "",
        },
        profile: {
          onboarding_completed: settings.onboarding_completed === "true",
          preset: settings.job_profile_preset || "general",
          risk_mode: settings.company_risk_mode || "balanced",
        },
      });
    }

    if (req.method === "POST" && pathname === "/api/system/open-url") {
      const body = await readBody(req).catch(() => ({}));
      try {
        const opened = openExternalHttpsUrl(body.url);
        return sendJson(res, 200, opened);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }

    if (req.method === "POST" && pathname === "/api/profile/apply-preset") {
      const body = await readBody(req).catch(() => ({}));
      const presetKey = String(body.job_profile_preset || "general").trim();
      const preset = getJobProfilePreset(presetKey);
      const riskMode = ["balanced", "big_tech", "strict_bgcheck"].includes(body.company_risk_mode)
        ? body.company_risk_mode
        : "balanced";

      const watchArr = body.watchlist_keywords !== undefined
        ? parseKeywordList(body.watchlist_keywords)
        : [...(preset.defaultWatchlist || [])];
      const expectedArr = body.expected_cities !== undefined
        ? parseKeywordList(body.expected_cities)
        : [];
      const firstCityObj = expectedArr.length > 0 ? findBossCityByName(expectedArr[0]) : null;
      const explicitCityObj = body.search_city ? findBossCityByCode(body.search_city) : null;
      const targetCityCode = explicitCityObj?.code || firstCityObj?.code || "100010000";
      const targetCityName = explicitCityObj?.name || firstCityObj?.name || (expectedArr[0] || "全国");

      const smartTags = body.custom_smart_tags !== undefined
        ? parseSmartTags(body.custom_smart_tags)
        : (preset.defaultSmartTags || []);

      const patch = {
        job_profile_preset: preset.key,
        company_risk_mode: riskMode,
        onboarding_completed: "true",
        watchlist_keywords: JSON.stringify(watchArr),
        search_query: watchArr[0] || "",
        search_city: targetCityCode,
        search_city_name: targetCityName,
        expected_cities: JSON.stringify(expectedArr),
        filter_exclude_intern: body.filter_exclude_intern === false || body.filter_exclude_intern === "false" ? "false" : "true",
        filter_exclude_non_qa: preset.key === "qa_ai" && body.filter_exclude_off_domain !== "false" && body.filter_exclude_off_domain !== false ? "true" : "false",
        filter_exclude_off_domain: body.filter_exclude_off_domain === false || body.filter_exclude_off_domain === "false" ? "false" : "true",
        filter_exclude_remote: expectedArr.length > 0 && !expectedArr.includes("全国") ? "true" : "false",
        filter_min_salary_k: String(Math.max(0, Number(body.filter_min_salary_k ?? 0) || 0)),
        target_salary_min_k: String(Math.max(0, Number(body.target_salary_min_k ?? 0) || 0)),
        target_salary_max_k: String(Math.max(0, Number(body.target_salary_max_k ?? 0) || 0)),
        filter_exp_mode: String(body.filter_exp_mode || "all"),
        home_address: String(body.home_address || "").trim(),
        home_city: String(body.home_city || (targetCityName === "全国" ? "" : targetCityName)).trim(),
        custom_include_keywords: String(body.custom_include_keywords || "").trim(),
        custom_exclude_keywords: String(body.custom_exclude_keywords || "").trim(),
        custom_smart_tags: JSON.stringify(smartTags),
      };
      if (body.llm_base_url !== undefined) patch.llm_base_url = String(body.llm_base_url || "").trim();
      if (body.llm_model !== undefined) patch.llm_model = String(body.llm_model || "").trim();
      if (body.llm_api_key && body.llm_api_key !== "******") patch.llm_api_key = String(body.llm_api_key).trim();
      saveSettings(patch);

      if (body.profile_id || body.profile_name || body.daily_limit != null) {
        const trackPatch = {};
        if (body.profile_id) trackPatch.profile_id = String(body.profile_id).trim();
        if (body.profile_name) trackPatch.profile_name = String(body.profile_name).trim();
        if (body.daily_limit != null) {
          trackPatch.daily_limit = Math.max(1, Math.min(DEFAULT_DAILY_LIMIT, Number(body.daily_limit) || DEFAULT_DAILY_LIMIT));
        }
        updateAccountTrack("A", trackPatch);
      }

      if (body.resume_summary !== undefined || body.resume_skills !== undefined || body.resume_years_label !== undefined) {
        const curResume = getPrimaryResume();
        const nextSkills = body.resume_skills !== undefined ? parseKeywordList(body.resume_skills) : (curResume.skills || []);
        saveResume("A", {
          ...curResume,
          source: curResume.source === "template" ? "manual" : curResume.source,
          summary: body.resume_summary !== undefined ? String(body.resume_summary || "").trim() : curResume.summary,
          years_label: body.resume_years_label !== undefined ? String(body.resume_years_label || "").trim() : curResume.years_label,
          skills: nextSkills,
        });
      }

      const allJobs = listJobs();
      if (body.recalculate !== false && allJobs.length > 0) {
        for (const j of allJobs) {
          await scoreAndStoreJob(j, { runWebSearch: false });
        }
      }

      logEvent(`✅ 已应用求职画像「${preset.label}」（${riskMode === "balanced" ? "大众平衡" : riskMode === "big_tech" ? "大厂稳健" : "严背调避险"}）`);
      return sendJson(res, 200, { ok: true, state: buildStatePayload() });
    }

    if (req.method === "GET" && pathname === "/api/state") {
      return sendJson(res, 200, buildStatePayload());
    }

    if (req.method === "GET" && pathname === "/api/export") {
      const data = {
        exported_at: new Date().toISOString(),
        version: getCurrentVersion(),
        funnel: getFunnelStats(),
        jobs: listJobs(),
        delivery_logs: listDeliveryLogs(500),
      };
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="offerrouter-export-${new Date().toISOString().slice(0, 10)}.json"`,
      });
      res.end(JSON.stringify(data, null, 2));
      return;
    }

    if (req.method === "GET" && pathname === "/api/ego/profiles") {
      const profiles = await listEgoProfiles();
      return sendJson(res, 200, { profiles });
    }

    // GitHub 自动更新检查与下载安装
    if (req.method === "GET" && pathname === "/api/update/check") {
      const settings = getSettings();
      const info = await checkGithubUpdate(settings.github_repo);
      return sendJson(res, 200, info);
    }

    if (req.method === "POST" && pathname === "/api/update/apply") {
      const body = await readBody(req);
      const settings = getSettings();
      const check = body.download_url ? null : await checkGithubUpdate(settings.github_repo);
      const downloadUrl = body.download_url || check?.asset?.download_url;
      const fileName = body.file_name || check?.asset?.name || "offerrouter-update.bin";
      if (!downloadUrl) {
        return sendJson(res, 400, { error: "当前 GitHub Release 未提供适配本机系统的安装包" });
      }
      logEvent(`开始下载更新包：${fileName}...`);
      const downloaded = await downloadAndPrepareUpdate(downloadUrl, fileName, (prog) => {
        broadcast("update-progress", prog);
      });
      logEvent(`下载完成（${Math.round(downloaded.size / 1024 / 1024)} MB），即将打开安装程序...`);
      const launchRes = launchUpdateInstaller(downloaded.path, process.env.BOSS_ROUTER_EXE_PATH || "");
      sendJson(res, 200, { ok: true, ...launchRes });
      if (launchRes.autoExit !== false) {
        setTimeout(() => process.exit(42), 600);
      }
      return;
    }

    // 黑名单管理
    if (req.method === "GET" && pathname === "/api/blacklist") {
      return sendJson(res, 200, { items: listBlacklist() });
    }

    if (req.method === "POST" && pathname === "/api/blacklist") {
      const body = await readBody(req);
      const names = Array.isArray(body.companies)
        ? body.companies
        : String(body.text || body.company_name || "")
            .split(/[\r\n,，]+/)
            .map((s) => s.trim())
            .filter(Boolean);
      const result = addBlacklistCompanies(names, body.reason || "手动拉黑");
      // 重新标记库内命中黑名单的待处理岗位
      for (const job of listJobs()) {
        const hit = checkBlacklisted(job.company_name);
        if (hit && job.zone !== "SKIP") {
          await scoreAndStoreJob(job, { runWebSearch: false });
        }
      }
      logEvent(`已更新黑名单（新增/更新 ${result.added} 家公司）`);
      return sendJson(res, 200, { ok: true, ...result, state: buildStatePayload() });
    }

    const delBlacklistMatch = pathname.match(/^\/api\/blacklist\/(\d+)$/);
    if (req.method === "DELETE" && delBlacklistMatch) {
      const items = removeBlacklistCompany(Number(delBlacklistMatch[1]));
      return sendJson(res, 200, { ok: true, items, state: buildStatePayload() });
    }

    const jobDetailMatch = pathname.match(/^\/api\/jobs\/(\d+)$/);
    if (req.method === "GET" && jobDetailMatch) {
      const job = getJob(Number(jobDetailMatch[1]));
      if (!job) return sendJson(res, 404, { error: "岗位不存在" });
      return sendJson(res, 200, {
        ...job,
        intel: getCompanyIntel(job.company_name),
        company_history: getCompanyDeliveryHistory(job.company_name),
        blacklisted: checkBlacklisted(job.company_name),
      });
    }

    if (req.method === "POST" && pathname === "/api/settings") {
      const body = await readBody(req);
      const patch = { ...body };
      if (patch.llm_api_key === "******") delete patch.llm_api_key;
      saveSettings(patch);
      const filterKeys = [
        "job_profile_preset",
        "company_risk_mode",
        "expected_cities",
        "filter_exclude_off_domain",
        "custom_include_keywords",
        "custom_exclude_keywords",
        "custom_smart_tags",
        "filter_min_salary_k",
        "target_salary_min_k",
        "target_salary_max_k",
        "filter_exclude_remote",
        "filter_exp_mode",
        "filter_exclude_intern",
        "filter_exclude_non_qa",
        "search_city_name",
      ];
      if (filterKeys.some((k) => k in patch)) {
        for (const j of listJobs()) {
          await scoreAndStoreJob(j, { runWebSearch: false });
        }
      }
      return sendJson(res, 200, { ok: true, state: buildStatePayload() });
    }

    if (req.method === "POST" && pathname === "/api/settings/test-llm") {
      const body = await readBody(req).catch(() => ({}));
      const saved = getSettings();
      const baseUrl = String(body.llm_base_url || saved.llm_base_url || "").trim();
      const endpoint = buildChatCompletionsUrl(baseUrl);
      const model = String(body.llm_model || saved.llm_model || "").trim();
      const rawKey = String(body.llm_api_key || "").trim();
      const apiKey = rawKey && rawKey !== "******" ? rawKey : saved.llm_api_key;
      if (!endpoint || !model || !apiKey) {
        return sendJson(res, 400, { error: "请先填写 Base URL、模型名称和 API Key" });
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      try {
        const resp = await fetch(endpoint, {
          method: "POST",
          signal: controller.signal,
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model,
            max_tokens: 32,
            messages: [{ role: "user", content: "请仅回复：OK" }],
          }),
        });
        const text = await resp.text();
        if (!resp.ok) {
          return sendJson(res, 400, { error: `接口返回 HTTP ${resp.status}：${text.slice(0, 160)}` });
        }
        return sendJson(res, 200, { ok: true, message: `连接成功！模型「${model}」已可正常响应。` });
      } catch (err) {
        return sendJson(res, 400, { error: `连接失败：${err.message}` });
      } finally {
        clearTimeout(timer);
      }
    }

    if (req.method === "POST" && pathname === "/api/tracks/swap") {
      return sendJson(res, 200, { ok: true, state: buildStatePayload() });
    }

    const clearBreakerMatch = pathname.match(/^\/api\/tracks\/([AB])\/clear-breaker$/);
    if (req.method === "POST" && clearBreakerMatch) {
      clearTrackBreaker(clearBreakerMatch[1]);
      logEvent("已手动解除主力账号今日防封熔断");
      return sendJson(res, 200, { ok: true, state: buildStatePayload() });
    }

    const trackMatch = pathname.match(/^\/api\/tracks\/([AB])$/);
    if (req.method === "POST" && trackMatch) {
      const body = await readBody(req);
      const patch = { ...body };
      if (patch.daily_limit != null) {
        patch.daily_limit = Math.max(1, Math.min(DEFAULT_DAILY_LIMIT, Number(patch.daily_limit) || DEFAULT_DAILY_LIMIT));
      }
      updateAccountTrack(trackMatch[1], patch);
      return sendJson(res, 200, { ok: true, state: buildStatePayload() });
    }

    if (req.method === "POST" && pathname === "/api/tracks/sync-phones") {
      const tracks = getAccountTracks();
      const updated = [];
      for (const tr of tracks) {
        if (!tr.profile_id) continue;
        const r = await fetchBossProfilePhone({ profileId: tr.profile_id, onLog: (m) => logEvent(m) }).catch(() => ({}));
        if (r?.phone) {
          updateAccountTrack(tr.track_key, { profile_name: r.phone });
          updated.push({ track_key: tr.track_key, phone: r.phone });
        }
      }
      return sendJson(res, 200, { ok: true, updated, state: buildStatePayload() });
    }

    const resumeSyncMatch = pathname.match(/^\/api\/resumes\/([AB])\/sync$/);
    if (req.method === "POST" && resumeSyncMatch) {
      const key = resumeSyncMatch[1];
      const body = await readBody(req).catch(() => ({}));
      const track = getAccountTracks().find((t) => t.track_key === key);
      const profileId = body.profileId || track?.profile_id || getActiveProfileId();
      const result = await syncResumeFromBoss(key, profileId, (m) => logEvent(m));
      if (result.status === "VERIFICATION_REQUIRED") {
        tripProfileBreaker(profileId, "同步简历时触发安全验证");
        broadcast("verification", result);
        return sendJson(res, 202, { ...result, state: buildStatePayload() });
      }
      saveResume(key, result.resume);
      return sendJson(res, 200, { ok: true, resume: result.resume, state: buildStatePayload() });
    }

    const resumeSaveMatch = pathname.match(/^\/api\/resumes\/([AB])$/);
    if (req.method === "POST" && resumeSaveMatch) {
      const key = resumeSaveMatch[1];
      const body = await readBody(req);
      const saved = saveResume(key, { ...body, source: "manual_edit" });
      logEvent(`已更新简历内容`);
      return sendJson(res, 200, { ok: true, resume: saved, state: buildStatePayload() });
    }

    if (req.method === "GET" && pathname === "/api/resume-image") {
      const meta = getResumeImageMeta();
      if (!meta.exists || !fs.existsSync(meta.filePath)) {
        return sendJson(res, 404, { error: "尚未配置图片简历" });
      }
      const ext = path.extname(meta.filePath).toLowerCase();
      const mime = ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : ext === ".webp" ? "image/webp" : "image/png";
      res.writeHead(200, {
        "Content-Type": mime,
        "Cache-Control": "no-cache",
      });
      fs.createReadStream(meta.filePath).pipe(res);
      return;
    }

    if (req.method === "GET" && pathname === "/api/resume-assets/source-pdf") {
      const pdfFile = path.join(RESUME_ASSETS_DIR, "resume-source.pdf");
      if (!fs.existsSync(pdfFile)) {
        return sendJson(res, 404, { error: "尚未保存源 PDF 简历" });
      }
      res.writeHead(200, {
        "Content-Type": "application/pdf",
        "Cache-Control": "no-cache",
      });
      fs.createReadStream(pdfFile).pipe(res);
      return;
    }

    if (req.method === "GET" && pathname === "/api/resume-assets/pdf-renderer") {
      const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>body{margin:0;background:#fff;}</style></head><body>
<script type="module">
const SOURCES = [
  ["https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.2.67/pdf.min.mjs", "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.2.67/pdf.worker.min.mjs"],
  ["https://unpkg.com/pdfjs-dist@4.2.67/build/pdf.min.mjs", "https://unpkg.com/pdfjs-dist@4.2.67/build/pdf.worker.min.mjs"]
];
async function run() {
  let pdfjs = null;
  for (const [libUrl, workerUrl] of SOURCES) {
    try {
      pdfjs = await import(libUrl);
      pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
      break;
    } catch {}
  }
  if (!pdfjs) throw new Error("PDF.js CDN unreachable");
  const resp = await fetch("/api/resume-assets/source-pdf?t=" + Date.now());
  if (!resp.ok) throw new Error("Source PDF missing");
  const buf = await resp.arrayBuffer();
  const doc = await pdfjs.getDocument({ data: buf }).promise;
  const scale = 2.4;
  const pageCanvases = [];
  let totalH = 0;
  let maxW = 0;
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const vp = page.getViewport({ scale });
    const c = document.createElement("canvas");
    c.width = Math.ceil(vp.width);
    c.height = Math.ceil(vp.height);
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, c.width, c.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    pageCanvases.push(c);
    maxW = Math.max(maxW, c.width);
    totalH += c.height + (p > 1 ? 16 : 0);
  }
  const out = document.createElement("canvas");
  out.width = maxW;
  out.height = totalH;
  const octx = out.getContext("2d");
  octx.fillStyle = "#ffffff";
  octx.fillRect(0, 0, out.width, out.height);
  let y = 0;
  for (let i = 0; i < pageCanvases.length; i++) {
    if (i > 0) y += 16;
    octx.drawImage(pageCanvases[i], Math.floor((maxW - pageCanvases[i].width) / 2), y);
    y += pageCanvases[i].height;
  }
  window.__PDF_PNG_WIDTH = out.width;
  window.__PDF_PNG_HEIGHT = out.height;
  window.__PDF_PNG_DATA_URL = out.toDataURL("image/png");
  window.__PDF_PNG_READY = true;
}
run().catch((e) => { window.__PDF_PNG_ERROR = String(e?.message || e); });
</script></body></html>`;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    if (req.method === "POST" && pathname === "/api/resume-assets/upload") {
      const body = await readBody(req, 25 * 1024 * 1024);
      const rawName = String(body.filename || "resume.pdf").trim();
      const b64 = String(body.dataBase64 || "").replace(/^data:[^;]+;base64,/, "");
      if (!b64) return sendJson(res, 400, { error: "未收到文件内容" });
      const buf = Buffer.from(b64, "base64");
      const ext = path.extname(rawName).toLowerCase();

      if ([".png", ".jpg", ".jpeg", ".webp"].includes(ext)) {
        const targetImgName = ext === ".jpg" || ext === ".jpeg" ? "resume-image.jpg" : "resume-image.png";
        const outImg = path.join(RESUME_ASSETS_DIR, targetImgName);
        fs.writeFileSync(outImg, buf);
        const meta = saveResumeImageMeta({
          source_name: rawName,
          image_file: targetImgName,
          bytes: buf.length,
        });
        logEvent(`已上传图片简历：${rawName}`);
        return sendJson(res, 200, { ok: true, resume_image: meta, state: buildStatePayload() });
      }

      if (ext === ".pdf") {
        const srcPdf = path.join(RESUME_ASSETS_DIR, "resume-source.pdf");
        const outPng = path.join(RESUME_ASSETS_DIR, "resume-image.png");
        fs.writeFileSync(srcPdf, buf);
        const rendered = await renderResumeImageViaEgo({
          pdfRenderUrl: `http://127.0.0.1:${PORT}/api/resume-assets/pdf-renderer`,
          fallbackHtmlUrl: `http://127.0.0.1:${PORT}/resume-print.html`,
          outputPath: outPng,
          onLog: (m) => logEvent(m),
        });
        const meta = saveResumeImageMeta({
          source_name: rawName,
          image_file: "resume-image.png",
          bytes: rendered.bytes,
          width: rendered.width,
          height: rendered.height,
        });
        return sendJson(res, 200, { ok: true, resume_image: meta, state: buildStatePayload() });
      }

      return sendJson(res, 400, { error: "仅支持 PDF、PNG、JPG 格式文件" });
    }

    if (req.method === "POST" && pathname === "/api/resume-assets/generate-from-online") {
      const outPng = path.join(RESUME_ASSETS_DIR, "resume-image.png");
      const srcPdf = path.join(RESUME_ASSETS_DIR, "resume-source.pdf");
      const hasPdf = fs.existsSync(srcPdf);
      const rendered = await renderResumeImageViaEgo({
        pdfRenderUrl: hasPdf ? `http://127.0.0.1:${PORT}/api/resume-assets/pdf-renderer` : "",
        fallbackHtmlUrl: `http://127.0.0.1:${PORT}/resume-print.html`,
        outputPath: outPng,
        onLog: (m) => logEvent(m),
      });
      const meta = saveResumeImageMeta({
        source_name: hasPdf ? "简历附件转高清长图.png" : "在线简历生成长图.png",
        image_file: "resume-image.png",
        bytes: rendered.bytes,
        width: rendered.width,
        height: rendered.height,
      });
      return sendJson(res, 200, { ok: true, resume_image: meta, state: buildStatePayload() });
    }

    if (req.method === "POST" && pathname === "/api/jobs/import") {
      const body = await readBody(req);
      const list = Array.isArray(body) ? body : Array.isArray(body.jobs) ? body.jobs : [body];
      if (body.runWebSearch !== false) {
        const settings = getSettings();
        const needSearch = list
          .filter(
            (j) =>
              j?.company_name &&
              !checkBlacklisted(j.company_name) &&
              evaluateJobEligibility(j, settings).eligible &&
              shouldTriggerWebSearch(j).required
          )
          .map((j) => j.company_name);
        if (needSearch.length > 0) {
          await searchCompaniesBatchIntel(needSearch, { profileId: getActiveProfileId(), onLog: (m) => logEvent(m) });
        }
      }
      const stored = [];
      for (const item of list) {
        if (!item?.company_name) continue;
        stored.push(await scoreAndStoreJob(item, { runWebSearch: false, useLlm: Boolean(body.useLlm) }));
      }
      logEvent(`已评估并入库 ${stored.length} 条岗位`);
      return sendJson(res, 200, { ok: true, jobs: stored, state: buildStatePayload() });
    }

    if (req.method === "POST" && pathname === "/api/jobs/scrape") {
      const body = await readBody(req);
      const settings = getSettings();
      const tracks = getAccountTracks();
      const profileId = body.profileId || getActiveProfileId(tracks);

      const breaker = isProfileBreakerActive(profileId);
      if (breaker && !body.overrideBreaker) {
        return sendJson(res, 429, {
          error: `🛡️ 当日防封熔断生效中：账号 ${profileId} 今日曾触发验证（${breaker.reason}），为防封号已暂停采集；若确认安全请先在“防封设置”手动解除熔断。`,
        });
      }

      const knownIds = body.skipExisting === false ? [] : listKnownExternalIds();
      const singleTargetMax = Math.max(1, Math.min(50, Number(body.maxJobs ?? settings.scrape_max_jobs ?? 10)));
      const bossFilters = resolveBossFilterParams(settings);
      const fallbackWatchlist = parseWatchlistKeywords(settings);
      const singleKw = String(body.query || settings.search_query || fallbackWatchlist[0] || "").trim();
      if (!singleKw) {
        return sendJson(res, 400, { error: "请输入要采集的岗位关键词" });
      }
      const targetCity = body.city || settings.search_city || "100010000";
      const cityObj = findBossCityByCode(targetCity);
      const targetCityName = cityObj ? cityObj.name : (settings.search_city_name || "");
      const jobProfilePreset = settings.job_profile_preset || (settings.filter_exclude_non_qa === "false" ? "general" : "qa_ai");
      const excludeNonQa = jobProfilePreset === "qa_ai" && settings.filter_exclude_non_qa !== "false";
      const customExcludeKeywords = parseKeywordList(settings.custom_exclude_keywords);
      const scrapeRes = await scrapeBossJobs({
        profileId,
        query: singleKw,
        city: targetCity,
        maxJobs: singleTargetMax,
        minHrActive: body.minHrActive || settings.min_hr_active || "week",
        minDelayMs: body.minDelayMs ?? settings.delay_min_ms ?? 4500,
        maxDelayMs: body.maxDelayMs ?? settings.delay_max_ms ?? 8500,
        existingIds: knownIds,
        skipExisting: body.skipExisting !== false,
        filterMinSalaryK: settings.filter_min_salary_k === "" || settings.filter_min_salary_k == null ? 0 : Number(settings.filter_min_salary_k),
        excludeIntern: settings.filter_exclude_intern !== "false",
        excludeNonQa,
        jobProfilePreset,
        customExcludeKeywords,
        targetCityName,
        ...bossFilters,
        maxClicksPerStep: Math.min(55, singleTargetMax + 5),
        onLog: (m) => logEvent(m),
      });

      const scrapedJobs = scrapeRes.jobs || [];
      if (settings.auto_web_search !== "false" && scrapedJobs.length > 0) {
        const needSearch = scrapedJobs
          .filter(
            (j) =>
              j?.company_name &&
              !checkBlacklisted(j.company_name) &&
              evaluateJobEligibility(j, settings).eligible &&
              shouldTriggerWebSearch(j).required
          )
          .map((j) => j.company_name);
        if (needSearch.length > 0) {
          await searchCompaniesBatchIntel(needSearch, { profileId, onLog: (m) => logEvent(m) });
        }
      }

      const singleMax = Number(body.maxJobs ?? settings.scrape_max_jobs ?? 8);
      const startedSingle = new Date().toISOString();
      const batch = await storeScrapedBatch(scrapedJobs, { profileId, query: singleKw });
      const savedJobs = batch.saved;
      await autoComputeCommuteForJobs(savedJobs, (m, lvl) => logEvent(m, lvl));
      recordPatrolRun({
        run_date: new Date().toLocaleDateString("sv-SE"),
        mode: "SINGLE",
        profiles: [profileId],
        keywords: [singleKw],
        planned_quota: singleMax,
        scanned_count: batch.saved.length,
        new_count: batch.newCount,
        kept_count: batch.keptCount,
        filtered_count: batch.filteredCount,
        status: scrapeRes.status === "VERIFICATION_REQUIRED" ? "VERIFICATION_REQUIRED" : "OK",
        summary: `${new Date().toLocaleString("zh-CN", { hour12: false })} · 单词采集「${singleKw}」(${profileId}) 扫描 ${batch.saved.length} 条 · 新增 ${batch.newCount} · 留下 ${batch.keptCount}`,
        details: [{ profile_id: profileId, keyword: singleKw, scanned: batch.saved.length, new_count: batch.newCount, kept: batch.keptCount, ...earlyStopMeta(scrapeRes) }],
        started_at: startedSingle,
        finished_at: new Date().toISOString(),
      });

      if (scrapeRes.status === "VERIFICATION_REQUIRED") {
        tripProfileBreaker(profileId, "采集岗位过程中触发安全验证");
        broadcast("verification", scrapeRes);
        return sendJson(res, 202, {
          status: "VERIFICATION_REQUIRED",
          taskSpaceId: scrapeRes.taskSpaceId,
          url: scrapeRes.url,
          savedCount: savedJobs.length,
          state: buildStatePayload(),
        });
      }
      return sendJson(res, 200, { ok: true, savedCount: savedJobs.length, state: buildStatePayload() });
    }

    if (req.method === "POST" && pathname === "/api/jobs/patrol") {
      const body = await readBody(req).catch(() => ({}));
      const resPatrol = await runDailyPatrol({
        keywords: body.keywords,
        city: body.city,
        maxPerKeyword: body.maxPerKeyword,
        minHrActive: body.minHrActive,
        scanMode: body.scanMode,
        profileId: body.profileId,
      });
      if (resPatrol.status === "VERIFICATION_REQUIRED") {
        return sendJson(res, 202, { ...resPatrol, state: buildStatePayload() });
      }
      return sendJson(res, 200, { ok: true, ...resPatrol, state: buildStatePayload() });
    }

    if (req.method === "POST" && pathname === "/api/jobs/re-evaluate-all") {
      const jobs = listJobs();
      let passCount = 0;
      for (const j of jobs) {
        const updated = await scoreAndStoreJob(j, { runWebSearch: false });
        if ((updated.filter_status || "PASS") === "PASS") passCount++;
      }
      logEvent(`已按精筛规则与当前主简历重算全部 ${jobs.length} 条岗位（保留精选 ${passCount} 条，过滤杂岗 ${jobs.length - passCount} 条）`);
      return sendJson(res, 200, { ok: true, count: jobs.length, passCount, state: buildStatePayload() });
    }

    if (req.method === "POST" && pathname === "/api/jobs/purge-filtered") {
      const removed = purgeFilteredJobs();
      logEvent(`已从本地库清理 ${removed} 条已过滤杂岗`);
      return sendJson(res, 200, { ok: true, removed, state: buildStatePayload() });
    }

    if (req.method === "POST" && pathname === "/api/jobs/enrich-commute") {
      const body = await readBody(req).catch(() => ({}));
      const settings = getSettings();
      const homeAddress = (body.home_address || settings.home_address || "").trim();
      const homeCity = (body.home_city || settings.home_city || settings.search_city_name || "").replace(/全国/, "").trim() || "广州";
      if (!homeAddress) {
        return sendJson(res, 400, { error: "请先在「巡检计划与设置」填写你的居住地址后再测算通勤" });
      }
      const all = listJobs();
      const candidates = Array.isArray(body.jobIds) && body.jobIds.length
        ? all.filter((j) => body.jobIds.includes(j.id))
        : all.filter(
            (j) =>
              (j.filter_status || "PASS") === "PASS" &&
              (body.force || j.commute?.status !== "DONE" || j.commute?.home_address !== homeAddress)
          );
      if (candidates.length === 0) {
        return sendJson(res, 200, { ok: true, updated: 0, state: buildStatePayload() });
      }
      const resEnrich = await enrichJobDetailsAndCommuteViaEgo({
        jobs: candidates,
        homeAddress,
        homeCity,
        fetchMissingAddress: body.fetchMissingAddress !== false,
        onLog: (m) => logEvent(m),
      });
      for (const item of resEnrich.items) {
        updateJobRouting(item.id, {
          work_address: item.work_address || undefined,
          longitude: item.longitude ?? undefined,
          latitude: item.latitude ?? undefined,
          commute: item.commute,
        });
      }
      return sendJson(res, 200, {
        ok: true,
        updated: resEnrich.items.length,
        homeResolved: resEnrich.homeResolved,
        state: buildStatePayload(),
      });
    }

    const commuteOneMatch = pathname.match(/^\/api\/jobs\/(\d+)\/commute$/);
    if (req.method === "POST" && commuteOneMatch) {
      const job = getJob(Number(commuteOneMatch[1]));
      if (!job) return sendJson(res, 404, { error: "岗位不存在" });
      const body = await readBody(req).catch(() => ({}));
      const settings = getSettings();
      const homeAddress = (body.home_address || settings.home_address || "").trim();
      const homeCity = (body.home_city || settings.home_city || settings.search_city_name || "").replace(/全国/, "").trim() || "广州";
      if (!homeAddress) {
        return sendJson(res, 400, { error: "请先在「巡检计划与设置」填写居住地址" });
      }
      const resEnrich = await enrichJobDetailsAndCommuteViaEgo({
        jobs: [job],
        homeAddress,
        homeCity,
        fetchMissingAddress: !job.work_address || Boolean(body.forceAddress),
        onLog: (m) => logEvent(m),
      });
      const item = resEnrich.items[0];
      if (item) {
        updateJobRouting(job.id, {
          work_address: item.work_address || undefined,
          longitude: item.longitude ?? undefined,
          latitude: item.latitude ?? undefined,
          commute: item.commute,
        });
      }
      return sendJson(res, 200, { ok: true, job: getJob(job.id), state: buildStatePayload() });
    }

    const overrideMatch = pathname.match(/^\/api\/jobs\/(\d+)\/override-filter$/);
    if (req.method === "POST" && overrideMatch) {
      const job = getJob(Number(overrideMatch[1]));
      if (!job) return sendJson(res, 404, { error: "岗位不存在" });
      const body = await readBody(req).catch(() => ({}));
      const nextStatus = body.filter_status === "FILTERED" ? "FILTERED" : "PASS";
      const nextReason = nextStatus === "PASS" ? "人工放行" : (body.filter_reason || "手动标记为杂岗过滤");
      const updated = updateJobRouting(job.id, {
        filter_status: nextStatus,
        filter_reason: nextReason,
      });
      if (nextStatus === "PASS") {
        await scoreAndStoreJob(updated, { runWebSearch: false });
      }
      logEvent(nextStatus === "PASS" ? `已放行「${job.job_title} · ${job.company_name}」回到精选池` : `已手动过滤「${job.job_title}」`);
      return sendJson(res, 200, { ok: true, job: getJob(job.id), state: buildStatePayload() });
    }

    const intelMatch = pathname.match(/^\/api\/jobs\/(\d+)\/intel$/);
    if (req.method === "POST" && intelMatch) {
      const job = getJob(Number(intelMatch[1]));
      if (!job) return sendJson(res, 404, { error: "岗位不存在" });
      logEvent(`正在联网补查「${job.company_name}」背调与个税舆情...`);
      await searchCompanyBackgroundIntel(job.company_name, { force: true });
      const updated = await scoreAndStoreJob(job, { runWebSearch: false });
      return sendJson(res, 200, { ok: true, job: updated, state: buildStatePayload() });
    }

    const evalMatch = pathname.match(/^\/api\/jobs\/(\d+)\/evaluate$/);
    if (req.method === "POST" && evalMatch) {
      const job = getJob(Number(evalMatch[1]));
      if (!job) return sendJson(res, 404, { error: "岗位不存在" });
      const body = await readBody(req).catch(() => ({}));
      const settings = getSettings();
      const resume = getPrimaryResume(body.trackKey || null);
      const intel = getCompanyIntel(job.company_name);
      const blacklisted = checkBlacklisted(job.company_name);
      const risk = evaluateJobRisk(job, intel, { blacklisted });
      let match = matchResumeToJob({ ...job, ...risk }, resume, settings);
      if (body.useLlm !== false && match.eligibility?.eligible && isLlmConfigured()) {
        match = await refineMatchWithLlm({ ...job, ...risk }, resume, match);
      }
      const tracks = getAccountTracks();
      const targetProfile =
        body.profileId ||
        getActiveProfileId(tracks);
      const manualRestored = job.filter_reason === "人工放行";
      const refreshed = upsertJob({
        ...job,
        manual_track: body.trackKey || job.manual_track,
        assigned_profile_id: targetProfile,
        risk_score: risk.risk_score,
        zone: risk.zone,
        recommended_track: risk.recommended_track,
        evidence: risk.evidence,
        match_score: match.match_score,
        apply_advice: manualRestored && match.apply_advice === "LOW_FIT" ? "REVISE_FIRST" : match.apply_advice,
        filter_status: manualRestored ? "PASS" : (match.eligibility?.filter_status || "PASS"),
        filter_reason: manualRestored ? "人工放行" : (match.eligibility?.filter_reason || ""),
        matched_query: job.matched_query || "",
        match: pickMatchPayload(match),
        tailored_resume: match.tailored_resume,
        custom_greeting: match.custom_greeting,
      });
      return sendJson(res, 200, { ok: true, job: refreshed, state: buildStatePayload() });
    }

    const openChromeMatch = pathname.match(/^\/api\/jobs\/(\d+)\/open-chrome$/);
    if (req.method === "POST" && openChromeMatch) {
      const job = getJob(Number(openChromeMatch[1]));
      if (!job) return sendJson(res, 404, { error: "岗位不存在" });
      const targetUrl = job.job_url && /^https?:\/\//i.test(job.job_url)
        ? job.job_url
        : `https://www.zhipin.com/web/geek/jobs?query=${encodeURIComponent(`${job.company_name} ${job.job_title}`.trim())}`;
      const opened = openUrlInGoogleChrome(targetUrl);
      logEvent(`🌐 已用 ${opened.browser} 打开「${job.company_name} · ${job.job_title}」`);
      return sendJson(res, 200, { ok: true, ...opened });
    }

    const openMatch = pathname.match(/^\/api\/jobs\/(\d+)\/open$/);
    if (req.method === "POST" && openMatch) {
      const job = getJob(Number(openMatch[1]));
      if (!job) return sendJson(res, 404, { error: "岗位不存在" });
      const body = await readBody(req).catch(() => ({}));
      const tracks = getAccountTracks();
      const profileId = body.profileId || getActiveProfileId(tracks);
      const resOpen = await openBossJobPage({
        profileId,
        jobUrl: job.job_url,
        companyName: job.company_name,
        jobTitle: job.job_title,
        onLog: (m) => logEvent(m),
      });
      return sendJson(res, 200, { ok: true, open: resOpen, state: buildStatePayload() });
    }

    const pdfMatch = pathname.match(/^\/api\/jobs\/(\d+)\/pdf$/);
    if (req.method === "POST" && pdfMatch) {
      const job = getJob(Number(pdfMatch[1]));
      if (!job) return sendJson(res, 404, { error: "岗位不存在" });
      const body = await readBody(req).catch(() => ({}));
      const primary = getPrimaryResume(body.trackKey || null);
      const trackKey = primary?.track_key || "A";
      const safeCompany = job.company_name.replace(/[\\/:*?"<>|\s]+/g, "_").slice(0, 32);
      const filename = `resume-${job.id}-${trackKey}-${safeCompany}.pdf`;
      const outputPath = path.join(PDF_DIR, filename);
      const renderUrl = `http://127.0.0.1:${PORT}/resume-print.html?jobId=${job.id}&track=${encodeURIComponent(trackKey)}`;
      const resPdf = await generateResumePdfViaEgo({ renderUrl, outputPath, onLog: (m) => logEvent(m) });
      return sendJson(res, 200, {
        ok: true,
        filename,
        download_url: `/api/pdfs/${encodeURIComponent(filename)}`,
        bytes: resPdf.bytes,
      });
    }

    const pdfGetMatch = pathname.match(/^\/api\/pdfs\/([^/]+)$/);
    if (req.method === "GET" && pdfGetMatch) {
      const file = path.basename(decodeURIComponent(pdfGetMatch[1]));
      const target = path.join(PDF_DIR, file);
      if (!target.startsWith(PDF_DIR) || !fs.existsSync(target)) {
        return sendJson(res, 404, { error: "PDF 文件不存在" });
      }
      res.writeHead(200, {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="tailored-resume.pdf"; filename*=UTF-8''${encodeURIComponent(file)}`,
      });
      fs.createReadStream(target).pipe(res);
      return;
    }

    if (req.method === "POST" && pathname === "/api/jobs/batch-favorite") {
      const body = await readBody(req).catch(() => ({}));
      const isFav = body.is_favorite !== false;
      const updated = setJobsFavoriteBatch(body.jobIds || [], isFav);
      logEvent(isFav ? `⭐ 已批量收藏 ${updated} 个岗位` : `已取消收藏 ${updated} 个岗位`);
      return sendJson(res, 200, { ok: true, updated, state: buildStatePayload() });
    }

    if (req.method === "PATCH" && jobDetailMatch) {
      const job = getJob(Number(jobDetailMatch[1]));
      if (!job) return sendJson(res, 404, { error: "岗位不存在" });
      const body = await readBody(req);
      let assignedProfile = body.assigned_profile_id;
      if (body.manual_track === "A" || body.manual_track === "B") {
        const trackObj = getAccountTracks().find((t) => t.track_key === body.manual_track);
        assignedProfile = trackObj?.profile_id || null;
      }
      let nextStatusFromStage = body.status;
      if (!nextStatusFromStage && body.boss_stage) {
        if (body.boss_stage === "INTERVIEW") nextStatusFromStage = "INTERVIEW";
        else if (body.boss_stage === "NOT_INTERESTED") nextStatusFromStage = "REJECTED";
        else if (job.status === "REJECTED" || job.status === "INTERVIEW") nextStatusFromStage = "REPLIED";
      }
      const updated = updateJobRouting(job.id, {
        manual_track: body.manual_track,
        assigned_profile_id: assignedProfile,
        custom_greeting: body.custom_greeting,
        status: nextStatusFromStage,
        notes: body.notes,
        tailored_resume: body.tailored_resume,
        boss_stage: body.boss_stage,
        boss_unread_count: body.boss_unread_count,
        is_favorite: body.is_favorite,
      });
      if (body.status && ["DELIVERED", "REPLIED", "INTERVIEW"].includes(body.status)) {
        const hasLog = listDeliveryLogs(300).some((l) => l.job_id === job.id && l.status === "DELIVERED");
        if (!hasLog) {
          const tTrack = getAccountTracks().find((t) => t.profile_id === (updated.assigned_profile_id || job.assigned_profile_id)) || getAccountTracks()[0];
          const imgStatus = updated.tailored_resume?.image_delivery || "NONE";
          addDeliveryLog({
            job_id: job.id,
            company_name: job.company_name,
            job_title: job.job_title,
            track_key: tTrack?.track_key || "A",
            profile_id: getActiveProfileId(),
            action: "MANUAL_SYNC",
            greeting_text: updated.custom_greeting || job.custom_greeting || "",
            text_sent: true,
            image_sent: imgStatus === "SENT",
            image_status: imgStatus,
            status: "DELIVERED",
            detail: `手动确认已沟通（状态：${body.status}）`,
          });
        }
      }
      if (body.lightweight) {
        return sendJson(res, 200, { ok: true, job: updated });
      }
      return sendJson(res, 200, { ok: true, job: updated, state: buildStatePayload() });
    }

    if (req.method === "POST" && pathname === "/api/deliveries/sync-boss") {
      const body = await readBody(req).catch(() => ({}));
      const tracks = getAccountTracks();
      const targetProfiles = [body.profileId || getActiveProfileId(tracks)];
      const allJobs = listJobs();
      const existingLogs = listDeliveryLogs(400);
      let syncedCount = 0;
      let updatedCount = 0;
      const matchedCompanies = [];

      for (const pid of targetProfiles) {
        const tTrack = tracks.find((t) => t.profile_id === pid) || tracks[0];
        if (tTrack && !/^1[3-9]\d/.test(tTrack.profile_name || "")) {
          const phoneRes = await fetchBossProfilePhone({ profileId: pid, onLog: (m) => logEvent(m) }).catch(() => ({}));
          if (phoneRes?.phone) {
            updateAccountTrack(tTrack.track_key, { profile_name: phoneRes.phone });
            tTrack.profile_name = phoneRes.phone;
          }
        }
        const resSync = await syncBossContactedChats({
          profileId: pid,
          maxItems: 60,
          onLog: (m) => logEvent(m),
        });
        if (resSync.status === "VERIFICATION_REQUIRED") {
          return sendJson(res, resSync.taskSpaceId ? 202 : 200, { ...resSync, syncedCount, updatedCount, state: buildStatePayload() });
        }
        for (const ch of resSync.chats || []) {
          let mj = pickBestMatchedJobForChat(allJobs, existingLogs, ch, pid);
          if (!mj && ch.company_name) {
            const synthExtId = ch.external_id || `boss-chat::${ch.company_name}::${ch.recruiter_name || "HR"}`;
            mj = upsertJob({
              external_id: synthExtId,
              job_title: ch.job_title || `${ch.recruiter_name || "HR"} 沟通岗位`,
              company_name: ch.company_name,
              salary_range: ch.salary_range || "",
              city: ch.city || "",
              recruiter_name: ch.recruiter_name || "",
              job_url: ch.external_id ? `https://www.zhipin.com/job_detail/${ch.external_id}.html` : "https://www.zhipin.com/web/geek/chat",
              source_profile_id: pid,
              assigned_profile_id: pid,
              filter_status: "CHAT_ONLY",
              filter_reason: "来自Boss聊天同步（非本地巡检岗）",
              status: ch.hr_replied ? "REPLIED" : "DELIVERED",
            });
            allJobs.unshift(mj);
          }
          if (!mj) continue;
          const titlePatch = ch.job_title && mj.filter_status === "CHAT_ONLY" && ch.job_title !== mj.job_title ? ch.job_title : undefined;
          const matchedJobs = [mj];
          for (const mjItem of matchedJobs) {
            const existingRow = existingLogs.find((l) => l.job_id === mj.id && l.status === "DELIVERED");
            const nextStatus = ch.hr_replied ? "REPLIED" : "DELIVERED";
            const prevMsgs = Array.isArray(mj.chat_messages) ? [...mj.chat_messages] : [];
            const lastText = String(ch.last_msg || "").trim();
            const isImgMsg = /^\[图片(?:消息|简历)?\]$/.test(lastText);
            const hasLastInThread = lastText && prevMsgs.some((m) => m.text === lastText);
            const nextMsgs = lastText && !hasLastInThread
              ? [...prevMsgs, { sender: ch.hr_replied ? "HR" : "ME", time: "最新", text: lastText, ...(isImgMsg ? { kind: "image" } : {}) }]
              : prevMsgs;

            const unreadCnt = Number(ch.unread_count || 0);
            const statusChanged = mj.status === "NEW" || mj.status === "PREPARED" || (ch.hr_replied && mj.status === "DELIVERED");
            const unreadChanged = Number(mj.boss_unread_count || 0) !== unreadCnt;
            let inferredStage = ch.boss_stage || mj.boss_stage || "";
            if (inferredStage === "INTERVIEW" && mj.status !== "INTERVIEW" && (!ch.boss_stage || ch.boss_stage !== "INTERVIEW")) {
              // 纠正历史误判（如 HR 开场白含“线上面试，有意可发简历”导致的假有面试）
              inferredStage = ch.boss_stage || (ch.hr_replied && !prevMsgs.some((m) => m.sender === "ME") ? "NEW_GREET" : "CHATTING");
            }
            if (!inferredStage) {
              if (mj.status === "INTERVIEW") inferredStage = "INTERVIEW";
              else if (/暂不合适|已招满|暂不考虑|感谢投递/.test(lastText)) inferredStage = "NOT_INTERESTED";
              else if (ch.hr_replied && !prevMsgs.some((m) => m.sender === "ME")) inferredStage = "NEW_GREET";
              else inferredStage = "CHATTING";
            }
            if (statusChanged || nextMsgs.length !== prevMsgs.length || unreadChanged || inferredStage !== (mj.boss_stage || "") || titlePatch) {
              updateJobRouting(mj.id, {
                assigned_profile_id: pid,
                job_title: titlePatch,
                salary_range: mj.filter_status === "CHAT_ONLY" ? ch.salary_range : undefined,
                city: mj.filter_status === "CHAT_ONLY" ? ch.city : undefined,
                status: statusChanged ? nextStatus : undefined,
                chat_messages: nextMsgs.length !== prevMsgs.length ? nextMsgs : undefined,
                boss_unread_count: unreadCnt,
                boss_stage: inferredStage,
              });
              if (titlePatch) mj.job_title = titlePatch;
            }
            const detailText = `从 Boss 历史聊天同步：${ch.recruiter_name || "HR"}${ch.hr_replied ? "（HR已回复）" : ""}${lastText ? ` · 最近消息「${lastText.slice(0, 40)}」` : ""}`;
            if (!existingRow) {
              const logRow = addDeliveryLog({
                job_id: mj.id,
                company_name: mj.company_name,
                job_title: mj.job_title,
                track_key: tTrack?.track_key || "A",
                profile_id: pid,
                action: "BOSS_HISTORY_SYNC",
                greeting_text: lastText,
                text_sent: true,
                image_sent: false,
                image_status: mj.tailored_resume?.image_delivery || "NONE",
                status: "DELIVERED",
                detail: detailText,
              });
              existingLogs.unshift(logRow);
              syncedCount++;
              matchedCompanies.push(`${mj.company_name}·${mj.job_title}`);
            } else if (existingRow.greeting_text !== lastText || existingRow.detail !== detailText || statusChanged) {
              updateDeliveryLogSnapshot(existingRow.id, {
                greeting_text: lastText || existingRow.greeting_text,
                detail: detailText,
              });
              updatedCount++;
              matchedCompanies.push(`${mj.company_name}·${mj.job_title}`);
            }
          }
        }
      }
      logEvent(`🔄 同步完成：新增 ${syncedCount} 家、更新 ${updatedCount} 条最新对话/回复状态`);
      return sendJson(res, 200, { ok: true, syncedCount, updatedCount, matchedCompanies: [...new Set(matchedCompanies)], state: buildStatePayload() });
    }

    if (req.method === "GET" && pathname === "/api/platforms/status") {
      return sendJson(res, 200, {
        ok: true,
        platform_defs: PLATFORM_DEFS,
        platforms: listPlatformSyncStates(),
        unnotified_events: listSyncEvents({ unnotifiedOnly: true, limit: 50 }),
      });
    }

    const clearPlatBreakerMatch = pathname.match(/^\/api\/platforms\/([a-z0-9_-]+)\/clear-breaker$/i);
    if (req.method === "POST" && clearPlatBreakerMatch) {
      const plat = String(clearPlatBreakerMatch[1] || "").toLowerCase();
      if (!VALID_PLATFORMS.has(plat)) {
        return sendJson(res, 400, { error: `不支持的平台标识：${plat}` });
      }
      clearPlatformBreaker(plat);
      logEvent(`已手动解除【${platformLabel(plat)}】今日熔断`);
      return sendJson(res, 200, {
        ok: true,
        platform: plat,
        platforms_status: listPlatformSyncStates(),
        state: buildStatePayload(),
      });
    }

    if (req.method === "GET" && pathname === "/api/sync-events") {
      const unnotifiedOnly = url.searchParams.get("unnotified") === "1" || url.searchParams.get("unnotified") === "true";
      const platform = url.searchParams.get("platform") || null;
      const limit = Number(url.searchParams.get("limit") || 100);
      return sendJson(res, 200, {
        ok: true,
        events: listSyncEvents({ unnotifiedOnly, platform, limit }),
      });
    }

    if (req.method === "POST" && pathname === "/api/sync-events/ack") {
      const body = await readBody(req).catch(() => ({}));
      const ids = body.all
        ? listSyncEvents({ unnotifiedOnly: true, limit: 200 }).map((e) => e.id)
        : (Array.isArray(body.eventIds) ? body.eventIds : []);
      const acked = ackSyncEvents(ids);
      return sendJson(res, 200, {
        ok: true,
        acked,
        unnotified_events: listSyncEvents({ unnotifiedOnly: true, limit: 50 }),
      });
    }

    if (req.method === "POST" && pathname === "/api/deliveries/sync-platforms") {
      const body = await readBody(req).catch(() => ({}));
      const mode = body.mode === "scheduled" ? "scheduled" : "interactive";
      const platforms = Array.isArray(body.platforms) && body.platforms.length > 0
        ? body.platforms
        : PLATFORM_DEFS.map((d) => d.platform);
      const result = await syncPlatforms({
        platforms,
        mode,
        profileId: body.profileId || getActiveProfileId(),
        skipBroken: body.skipBroken !== false,
        onLog: (m, lvl) => logEvent(m, lvl),
      });
      if (result.changed) {
        logEvent(`🔔 多平台同步发现 ${result.new_events.length} 条新变化`);
      } else {
        logEvent(`🔄 多平台只读同步完成，无新增变化`);
      }
      if (body.lightweight) {
        return sendJson(res, 200, result);
      }
      return sendJson(res, 200, { ...result, state: buildStatePayload() });
    }

    const chatSyncMatch = pathname.match(/^\/api\/jobs\/(\d+)\/chat\/sync$/);
    if (req.method === "POST" && chatSyncMatch) {
      const job = getJob(Number(chatSyncMatch[1]));
      if (!job) return sendJson(res, 404, { error: "岗位不存在" });
      const body = await readBody(req).catch(() => ({}));
      const tracks = getAccountTracks();
      const settings = getSettings();
      const profileId = body.profileId || getActiveProfileId(tracks);
      const trackKey = tracks.find((t) => t.profile_id === profileId)?.track_key || job.manual_track || settings.primary_resume_track || "A";
      const resume = getResumeByTrack(trackKey) || getPrimaryResume();

      const chatRes = await fetchBossConversationMessages({
        profileId,
        companyName: job.company_name,
        jobTitle: job.job_title,
        externalId: job.external_id,
        onLog: (m) => logEvent(m),
      });
      if (chatRes.status === "VERIFICATION_REQUIRED") {
        return sendJson(res, 202, { ...chatRes, state: buildStatePayload() });
      }
      const fetchedMessages = chatRes.status === "OK" && Array.isArray(chatRes.messages) ? chatRes.messages : [];
      const syncNowIso = new Date().toISOString();
      const messages = fetchedMessages.length
        ? mergeChatMessages(job.chat_messages || [], fetchedMessages, {
          referenceDate: syncNowIso,
          fetchedAt: syncNowIso,
        })
        : (job.chat_messages || []);
      const hasHrReply = messages.some((m) => m.sender === "HR");
      const nextStatus = hasHrReply && ["NEW", "PREPARED", "DELIVERED"].includes(job.status) ? "REPLIED" : undefined;
      const updatedJob = updateJobRouting(job.id, {
        assigned_profile_id: profileId,
        status: nextStatus,
        chat_messages: messages,
        boss_unread_count: 0,
      });
      const advice = await generateContextualReplies({
        job: updatedJob,
        resume,
        messages,
        customHint: body.customHint || "",
        settings,
      });
      return sendJson(res, 200, {
        ok: true,
        chatStatus: chatRes.status,
        message: chatRes.message || "",
        messages,
        canSendImage: Boolean(chatRes.canSendImage),
        advice,
        state: buildStatePayload(),
      });
    }

    const chatSuggestMatch = pathname.match(/^\/api\/jobs\/(\d+)\/chat\/suggest$/);
    if (req.method === "POST" && chatSuggestMatch) {
      const job = getJob(Number(chatSuggestMatch[1]));
      if (!job) return sendJson(res, 404, { error: "岗位不存在" });
      const body = await readBody(req).catch(() => ({}));
      const tracks = getAccountTracks();
      const settings = getSettings();
      const profileId = body.profileId || getActiveProfileId(tracks);
      const trackKey = tracks.find((t) => t.profile_id === profileId)?.track_key || job.manual_track || settings.primary_resume_track || "A";
      const resume = getResumeByTrack(trackKey) || getPrimaryResume();
      const messages = Array.isArray(body.messages) ? body.messages : (job.chat_messages || []);
      const startedAt = Date.now();
      const advice = body.scenario === "yesterday_unread"
        ? await generateYesterdayUnreadFollowup({
            job,
            resume,
            messages,
            settings,
          })
        : await generateContextualReplies({
            job,
            resume,
            messages,
            customHint: body.customHint || "",
            settings,
          });
      if (advice && advice.used_llm) {
        advice.elapsed_ms = Date.now() - startedAt;
        advice.generated_at = new Date().toISOString();
      }
      return sendJson(res, 200, { ok: true, advice });
    }

    const unreadSendMatch = pathname.match(/^\/api\/jobs\/(\d+)\/unread-followup\/send$/);
    if (req.method === "POST" && unreadSendMatch) {
      const job = getJob(Number(unreadSendMatch[1]));
      if (!job) return sendJson(res, 404, { error: "岗位不存在" });
      const body = await readBody(req);
      const tracks = getAccountTracks();
      const profileId = body.profileId || getActiveProfileId(tracks);
      const rawDb = getRawDb();
      ensureUnreadFollowupSchema(rawDb);
      const nowMs = Number(process.env.OFFERROUTER_TEST_NOW_MS) || Date.now();
      const breakerActive = Boolean(isProfileBreakerActive(profileId));
      const testMode = process.env.OFFERROUTER_TEST_UNREAD_DRIVER || "";
      const recheckFn = async (curJob) => {
        if (testMode === "mock") {
          const fresh = getJob(curJob.id) || curJob;
          if (body.mockRecheckBehavior === "risk") {
            throw new Error("VERIFICATION_REQUIRED: 触发安全验证");
          }
          if (Array.isArray(body.mockRecheckMessages)) {
            const updated = updateJobRouting(curJob.id, { chat_messages: body.mockRecheckMessages });
            return { ok: true, job: updated || { ...fresh, chat_messages: body.mockRecheckMessages }, messages: body.mockRecheckMessages };
          }
          return { ok: true, job: fresh, messages: fresh.chat_messages || [] };
        }
        const chatRes = await fetchBossChatMessages({
          profileId,
          companyName: curJob.company_name,
          jobTitle: curJob.job_title,
          externalId: curJob.external_id,
          recruiterName: curJob.recruiter_name,
          onLog: (m) => logEvent(m),
        });
        if (chatRes?.status === "VERIFICATION_REQUIRED") {
          throw new Error("VERIFICATION_REQUIRED: 触发安全验证");
        }
        const prevMsgs = Array.isArray(curJob.chat_messages) ? curJob.chat_messages : [];
        const fetched = Array.isArray(chatRes?.messages) ? chatRes.messages : [];
        const merged = fetched.length ? mergeChatMessages(prevMsgs, fetched) : prevMsgs;
        const updated = updateJobRouting(curJob.id, { chat_messages: merged }) || { ...curJob, chat_messages: merged };
        return { ok: true, job: updated, messages: merged };
      };
      const sendFn = async ({ job: curJob, replyText }) => {
        if (testMode === "mock") {
          if (body.mockSendBehavior === "unknown") {
            return { ok: false, status: "UNKNOWN", textSent: false, message: "模拟回执未知" };
          }
          if (body.mockSendBehavior === "risk") {
            return { ok: false, status: "VERIFICATION_REQUIRED", textSent: false, message: "模拟风控拦截" };
          }
          return { ok: true, status: "SENT", textSent: true, imageSent: false, receipt: "未读", message: "模拟已发送" };
        }
        const sendRes = await sendBossReplyMessage({
          profileId,
          companyName: curJob.company_name,
          jobTitle: curJob.job_title,
          externalId: curJob.external_id,
          replyText,
          sendImageResume: false,
          imagePath: "",
          onLog: (m) => logEvent(m),
        });
        return {
          ok: Boolean(sendRes?.textSent),
          status: sendRes?.status || (sendRes?.textSent ? "SENT" : "UNKNOWN"),
          textSent: Boolean(sendRes?.textSent),
          imageSent: false,
          receipt: sendRes?.receipt || "",
          message: sendRes?.message || "",
        };
      };
      const persistSentMessageFn = async ({ job: curJob, replyText, sendResult }) => {
        const prevMsgs = Array.isArray(curJob.chat_messages) ? [...curJob.chat_messages] : [];
        const sentMs = nowMs;
        const nextMsg = {
          sender: "ME",
          text: replyText,
          kind: "text",
          time: new Date(sentMs).toISOString(),
          time_raw: new Date(sentMs).toISOString(),
          msg_ts_ms: sentMs,
          time_precision: "exact",
          receipt: sendResult?.receipt || "送达",
          is_unread_followup: true,
        };
        const merged = [...prevMsgs, nextMsg];
        const updated = updateJobRouting(curJob.id, { chat_messages: merged }) || { ...curJob, chat_messages: merged };
        return { job: updated, messages: merged };
      };
      const result = await executeYesterdayUnreadSend({
        sqliteDb: rawDb,
        job,
        profileId,
        replyText: String(body.replyText || ""),
        confirmed: body.confirmed === true,
        expectedMessages: body.expectedMessages,
        recheckFn,
        sendFn,
        persistSentMessageFn,
        nowMs,
        breakerActive,
      });
      return sendJson(res, result.statusCode || (result.ok ? 200 : 409), {
        ...result,
        state: buildStatePayload(),
      });
    }

    const chatSendMatch = pathname.match(/^\/api\/jobs\/(\d+)\/chat\/send$/);
    if (req.method === "POST" && chatSendMatch) {
      const job = getJob(Number(chatSendMatch[1]));
      if (!job) return sendJson(res, 404, { error: "岗位不存在" });
      const body = await readBody(req);
      const replyText = String(body.replyText || "").trim();
      const sendImageResume = Boolean(body.sendImageResume);
      if (!replyText && !sendImageResume) {
        return sendJson(res, 400, { error: "请先输入回复内容或勾选发送图片简历" });
      }
      const tracks = getAccountTracks();
      const settings = getSettings();
      const profileId = body.profileId || getActiveProfileId(tracks);
      const trackKey = tracks.find((t) => t.profile_id === profileId)?.track_key || job.manual_track || settings.primary_resume_track || "A";
      const resumeMeta = getResumeImageMeta();

      const sendRes = await sendBossReplyMessage({
        profileId,
        companyName: job.company_name,
        jobTitle: job.job_title,
        externalId: job.external_id,
        replyText,
        sendImageResume,
        imagePath: resumeMeta.exists ? resumeMeta.filePath : "",
        onLog: (m) => logEvent(m),
      });
      if (sendRes.status === "VERIFICATION_REQUIRED") {
        return sendJson(res, 202, { ...sendRes, state: buildStatePayload() });
      }

      const prevMsgs = Array.isArray(job.chat_messages) ? [...job.chat_messages] : [];
      const nowTime = new Date().toTimeString().slice(0, 5);
      if (sendRes.imageSent) {
        prevMsgs.push({
          sender: "ME",
          time: nowTime,
          kind: "image",
          text: "[图片简历]",
          imageUrl: "/api/resume-image",
        });
      }
      if (sendRes.textSent && replyText) {
        prevMsgs.push({
          sender: "ME",
          time: nowTime,
          text: replyText,
        });
      }
      const prevTailored = job.tailored_resume || {};
      const nextImgState = sendRes.imageSent ? "SENT" : (prevTailored.image_delivery || "NONE");
      const updatedJob = updateJobRouting(job.id, {
        assigned_profile_id: profileId,
        status: job.status === "NEW" || job.status === "PREPARED" ? "DELIVERED" : job.status,
        chat_messages: prevMsgs,
        tailored_resume: {
          ...prevTailored,
          image_delivery: nextImgState,
        },
      });

      addDeliveryLog({
        job_id: job.id,
        company_name: job.company_name,
        job_title: job.job_title,
        track_key: trackKey,
        profile_id: profileId,
        action: "FOLLOWUP_REPLY",
        greeting_text: replyText,
        text_sent: Boolean(sendRes.textSent),
        image_sent: Boolean(sendRes.imageSent),
        image_status: nextImgState,
        status: (sendRes.textSent || sendRes.imageSent) ? "DELIVERED" : "PREPARED",
        detail: sendRes.message || "已发送连续跟进回复",
      });

      const resume = getResumeByTrack(trackKey) || getPrimaryResume();
      const advice = await generateContextualReplies({ job: updatedJob, resume, messages: prevMsgs, settings });
      return sendJson(res, 200, { ok: true, delivery: sendRes, messages: prevMsgs, advice, state: buildStatePayload() });
    }

    const deliverMatch = pathname.match(/^\/api\/jobs\/(\d+)\/deliver$/);
    if (req.method === "POST" && deliverMatch) {
      const job = getJob(Number(deliverMatch[1]));
      if (!job) return sendJson(res, 404, { error: "岗位不存在" });
      const body = await readBody(req);

      const blacklisted = checkBlacklisted(job.company_name);
      if (blacklisted && !body.ignoreBlacklist) {
        return sendJson(res, 403, {
          error: `黑名单拦截：公司「${job.company_name}」在你的避坑黑名单中（${blacklisted.reason}），已阻止投递。`,
        });
      }

      const tracks = getAccountTracks();
      const settings = getSettings();
      const activeTrack = tracks[0];
      const profileId = body.profileId || activeTrack?.profile_id || DEFAULT_PROFILE_ID;
      const trackKey = activeTrack?.track_key || "A";
      const dailyLimit = activeTrack?.daily_limit || DEFAULT_DAILY_LIMIT;
      const profileLabel = activeTrack?.profile_name || profileId;

      const breaker = isProfileBreakerActive(profileId);
      if (breaker && !body.overrideBreaker) {
        return sendJson(res, 429, {
          error: `🛡️ 当日防封熔断生效中：${profileLabel} (${profileId}) 今日曾触发验证（${breaker.reason}），今日暂停跳转发送！`,
        });
      }

      const onlySendImage = Boolean(body.onlySendImage);
      const history = getCompanyDeliveryHistory(job.company_name);
      const currentPlatform = job.platform || "boss";
      const historyConflicts = evaluateHistoryConflicts(history, job.id, {
        platform: currentPlatform,
        profileId,
      });
      const unknownHistoryHit = historyConflicts.unknownHit
        || history.find((h) => (h.history_class || classifyDeliveryLogForHistory(h)) === "UNKNOWN_NEEDS_VERIFY")
        || null;
      if (!onlySendImage && !body.forceRepeat && unknownHistoryHit) {
        return sendJson(res, 409, {
          code: "UNKNOWN_RECEIPT_PENDING",
          error: `防重复拦截：公司「${job.company_name}」上次发送结果未确认，禁止直接重发；请先核对平台会话，人工确认后再显式确认重复发送。`,
          duplicate: unknownHistoryHit,
        });
      }
      const alreadyThisJob = ["DELIVERED", "REPLIED", "INTERVIEW"].includes(job.status);
      const sameAccountMatch = historyConflicts.sameAccountHit
        || history.find((h) => {
          if ((h.history_class || classifyDeliveryLogForHistory(h)) !== "REAL_APPLIED_OR_CONTACTED") return false;
          return (h.platform || "boss") === currentPlatform && (!h.profile_id || h.profile_id === profileId);
        })
        || null;
      const crossPlatformMatches = historyConflicts.crossPlatformHits.length > 0
        ? historyConflicts.crossPlatformHits
        : history.filter((h) => (h.history_class || classifyDeliveryLogForHistory(h)) === "REAL_APPLIED_OR_CONTACTED"
          && (h.platform || "boss") !== currentPlatform);
      const alreadyThisAccount = Boolean(sameAccountMatch)
        || (alreadyThisJob && (!job.assigned_profile_id || job.assigned_profile_id === profileId));
      const hrKey = String(body.hrId || body.hr_id || body.hrKey || body.hr_key || job.hr_key || "").trim();
      const hrHistoryMatch = hrKey
        ? history.find((h) => {
          if (String(h.hr_key || h.hrKey || "").trim() !== hrKey) return false;
          if (h.profile_id && profileId && h.profile_id !== profileId) return false;
          return (h.history_class || classifyDeliveryLogForHistory(h)) === "REAL_APPLIED_OR_CONTACTED";
        }) || null
        : null;

      if (!onlySendImage && !body.forceRepeat && (alreadyThisAccount || hrHistoryMatch)) {
        const duplicateHit = sameAccountMatch || hrHistoryMatch || { job_id: job.id, profile_id: profileId, created_at: job.updated_at };
        const when = (duplicateHit?.created_at || job.updated_at || "").slice(0, 10);
        return sendJson(res, 409, {
          code: "DUPLICATE_GREETING",
          error: `防重复拦截：该岗位/公司「${job.company_name}」此前已由 ${duplicateHit?.profile_id || profileId} 沟通过（${when || "近期"}），已阻止重复发送！如需补发图片简历请点「补发图片简历」。`,
          duplicate: duplicateHit,
        });
      }

      if (!onlySendImage && !body.forceRepeat && crossPlatformMatches.length > 0) {
        const platNames = [...new Set(crossPlatformMatches.map((h) => platformLabel(h.platform || "boss")))];
        const latestCross = crossPlatformMatches[0];
        const when = (latestCross?.created_at || "").slice(0, 10);
        return sendJson(res, 409, {
          code: "CROSS_PLATFORM_DUPLICATE",
          platforms: [...new Set(crossPlatformMatches.map((h) => h.platform || "boss"))],
          error: `跨平台防重复拦截：公司「${job.company_name}」此前已在【${platNames.join("、")}】投递过（${when || "近期"}），已阻止重复投递！若确认需要跨平台补投，可确认后强投（forceRepeat）。`,
          duplicate: latestCross,
        });
      }

      const todayCount = countTodayDeliveries(profileId);
      if (!onlySendImage && todayCount >= dailyLimit && !body.ignoreLimit) {
        return sendJson(res, 429, {
          error: `防封号保护：${profileLabel} (${profileId}) 今日已投递 ${todayCount}/${dailyLimit} 次，已达安全上限。`,
        });
      }

      const greetingText = String(
        body.greetingText
          || (body.templateStyle ? pickGreetingByTemplateStyle(job, body.templateStyle) : "")
          || job.custom_greeting
          || ""
      ).trim();
      const autoSend = body.autoSend !== undefined ? Boolean(body.autoSend) : (settings.deliver_auto_send !== "false");
      const sendImageResume = onlySendImage
        ? true
        : (body.sendImageResume !== undefined ? Boolean(body.sendImageResume) : (settings.deliver_send_image !== "false"));
      const resumeMeta = getResumeImageMeta();

      let deliveryRes;
      try {
        deliveryRes = await prepareBossDelivery({
          profileId,
          jobUrl: job.job_url,
          companyName: job.company_name,
          jobTitle: job.job_title,
          greetingText,
          autoSend,
          sendImageResume,
          imagePath: resumeMeta.exists ? resumeMeta.filePath : "",
          onlySendImage,
          allowAlreadyContacted: Boolean(body.forceRepeat),
          onLog: (m) => logEvent(m),
        });
      } catch (deliverErr) {
        const rawErr = String(deliverErr?.message || "投递执行异常");
        const cleanErrLine = rawErr.split(/\r?\n/).find((l) => /Error:|不存在|下线|仅允许|超时|验证/.test(l)) || rawErr;
        addDeliveryLog({
          job_id: job.id,
          company_name: job.company_name,
          job_title: job.job_title,
          track_key: trackKey,
          profile_id: profileId,
          action: onlySendImage ? "SEND_IMAGE_ONLY" : (autoSend ? "AUTO_SEND" : "PREFILL_HANDOFF"),
          greeting_text: onlySendImage ? "" : greetingText,
          text_sent: false,
          image_sent: false,
          image_status: (job.tailored_resume || {}).image_delivery || "NONE",
          status: "FAILED",
          detail: cleanErrLine.trim().slice(0, 240),
        });
        throw deliverErr;
      }

      const prevTailored = job.tailored_resume || {};
      if (deliveryRes.status === "JOB_UNAVAILABLE") {
        addDeliveryLog({
          job_id: job.id,
          company_name: job.company_name,
          job_title: job.job_title,
          track_key: trackKey,
          profile_id: profileId,
          action: onlySendImage ? "SEND_IMAGE_ONLY" : (autoSend ? "AUTO_SEND" : "PREFILL_HANDOFF"),
          greeting_text: onlySendImage ? "" : greetingText,
          text_sent: false,
          image_sent: false,
          image_status: prevTailored.image_delivery || "NONE",
          status: "FAILED",
          detail: deliveryRes.message || "Boss 上该职位已下线或停止招聘",
        });
        return sendJson(res, 410, {
          code: "JOB_UNAVAILABLE",
          error: deliveryRes.message || "Boss 上该职位已下线或停止招聘，无法发起沟通",
          delivery: deliveryRes,
          state: buildStatePayload(),
        });
      }

      const textOnlyFallback = deliveryRes.status === "SENT_TEXT_IMAGE_FAILED"
        && !deliveryRes.imageSent
        && Boolean(deliveryRes.textSent)
        && deliveryRes.imageDegraded === true
        && ["IMAGE_SEND_FAILED", "IMAGE_RECEIPT_TIMEOUT"].includes(deliveryRes.imageFailureReason);
      const isSent = deliveryRes.status === "SENT"
        || deliveryRes.status === "SENT_WITH_IMAGE"
        || deliveryRes.status === "SENT_TEXT_PENDING_IMAGE"
        || deliveryRes.status === "ALREADY_CONTACTED_ON_BOSS"
        || textOnlyFallback;

      const logStatus = isSent
        ? "DELIVERED"
        : deliveryRes.status === "PREPARED_HANDOFF"
          ? "PREPARED"
          : "VERIFICATION";

      const nextImageDelivery = deliveryRes.imageSent
        ? "SENT"
        : textOnlyFallback
          ? "FAILED"
          : (deliveryRes.status === "SENT_TEXT_PENDING_IMAGE" || (deliveryRes.status === "ALREADY_CONTACTED_ON_BOSS" && sendImageResume))
            ? "PENDING_REPLY"
            : (prevTailored.image_delivery || "NONE");

      addDeliveryLog({
        job_id: job.id,
        company_name: job.company_name,
        job_title: job.job_title,
        track_key: trackKey,
        profile_id: profileId,
        action: onlySendImage
          ? "SEND_IMAGE_ONLY"
          : deliveryRes.status === "ALREADY_CONTACTED_ON_BOSS"
            ? "BOSS_ALREADY_CONTACTED"
            : autoSend
              ? "AUTO_SEND"
              : "PREFILL_HANDOFF",
        greeting_text: onlySendImage ? "" : greetingText,
        text_sent: Boolean(deliveryRes.textSent),
        image_sent: Boolean(deliveryRes.imageSent),
        image_status: nextImageDelivery,
        status: logStatus,
        detail: deliveryRes.message || "",
        proof: {
          timings: deliveryRes.timings || {},
          imageDegraded: Boolean(deliveryRes.imageDegraded),
          imageFailureReason: deliveryRes.imageFailureReason || "",
        },
      });

      if (deliveryRes.status === "VERIFICATION_REQUIRED") {
        tripProfileBreaker(profileId, "投递沟通时触发安全验证");
        broadcast("verification", deliveryRes);
        return sendJson(res, 202, { ...deliveryRes, state: buildStatePayload() });
      }

      updateJobRouting(job.id, {
        manual_track: trackKey,
        assigned_profile_id: profileId,
        custom_greeting: greetingText || job.custom_greeting,
        status: isSent ? (job.status === "REPLIED" || job.status === "INTERVIEW" ? job.status : "DELIVERED") : "PREPARED",
        tailored_resume: {
          ...prevTailored,
          image_delivery: nextImageDelivery,
          image_blocked_reason: deliveryRes.imageBlockedReason || "",
        },
      });

      return sendJson(res, 200, { ok: true, delivery: deliveryRes, state: buildStatePayload() });
    }

    if (req.method === "POST" && pathname === "/api/tasks/cancel") {
      patrolAbortRequested = true;
      dailyAutoSuppressedDate = todayStr();
      const resAbort = abortActiveEgoTask();
      patrolRunning = false;
      broadcast("patrol-progress", { done: true });
      logEvent(resAbort.abortedLabel ? `⏹️ 已手动停止「${resAbort.abortedLabel}」并释放浏览器锁` : "⏹️ 已重置任务锁", "warn");
      return sendJson(res, 200, { ok: true, aborted: resAbort, state: buildStatePayload() });
    }

    const spaceFinishMatch = pathname.match(/^\/api\/ego\/spaces\/(\d+)\/finish$/);
    if (req.method === "POST" && spaceFinishMatch) {
      const result = await finishEgoSpace(Number(spaceFinishMatch[1]));
      logEvent(`已关闭 Ego 任务空间 #${result.spaceId}`);
      return sendJson(res, 200, { ok: true, result });
    }

    // 静态资源
    const safePath = pathname === "/" ? "/index.html" : pathname;
    const filePath = path.resolve(PUBLIC_DIR, `.${safePath}`);
    if (!filePath.startsWith(PUBLIC_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      return sendJson(res, 404, { error: "Not found" });
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    const code = err.message?.includes("仅允许单任务串行执行") ? 409 : 500;
    logEvent(`错误：${err.message}`, "error");
    sendJson(res, code, { error: err.message || "Internal server error" });
  }
});

// 应用内每日定时自动巡检调度器（每 60 秒检测一次）
setInterval(() => {
  try {
    const settings = getSettings();
    if (settings.daily_check_enabled !== "true") return;
    const today = todayStr();
    if (settings.last_daily_check_date === today || dailyAutoSuppressedDate === today) return;
    if (patrolRunning || getActiveLock()) return;
    const targetHHMM = settings.daily_check_time || "09:30";
    const nowLocal = new Date();
    const hhmm = `${String(nowLocal.getHours()).padStart(2, "0")}:${String(nowLocal.getMinutes()).padStart(2, "0")}`;
    if (hhmm >= targetHHMM) {
      logEvent(`触发今日定时巡检（计划时间 ${targetHHMM}）...`);
      runDailyPatrol().catch((err) => logEvent(`自动巡检暂停：${err.message}`, "warn"));
    }
  } catch {}
}, 60_000).unref();

server.requestTimeout = 0;
server.headersTimeout = 0;

server.listen(PORT, "127.0.0.1", () => {
  console.log(`OfferRouter v${getCurrentVersion()} running at http://127.0.0.1:${PORT}`);
});
