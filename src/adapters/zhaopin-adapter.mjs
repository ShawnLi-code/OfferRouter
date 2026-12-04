import crypto from "node:crypto";
import { parseMarkedJson, runEgoScript, withEgoSlot } from "../ego-worker.mjs";

export function makeZhaopinExternalId(companyName = "", jobTitle = "", jobNumber = "") {
  if (jobNumber) return `zhaopin:${String(jobNumber).trim()}`;
  const raw = `${String(companyName).trim()}|${String(jobTitle).trim()}`.toLowerCase();
  const digest = crypto.createHash("sha1").update(raw).digest("hex").slice(0, 12);
  return `zhaopin:${digest}`;
}

export function classifyZhaopinStage(stageText = "", lastMsg = "", unreadCount = 0, hrReplied = false) {
  const hay = `${stageText} ${lastMsg}`;
  if (/面试邀约|邀请面试|安排面试|约面|视频面试|现场面试/.test(hay)) {
    return { mapped_status: "INTERVIEW", platform_stage: stageText || "面试邀约", boss_stage: "INTERVIEW" };
  }
  if (/不合适|已结束|停止招聘|暂不匹配|已招满/.test(hay)) {
    return { mapped_status: "REJECTED", platform_stage: stageText || "不合适", boss_stage: "NOT_INTERESTED" };
  }
  if (hrReplied || unreadCount > 0 || /HR回复|有意向|沟通中|发来消息/.test(hay)) {
    return { mapped_status: "REPLIED", platform_stage: stageText || "HR已回复", boss_stage: "CHATTING" };
  }
  if (/被查看|已查看/.test(hay)) {
    return { mapped_status: "DELIVERED", platform_stage: stageText || "简历被查看", boss_stage: "CHATTING" };
  }
  return { mapped_status: "DELIVERED", platform_stage: stageText || "已投递", boss_stage: "CHATTING" };
}

export function buildZhaopinSyncScript({ profileId = "Profile 1", handOffOnVerify = false } = {}) {
  return `
const randDelay = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
const task = await taskSpace("zhaopin-sync-" + Date.now(), { profileId: ${JSON.stringify(profileId)} });
let handedOff = false;
try {
  const page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));
  await page.goto("https://i.zhaopin.com/im?refcode=4019", { waitUntil: "domcontentloaded", timeout: 25000 });
  await page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(randDelay(1800, 2600));

  const authCheck = await page.evaluate(() => {
    const url = location.href;
    const body = (document.body?.innerText || "").slice(0, 800);
    const isLogin = /passport\\.zhaopin\\.com|\\/login/i.test(url) || /扫码登录|手机验证码登录|立即登录/.test(body);
    const isVerify = /请完成安全验证|滑动验证|拖动滑块|安全校验|访问过于频繁/.test(body);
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
      message: authCheck.isVerify ? "智联招聘触发安全验证，已单平台熔断" : "智联招聘登录态失效，请重新登录 Ego Profile 1",
    }));
    process.exit(0);
  }

  const imItems = await page.evaluate(() => {
    // 系统/己方自动消息，不算 HR 回复
    const SYSTEM_PREVIEW_RE = /^(?:已发送附件简历|已发送简历|你投递了|已投递|\\[新招呼\\]|收到你的投递|感谢投递|对方已收到)/;
    const nodes = [...document.querySelectorAll(".im-session-item")];
    const out = [];
    const seen = new Set();
    for (const el of nodes.slice(0, 60)) {
      const q = (sel) => (el.querySelector(sel)?.innerText || "").replace(/\\s+/g, " ").trim();
      const hrName = q(".im-session-item__name");
      const company = q(".im-session-item__company-name");
      const jobTitle = q(".im-session-item__job");
      const lastMsg = q(".im-session-item__preview-text");
      const timeStr = q(".im-session-item__time");
      const unreadRaw = (q(".im-session-item__badge") || "").replace(/[^\\d]/g, "");
      const unreadCount = unreadRaw ? Number(unreadRaw) : 0;
      if (!company && !hrName) continue;
      const key = (company + "|" + jobTitle + "|" + hrName).toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const isSystem = !lastMsg || SYSTEM_PREVIEW_RE.test(lastMsg);
      out.push({
        source: "im",
        company_name: company,
        job_title: jobTitle,
        recruiter_name: hrName,
        last_msg: lastMsg.slice(0, 200),
        last_msg_at: timeStr || "最新",
        unread_count: unreadCount,
        // unread > 0 is definitive: the other side wrote it. A zero-unread preview cannot tell
        // who wrote it, so the sender stays unknown until read from the conversation below.
        last_sender: unreadCount > 0 ? "HR" : (isSystem || !lastMsg ? "SYSTEM" : "UNKNOWN"),
        hr_replied: unreadCount > 0,
        stage_text: "",
        job_url: location.href,
      });
    }
    return out;
  });

  // The list preview cannot distinguish my own message from the recruiter's, so open each
  // conversation with unread 0 and read the last real bubble: \`im-message__bubble--me\` marks mine.
  // Cap the deep dive so a large inbox cannot run into the 75s script timeout.
  const MAX_DEEP_DIVE = 25;
  let deepDived = 0;
  for (const item of imItems) {
    if (item.last_sender !== "UNKNOWN") continue;
    if (deepDived >= MAX_DEEP_DIVE) continue;
    const ok = await page.evaluate((target) => {
      const el = [...document.querySelectorAll(".im-session-item")].find((node) => {
        const q = (sel) => (node.querySelector(sel)?.innerText || "").replace(/\\s+/g, " ").trim();
        return (q(".im-session-item__company-name") + "|" + q(".im-session-item__job") + "|" + q(".im-session-item__name")).toLowerCase() === target;
      });
      if (!el) return false;
      el.click();
      return true;
    }, (item.company_name + "|" + item.job_title + "|" + item.recruiter_name).toLowerCase());
    if (!ok) continue;
    deepDived += 1;
    await page.waitForTimeout(randDelay(700, 1100));
    const detail = await page.evaluate((expectedName) => {
      const timeline = document.querySelector(".im-main-panel__timeline-inner");
      if (!timeline) return null;
      // Guard against reading the previous conversation when the panel has not switched yet.
      const headerName = (document.querySelector(".im-chat-header__name")?.innerText || "").replace(/\\s+/g, " ").trim();
      if (expectedName && headerName && headerName !== expectedName) return { mismatch: true };
      const msgs = [...timeline.querySelectorAll(":scope > .im-message:not(.im-message--tip)")];
      const last = msgs[msgs.length - 1];
      if (!last) return null;
      const bubble = last.querySelector(".im-message__bubble");
      return {
        isMine: Boolean(bubble && bubble.classList.contains("im-message__bubble--me")),
        text: (last.querySelector(".im-message__bubble-inner")?.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 200),
      };
    }, item.recruiter_name);
    // Leave the sender UNKNOWN rather than risk attributing another conversation's message.
    if (!detail || detail.mismatch) continue;
    item.last_sender = detail.isMine ? "ME" : "HR";
    item.hr_replied = !detail.isMine;
    if (detail.text) item.last_msg = detail.text;
  }

  await task.finish({ keep: [] });
  console.log("RESULT_JSON:" + JSON.stringify({ status: "OK", items: imItems }));
} finally {
  if (!handedOff) {
    await task.finish({ keep: [] }).catch(() => {});
  }
}
`;
}

export const zhaopinAdapter = {
  platform: "zhaopin",
  label: "智联招聘",
  async syncReadOnly({ profileId = "Profile 1", mode = "interactive", onLog = () => {} } = {}) {
    return withEgoSlot(
      { scope: profileId, label: "同步智联招聘消息与投递反馈", kind: mode === "scheduled" ? "PATROL" : "INTERACTIVE", onLog },
      async () => {
        onLog("正在只读同步智联招聘 IM 会话与投递进度...");
        const code = buildZhaopinSyncScript({ profileId, handOffOnVerify: mode !== "scheduled" });
        const { combined } = await runEgoScript("sync-zhaopin", code, 75_000, { scope: profileId });
        const res = parseMarkedJson(combined);
        if (res.status !== "OK") {
          return {
            status: res.status || "ERROR",
            message: res.message || "智联招聘同步异常",
            taskSpaceId: res.taskSpaceId || null,
            url: res.url || "",
            items: [],
            nextCursor: {},
          };
        }
        const normalized = (res.items || [])
          .filter((it) => it.company_name || it.job_title)
          .map((it) => {
            // The script reports who wrote the last message; never assume HR when it is unknown.
            const lastSender = String(it.last_sender || "UNKNOWN");
            const cls = classifyZhaopinStage(it.stage_text, it.last_msg, it.unread_count, lastSender === "HR");
            return {
              platform: "zhaopin",
              external_id: makeZhaopinExternalId(it.company_name, it.job_title, it.job_number),
              company_name: String(it.company_name || "").trim(),
              job_title: String(it.job_title || "").trim() || "智联沟通岗位",
              recruiter_name: String(it.recruiter_name || "").trim(),
              job_url: it.job_url || "https://i.zhaopin.com/im?refcode=4019",
              platform_stage: cls.platform_stage,
              boss_stage: cls.boss_stage,
              mapped_status: cls.mapped_status,
              unread_count: Number(it.unread_count || 0),
              hr_replied: lastSender === "HR" || cls.mapped_status === "REPLIED" || cls.mapped_status === "INTERVIEW",
              last_msg: String(it.last_msg || "").trim(),
              last_msg_at: String(it.last_msg_at || "最新"),
              last_sender: lastSender,
              external_meta: { source: it.source || "im" },
            };
          });
        onLog(`✅ 智联招聘只读同步完成：读取 ${normalized.length} 条动态`);
        return {
          status: "OK",
          message: `已同步智联招聘 ${normalized.length} 条记录`,
          items: normalized,
          nextCursor: { syncedAt: new Date().toISOString(), count: normalized.length },
        };
      }
    );
  },
};
