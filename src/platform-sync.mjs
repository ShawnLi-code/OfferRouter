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

export function reconcilePlatformItems(platform, items = [], { profileId = DEFAULT_PROFILE_ID, tracks = getAccountTracks() } = {}) {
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
    const hasLastInThread = plat === "zhaopin"
      ? prevMsgs.at(-1)?.text === lastText && (item.last_sender !== "HR" || prevMsgs.at(-1)?.sender === "HR")
      : lastText && prevMsgs.some((m) => m.text === lastText);
    const nextSender = item.last_sender || (plat === "zhaopin" ? "UNKNOWN" : item.hr_replied ? "HR" : "ME");
    const nextMsgs = lastText && !hasLastInThread
      ? [...prevMsgs, { sender: nextSender, time: item.last_msg_at || "最新", text: lastText, ...(isImgMsg ? { kind: "image" } : {}) }]
      : prevMsgs;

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
      || nextMsgs.length !== prevMsgs.length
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
        chat_messages: nextMsgs.length !== prevMsgs.length ? nextMsgs : undefined,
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
    } else if (nextMsgs.length > prevMsgs.length && nextSender === "HR") {
      emit("NEW_REPLY", lastText.slice(0, 80), `【${platformLabel(plat)}】${mj.company_name} · ${mj.job_title} 收到新回复：${lastText.slice(0, 70)}`);
    } else if (plat !== "zhaopin" && isNewRecord && (item.hr_replied || nextUnread > 0)) {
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

      const reconciled = reconcilePlatformItems(plat, res.items || [], { profileId: activeProfile, tracks });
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
