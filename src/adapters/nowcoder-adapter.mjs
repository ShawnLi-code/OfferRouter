import crypto from "node:crypto";
import { parseMarkedJson, runEgoScript, withEgoSlot } from "../ego-worker.mjs";

export const NOWCODER_PROFILE_RESUME_URL = "https://www.nowcoder.com/profile/362876724/resume";
export const NOWCODER_DELIVER_URL = "https://www.nowcoder.com/users/362876724/deliver";

export function makeNowcoderExternalId(jobId = "", companyName = "", jobTitle = "") {
  const cleanId = String(jobId || "").replace(/[^\dA-Za-z_-]/g, "").trim();
  if (cleanId) return `nowcoder:${cleanId}`;
  const digest = crypto.createHash("sha1").update(`${companyName}|${jobTitle}`.toLowerCase()).digest("hex").slice(0, 12);
  return `nowcoder:${digest}`;
}

export function classifyNowcoderStage(stageText = "", lastMsg = "", unreadCount = 0) {
  const hay = `${stageText} ${lastMsg}`;
  if (/面试|约面|笔试|测评|Offer|录用/.test(hay)) {
    return { mapped_status: "INTERVIEW", platform_stage: stageText || "笔试/面试进展", boss_stage: "INTERVIEW" };
  }
  if (/不合适|流程结束|已淘汰|未通过|已终止/.test(hay)) {
    return { mapped_status: "REJECTED", platform_stage: stageText || "流程结束", boss_stage: "NOT_INTERESTED" };
  }
  if (unreadCount > 0 || /HR回复|私信|已通过初筛|简历通过|进入下一轮/.test(hay)) {
    return { mapped_status: "REPLIED", platform_stage: stageText || "HR已回复/初筛通过", boss_stage: "CHATTING" };
  }
  if (/已查看|处理中|筛选中|简历待处理|待处理/.test(hay)) {
    return { mapped_status: "DELIVERED", platform_stage: stageText || "简历筛选中", boss_stage: "CHATTING" };
  }
  return { mapped_status: "DELIVERED", platform_stage: stageText || "已投递", boss_stage: "CHATTING" };
}

export function buildNowcoderSyncScript({ profileId = "Profile 1", handOffOnVerify = false } = {}) {
  return `
const randDelay = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
const task = await taskSpace("nowcoder-sync-" + Date.now(), { profileId: ${JSON.stringify(profileId)} });
let handedOff = false;
try {
  const page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));
  await page.goto(${JSON.stringify(NOWCODER_DELIVER_URL)}, { waitUntil: "domcontentloaded", timeout: 25000 });
  await page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(randDelay(1800, 2500));

  const authCheck = await page.evaluate(() => {
    const url = location.href;
    const body = (document.body?.innerText || "").slice(0, 800);
    const isLogin = /\\/login|passport/i.test(url) || (/登录\\/注册/.test(body) && /手机验证码登录|扫码登录/.test(body));
    const isVerify = /请完成安全验证|滑动验证|拖动滑块|行为验证/.test(body);
    return { isLogin, isVerify, url };
  });

  if (authCheck.isLogin || authCheck.isVerify) {
    const status = authCheck.isVerify ? "VERIFICATION_REQUIRED" : "AUTH_EXPIRED";
    if (${Boolean(handOffOnVerify)}) {
      handedOff = true;
      await task.handOff();
    } else {
      await task.finish({ keep: [] }).catch(() => {});
    }
    console.log("RESULT_JSON:" + JSON.stringify({
      status,
      taskSpaceId: ${Boolean(handOffOnVerify)} ? task.spaceId : null,
      url: authCheck.url,
      items: [],
      message: authCheck.isVerify ? "牛客网触发安全验证，已单平台熔断" : "牛客网登录态失效，请重新登录 Ego Profile 1",
    }));
    process.exit(0);
  }

  // 只读取「投递记录」页当日卡片：卡片结构为 tailwind 类，标题链指向 jobId
  const deliverItems = await page.evaluate(() => {
    const pad = (n) => String(n).padStart(2, "0");
    const d = new Date();
    const todayStr = d.getFullYear() + "/" + pad(d.getMonth() + 1) + "/" + pad(d.getDate());
    const out = [];
    const seen = new Set();
    const anchors = [...document.querySelectorAll("a[href*='nowpick.nowcoder.com'], a[href*='/jobs/detail/']")];
    for (const a of anchors) {
      const idm = a.href.match(/jobId=(\\d+)/) || a.href.match(/\\/jobs\\/detail\\/(\\d+)/);
      if (!idm) continue;
      const jobId = idm[1];
      let card = a;
      for (let i = 0; i < 6 && card.parentElement; i++) {
        card = card.parentElement;
        const r = card.getBoundingClientRect();
        if (r.height > 60 && r.width > 400) break;
      }
      const text = (card.innerText || "").replace(/\\s+/g, " ").trim();
      const dateM = text.match(/\\d{4}\\/\\d{2}\\/\\d{2} \\d{2}:\\d{2}/);
      // 只取今日投递，避免把几十条历史投递当作新岗位入库
      if (!dateM || !dateM[0].startsWith(todayStr)) continue;
      if (seen.has(jobId)) continue;
      seen.add(jobId);
      const titleEl = card.querySelector("a[href*='nowpick.nowcoder.com'], a[href*='/jobs/detail/']");
      const companyEl = card.querySelector("a[href*='/jobs/school/schedule/'], a[href*='/company/']");
      const stageM = text.match(/(简历待处理|简历初选|被查看|通过初筛|不合适|面试中|面试|笔试|Offer|已结束|待处理)/);
      const salaryM = text.match(/(\\d+(?:\\.\\d+)?[Kk]-\\d+(?:\\.\\d+)?[Kk]|\\d+-\\d+\\/天|薪资面议)/);
      out.push({
        source: "deliver",
        job_id: jobId,
        company_name: (companyEl?.innerText || "").trim(),
        job_title: (titleEl?.innerText || "").replace(/\\s+/g, " ").trim(),
        job_url: "https://www.nowcoder.com/jobs/detail/" + jobId,
        stage_text: stageM ? stageM[1] : "已投递",
        salary_range: salaryM ? salaryM[1] : "",
        last_msg: "",
        unread_count: 0,
      });
    }
    return out;
  });

  await task.finish({ keep: [] });
  console.log("RESULT_JSON:" + JSON.stringify({ status: "OK", items: deliverItems }));
} finally {
  if (!handedOff) {
    await task.finish({ keep: [] }).catch(() => {});
  }
}
`;
}

export const nowcoderAdapter = {
  platform: "nowcoder",
  label: "牛客网",
  async syncReadOnly({ profileId = "Profile 1", mode = "interactive", onLog = () => {} } = {}) {
    return withEgoSlot(
      { scope: profileId, label: "同步牛客网投递进度与私信", kind: mode === "scheduled" ? "PATROL" : "INTERACTIVE", onLog },
      async () => {
        onLog("正在只读同步牛客网投递进度与站内消息...");
        const code = buildNowcoderSyncScript({ profileId, handOffOnVerify: mode !== "scheduled" });
        const { combined } = await runEgoScript("sync-nowcoder", code, 75_000, { scope: profileId });
        const res = parseMarkedJson(combined);
        if (res.status !== "OK") {
          return {
            status: res.status || "ERROR",
            message: res.message || "牛客网同步异常",
            taskSpaceId: res.taskSpaceId || null,
            url: res.url || "",
            items: [],
            nextCursor: {},
          };
        }
        const normalized = (res.items || [])
          .filter((it) => it.company_name || it.job_title)
          .map((it) => {
            const cls = classifyNowcoderStage(it.stage_text, it.last_msg, it.unread_count);
            return {
              platform: "nowcoder",
              external_id: makeNowcoderExternalId(it.job_id, it.company_name, it.job_title),
              company_name: String(it.company_name || "").trim(),
              job_title: String(it.job_title || "").trim() || "牛客投递岗位",
              job_url: it.job_url || (it.job_id ? `https://www.nowcoder.com/jobs/detail/${it.job_id}` : NOWCODER_PROFILE_RESUME_URL),
              platform_stage: cls.platform_stage,
              boss_stage: cls.boss_stage,
              mapped_status: cls.mapped_status,
              unread_count: Number(it.unread_count || 0),
              hr_replied: cls.mapped_status === "REPLIED" || cls.mapped_status === "INTERVIEW",
              last_msg: String(it.last_msg || "").trim(),
              last_msg_at: "最新",
              last_sender: it.unread_count > 0 || it.source === "messages" ? "HR" : "SYSTEM",
              external_meta: { source: it.source || "deliver", raw_job_id: it.job_id || "" },
            };
          });
        onLog(`✅ 牛客网只读同步完成：读取 ${normalized.length} 条动态`);
        return {
          status: "OK",
          message: `已同步牛客网 ${normalized.length} 条记录`,
          items: normalized,
          nextCursor: { syncedAt: new Date().toISOString(), count: normalized.length },
        };
      }
    );
  },
};
