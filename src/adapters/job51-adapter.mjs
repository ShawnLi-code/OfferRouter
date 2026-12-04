import crypto from "node:crypto";
import { parseMarkedJson, runEgoScript, withEgoSlot } from "../ego-worker.mjs";

export function makeJob51ExternalId(jobId = "", companyName = "", jobTitle = "") {
  const cleanId = String(jobId || "").replace(/[^\dA-Za-z_-]/g, "").trim();
  if (cleanId) return `job51:${cleanId}`;
  const digest = crypto.createHash("sha1").update(`${companyName}|${jobTitle}`.toLowerCase()).digest("hex").slice(0, 12);
  return `job51:${digest}`;
}

export function classifyJob51Stage(stageText = "", lastMsg = "", unreadCount = 0) {
  const hay = `${stageText} ${lastMsg}`;
  if (/面试邀请|邀请面试|安排面试|已约面/.test(hay)) {
    return { mapped_status: "INTERVIEW", platform_stage: stageText || "面试邀请", boss_stage: "INTERVIEW" };
  }
  if (/不合适|已结束|停止招聘|未通过/.test(hay)) {
    return { mapped_status: "REJECTED", platform_stage: stageText || "不合适", boss_stage: "NOT_INTERESTED" };
  }
  if (unreadCount > 0 || /有意向|HR回复|沟通中|发来消息|感兴趣/.test(hay)) {
    return { mapped_status: "REPLIED", platform_stage: stageText || "HR有意向/回复", boss_stage: "CHATTING" };
  }
  if (/被查看|已查看|谁看过我/.test(hay)) {
    return { mapped_status: "DELIVERED", platform_stage: stageText || "简历已被查看", boss_stage: "CHATTING" };
  }
  return { mapped_status: "DELIVERED", platform_stage: stageText || "已申请", boss_stage: "CHATTING" };
}

export function buildJob51SyncScript({ profileId = "Profile 1", handOffOnVerify = false } = {}) {
  return `
const randDelay = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
const task = await taskSpace("job51-sync-" + Date.now(), { profileId: ${JSON.stringify(profileId)} });
let handedOff = false;
try {
  const page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));
  await page.goto("https://i.51job.com/userset/my_apply.php", { waitUntil: "domcontentloaded", timeout: 25000 });
  await page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(randDelay(1800, 2600));

  const authCheck = await page.evaluate(() => {
    const url = location.href;
    const body = (document.body?.innerText || "").slice(0, 800);
    const isLogin = /login\\.51job\\.com|passport/i.test(url) || /密码登录|短信登录|扫码登录|立即登录/.test(body);
    const isVerify = /滑动验证|安全验证|拖动滑块|阿里云|访问验证|点击完成验证/.test(body);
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
      message: authCheck.isVerify ? "前程无忧 51job 触发安全验证，已单平台熔断" : "前程无忧 51job 登录态失效，请重新登录 Ego Profile 1",
    }));
    process.exit(0);
  }

  const applyItems = await page.evaluate(() => {
    const rows = [...document.querySelectorAll(".apox .e, .apply-list .item, [class*='apply'] [class*='item'], .el-card, li")];
    const out = [];
    const seen = new Set();
    for (const el of rows) {
      if (out.length >= 60) break;
      const linkEl = el.querySelector("a[href*='51job.com'][href*='.html'], a[href*='jobid=']");
      if (!linkEl) continue;
      const href = linkEl.href || "";
      const idMatch = href.match(/\\/(\\d{6,12})\\.html|jobid=(\\d{6,12})/i);
      const jobId = idMatch ? (idMatch[1] || idMatch[2]) : "";
      const text = (el.innerText || "").trim();
      const lines = text.split(/\\n+/).map((s) => s.trim()).filter(Boolean);
      const title = (linkEl.innerText || lines[0] || "").trim();
      const compEl = el.querySelector("a[href*='/co'], [class*='company'], .gs");
      const company = (compEl?.innerText || lines[1] || "").trim();
      const stageMatch = text.match(/(面试邀请|邀请面试|有意向|已被查看|被查看|已查看|不合适|已申请|已投递)/);
      const key = jobId || (company + "|" + title).toLowerCase();
      if (!company && !title) continue;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        source: "my_apply",
        job_id: jobId,
        company_name: company,
        job_title: title,
        job_url: href || (jobId ? "https://jobs.51job.com/all/" + jobId + ".html" : ""),
        stage_text: stageMatch ? stageMatch[1] : "已申请",
        last_msg: "",
        unread_count: 0,
      });
    }
    return out;
  });

  // 只读检查站内「聊一聊」未读消息
  let chatItems = [];
  try {
    await page.goto("https://we.51job.com/pc/my/chat", { waitUntil: "domcontentloaded", timeout: 20000 });
    await page.waitForTimeout(randDelay(1500, 2200));
    chatItems = await page.evaluate(() => {
      const nodes = [...document.querySelectorAll("[class*='chat-item'], [class*='session-item'], [class*='contact-item']")];
      const out = [];
      for (const el of nodes.slice(0, 40)) {
        const text = (el.innerText || "").trim();
        if (!text) continue;
        const lines = text.split(/\\n+/).map((s) => s.trim()).filter(Boolean);
        const unreadEl = el.querySelector("[class*='unread'], [class*='badge'], [class*='dot']");
        const unreadNum = Number((unreadEl?.innerText || "").replace(/[^\\d]/g, "") || 0);
        out.push({
          source: "chat",
          job_id: "",
          company_name: (el.querySelector("[class*='company']")?.innerText || lines[1] || lines[0] || "").trim(),
          job_title: (el.querySelector("[class*='job'], [class*='pos']")?.innerText || "").trim(),
          recruiter_name: (el.querySelector("[class*='name']")?.innerText || lines[0] || "").trim(),
          last_msg: (el.querySelector("[class*='msg'], [class*='last']")?.innerText || lines[lines.length - 1] || "").trim().slice(0, 200),
          unread_count: unreadNum,
          stage_text: unreadNum > 0 ? "HR回复" : "沟通中",
          job_url: "https://we.51job.com/pc/my/chat",
        });
      }
      return out;
    });
  } catch {}

  await task.finish({ keep: [] });
  console.log("RESULT_JSON:" + JSON.stringify({ status: "OK", items: [...applyItems, ...chatItems] }));
} finally {
  if (!handedOff) {
    await task.finish({ keep: [] }).catch(() => {});
  }
}
`;
}

export const job51Adapter = {
  platform: "job51",
  label: "前程无忧 51job",
  async syncReadOnly({ profileId = "Profile 1", mode = "interactive", onLog = () => {} } = {}) {
    return withEgoSlot(
      { scope: profileId, label: "同步前程无忧 51job 进度与消息", kind: mode === "scheduled" ? "PATROL" : "INTERACTIVE", onLog },
      async () => {
        onLog("正在只读同步前程无忧 51job 投递进度与站内消息...");
        const code = buildJob51SyncScript({ profileId, handOffOnVerify: mode !== "scheduled" });
        const { combined } = await runEgoScript("sync-job51", code, 75_000, { scope: profileId });
        const res = parseMarkedJson(combined);
        if (res.status !== "OK") {
          return {
            status: res.status || "ERROR",
            message: res.message || "前程无忧 51job 同步异常",
            taskSpaceId: res.taskSpaceId || null,
            url: res.url || "",
            items: [],
            nextCursor: {},
          };
        }
        const normalized = (res.items || [])
          .filter((it) => it.company_name || it.job_title)
          .map((it) => {
            const cls = classifyJob51Stage(it.stage_text, it.last_msg, it.unread_count);
            return {
              platform: "job51",
              external_id: makeJob51ExternalId(it.job_id, it.company_name, it.job_title),
              company_name: String(it.company_name || "").trim(),
              job_title: String(it.job_title || "").trim() || "51job投递岗位",
              recruiter_name: String(it.recruiter_name || "").trim(),
              job_url: it.job_url || (it.job_id ? `https://jobs.51job.com/all/${it.job_id}.html` : "https://i.51job.com/userset/my_apply.php"),
              platform_stage: cls.platform_stage,
              boss_stage: cls.boss_stage,
              mapped_status: cls.mapped_status,
              unread_count: Number(it.unread_count || 0),
              hr_replied: cls.mapped_status === "REPLIED" || cls.mapped_status === "INTERVIEW",
              last_msg: String(it.last_msg || "").trim(),
              last_msg_at: "最新",
              last_sender: it.unread_count > 0 ? "HR" : "SYSTEM",
              external_meta: { source: it.source || "my_apply", raw_job_id: it.job_id || "" },
            };
          });
        onLog(`✅ 前程无忧 51job 只读同步完成：读取 ${normalized.length} 条动态`);
        return {
          status: "OK",
          message: `已同步前程无忧 ${normalized.length} 条记录`,
          items: normalized,
          nextCursor: { syncedAt: new Date().toISOString(), count: normalized.length },
        };
      }
    );
  },
};
