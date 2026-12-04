import crypto from "node:crypto";
import { parseMarkedJson, runEgoScript, withEgoSlot } from "../ego-worker.mjs";

const RECRUIT_SIGNAL_RE = /面试|笔试|测评|初筛|复试|终面|一面|二面|HR面|Offer|录用|简历|应聘|招聘|职位|岗位|测试开发|测试工程师|北森|beisen|moka|mokahr|飞书招聘|feishu|牛客|nowcoder|智联|zhaopin|前程无忧|51job|拉勾|boss直聘|猎聘/i;
const INTERVIEW_SIGNAL_RE = /面试邀请|邀请面试|面试邀约|邀约面试|约面|安排面试|视频面试|现场面试|面试通知|一面|二面|终面|笔试邀请|在线笔试|在线测评|Offer|录用通知/i;
const REJECT_SIGNAL_RE = /感谢您的投递|暂不匹配|未能通过|遗憾通知|暂不合适|停止招聘|不予录用|人才库/i;
const SYSTEM_NOISE_RE = /验证码|登录提醒|账单|信用卡|快递|外卖|促销|会员到期|活动推荐|广告/i;

export function makeEmailExternalId(toOrSender = "", subject = "") {
  const raw = `${String(toOrSender).trim().toLowerCase()}|${String(subject).trim().toLowerCase()}`;
  const digest = crypto.createHash("sha1").update(raw).digest("hex").slice(0, 12);
  return `email163:${digest}`;
}

export function extractDomainFromEmail(addr = "") {
  const m = String(addr || "").toLowerCase().match(/@([a-z0-9.-]+\.[a-z]{2,})/);
  return m ? m[1] : "";
}

export function classifyRecruitEmail(mail = {}, trackedEmails = []) {
  const subject = String(mail.subject || "").trim();
  const sender = String(mail.sender || "").trim();
  const snippet = String(mail.snippet || "").trim();
  const hay = `${sender} ${subject} ${snippet}`;
  if (SYSTEM_NOISE_RE.test(subject) && !RECRUIT_SIGNAL_RE.test(subject)) {
    return null;
  }

  const senderDomain = extractDomainFromEmail(sender);
  const matchedTracked = trackedEmails.find((t) => {
    const toEmail = String(t.to_email || "").toLowerCase();
    const toDomain = extractDomainFromEmail(toEmail);
    const subjKey = String(t.subject || "").trim();
    if (toEmail && sender.toLowerCase().includes(toEmail)) return true;
    if (toDomain && senderDomain && toDomain === senderDomain && !/^(qq\.com|163\.com|126\.com|gmail\.com|foxmail\.com)$/.test(toDomain)) {
      return true;
    }
    if (subjKey && subject.includes(subjKey.slice(0, 16))) return true;
    if (t.company_name && hay.includes(t.company_name.split(/\s+/)[0])) return true;
    return false;
  });

  if (!matchedTracked && !RECRUIT_SIGNAL_RE.test(hay)) {
    return null;
  }

  let mapped_status = "REPLIED";
  let platform_stage = "邮件回复";
  let boss_stage = "CHATTING";
  if (INTERVIEW_SIGNAL_RE.test(hay)) {
    mapped_status = "INTERVIEW";
    platform_stage = /笔试|测评/.test(hay) ? "笔试/测评通知" : "面试邀约邮件";
    boss_stage = "INTERVIEW";
  } else if (REJECT_SIGNAL_RE.test(hay)) {
    mapped_status = "REJECTED";
    platform_stage = "邮件拒信/暂不匹配";
    boss_stage = "NOT_INTERESTED";
  }

  return {
    platform: "email163",
    external_id: matchedTracked?.external_id || makeEmailExternalId(sender || "inbox", subject),
    matched_job_id: matchedTracked?.job_id || null,
    company_name: matchedTracked?.company_name || sender.replace(/<[^>]+>/g, "").trim() || "163招聘来信",
    job_title: matchedTracked?.job_title || subject.slice(0, 60) || "官网/ATS 邮件通知",
    recruiter_name: sender.slice(0, 50),
    job_url: "https://mail.163.com/",
    platform_stage,
    boss_stage,
    mapped_status,
    unread_count: mail.unread ? 1 : 0,
    hr_replied: true,
    last_msg: `[邮件] ${subject}${snippet ? ` — ${snippet.slice(0, 100)}` : ""}`,
    last_msg_at: String(mail.date || "最新"),
    last_sender: "HR",
    external_meta: {
      source: "inbox",
      sender,
      subject,
      date: mail.date || "",
      ats_matched: !matchedTracked,
    },
  };
}

export function buildEmail163SyncScript({ profileId = "Profile 1", handOffOnVerify = false } = {}) {
  return `
const randDelay = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
const task = await taskSpace("email163-sync-" + Date.now(), { profileId: ${JSON.stringify(profileId)} });
let handedOff = false;
try {
  const page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));
  await page.goto("https://mail.163.com/", { waitUntil: "domcontentloaded", timeout: 25000 });
  await page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(randDelay(2200, 3000));

  const authCheck = await page.evaluate(() => {
    const url = location.href;
    const body = (document.body?.innerText || "").slice(0, 900);
    const hasMainNav = /收件箱/.test(body) && (/草稿箱/.test(body) || /已发送/.test(body));
    const isVerify = /请完成安全验证|滑动验证|拖动滑块|安全校验/.test(body);
    // Only positive proof of a logged-out page counts. "URL is not main.jsp" alone also
    // happens while the page is still loading, which used to trip a false breaker.
    const loginForm = /扫码登录|密码登录|账号登录|手机验证码登录|注册新账号/.test(body);
    const loginUrl = /passport\\.163\\.com|\\/login/i.test(url);
    const isLogin = !hasMainNav && (loginForm || loginUrl);
    const notReady = !hasMainNav && !isLogin && !isVerify;
    return { isLogin, isVerify, notReady, url, hasMainNav };
  });

  if (authCheck.isVerify || authCheck.isLogin || authCheck.notReady) {
    const status = authCheck.isVerify
      ? "VERIFICATION_REQUIRED"
      : authCheck.isLogin
        ? "AUTH_EXPIRED"
        : "NOT_READY";
    const handOff = ${Boolean(handOffOnVerify)} && status !== "NOT_READY";
    if (handOff) {
      handedOff = true;
      await task.handOff();
    } else {
      await task.finish({ keep: [] }).catch(() => {});
    }
    console.log("RESULT_JSON:" + JSON.stringify({
      status,
      taskSpaceId: handOff ? task.spaceId : null,
      url: authCheck.url,
      inbox: [],
      sentSubjects: [],
      draftSubjects: [],
      message: status === "VERIFICATION_REQUIRED"
        ? "163 邮箱触发安全验证，已单平台熔断"
        : status === "AUTH_EXPIRED"
          ? "163 邮箱登录态失效，请重新登录 Ego Profile 1"
          : "163 邮箱页面未就绪（未检测到登录页也未检测到邮箱主界面），本轮跳过，不熔断",
    }));
    process.exit(0);
  }

  async function clickFolder(labelRegexStr) {
    const ok = await page.evaluate((reStr) => {
      const re = new RegExp(reStr);
      const el = [...document.querySelectorAll("li, span, div, a")]
        .filter((n) => re.test((n.innerText || "").replace(/\\s+/g, "").trim()) && n.getBoundingClientRect().x < 260 && n.getBoundingClientRect().height > 12 && n.getBoundingClientRect().height < 48)
        .sort((a, b) => a.children.length - b.children.length)[0];
      if (el) { el.click(); return true; }
      return false;
    }, labelRegexStr);
    if (ok) await page.waitForTimeout(randDelay(1400, 2000));
    return ok;
  }

  async function readMailRows(limit = 30) {
    return page.evaluate((cap) => {
      const rows = [...document.querySelectorAll("[role='row'], .rF0, [id^='_mail_list_item'], .nui-table-row, [class*='mail-item']")];
      const out = [];
      const seen = new Set();
      for (const row of rows) {
        if (out.length >= cap) break;
        const r = row.getBoundingClientRect();
        if (r.height < 18 || r.width < 200) continue;
        const text = (row.innerText || "").trim();
        if (!text || text.length < 4) continue;
        const sender = (row.querySelector(".nui-user, .gI0, [title*='@'], [class*='from'], [class*='sender']")?.innerText || "").trim();
        const subject = (row.querySelector(".da0, .cG0, [class*='subject'], [class*='title']")?.innerText || "").trim();
        const date = (row.querySelector(".gJ0, [class*='date'], [class*='time']")?.innerText || "").trim();
        const lines = text.split(/\\n+/).map((s) => s.trim()).filter(Boolean);
        const resolvedSender = sender || lines[0] || "";
        const resolvedSubject = subject || lines[1] || lines[0] || "";
        const snippet = lines.slice(2).join(" ").slice(0, 140);
        const cls = String(row.className || "");
        const unread = /unread|bold|bB0/i.test(cls) || Boolean(row.querySelector("[class*='unread'], b"));
        const key = (resolvedSender + "|" + resolvedSubject + "|" + date).toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ sender: resolvedSender, subject: resolvedSubject, snippet, date, unread });
      }
      return out;
    }, limit);
  }

  await clickFolder("^收件箱(?:\\\\(\\\\d+\\\\))?$");
  const inbox = await readMailRows(30);

  await clickFolder("^已发送(?:\\\\(\\\\d+\\\\))?$");
  const sentRows = await readMailRows(30);

  await clickFolder("^草稿箱(?:\\\\(\\\\d+\\\\))?$");
  const draftRows = await readMailRows(20);

  await task.finish({ keep: [] });
  console.log("RESULT_JSON:" + JSON.stringify({
    status: "OK",
    inbox,
    sentSubjects: sentRows.map((r) => ({ to: r.sender, subject: r.subject, date: r.date })),
    draftSubjects: draftRows.map((r) => ({ to: r.sender, subject: r.subject, date: r.date })),
  }));
} finally {
  if (!handedOff) {
    await task.finish({ keep: [] }).catch(() => {});
  }
}
`;
}

export const email163Adapter = {
  platform: "email163",
  label: "163邮箱 / ATS",
  async syncReadOnly({ profileId = "Profile 1", mode = "interactive", trackedCompanies = [], onLog = () => {} } = {}) {
    return withEgoSlot(
      { scope: profileId, label: "同步 163 邮箱招聘来信与冷邮件状态", kind: mode === "scheduled" ? "PATROL" : "INTERACTIVE", onLog },
      async () => {
        onLog("正在只读同步 163 邮箱收件箱（HR/ATS通知）及冷邮件发送状态...");
        const code = buildEmail163SyncScript({ profileId, handOffOnVerify: mode !== "scheduled" });
        const { combined } = await runEgoScript("sync-email163", code, 75_000, { scope: profileId });
        const res = parseMarkedJson(combined);
        if (res.status !== "OK") {
          return {
            status: res.status || "ERROR",
            message: res.message || "163 邮箱同步异常",
            taskSpaceId: res.taskSpaceId || null,
            url: res.url || "",
            items: [],
            nextCursor: {},
          };
        }

        const trackedEmails = trackedCompanies
          .filter((c) => c.platform === "email163" || c.external_meta?.to_email)
          .map((c) => ({
            job_id: c.job_id,
            external_id: c.external_id,
            company_name: c.company_name,
            job_title: c.job_title,
            status: c.status,
            to_email: c.external_meta?.to_email || "",
            subject: c.external_meta?.email_subject || c.custom_greeting || "",
          }));

        const items = [];
        // 1) 检测草稿箱中的冷邮件是否已出现在「已发送」
        const sentList = Array.isArray(res.sentSubjects) ? res.sentSubjects : [];
        for (const tr of trackedEmails) {
          if (tr.status !== "DRAFT" || !tr.subject) continue;
          const sentHit = sentList.find((s) =>
            (s.subject && tr.subject && (s.subject.includes(tr.subject.slice(0, 14)) || tr.subject.includes(s.subject.slice(0, 14))))
            || (tr.to_email && s.to && s.to.toLowerCase().includes(tr.to_email.toLowerCase()))
          );
          if (sentHit) {
            items.push({
              platform: "email163",
              external_id: tr.external_id,
              matched_job_id: tr.job_id,
              company_name: tr.company_name,
              job_title: tr.job_title,
              job_url: "https://mail.163.com/",
              platform_stage: "冷邮件已发送",
              boss_stage: "CHATTING",
              mapped_status: "DELIVERED",
              unread_count: 0,
              hr_replied: false,
              last_msg: `[已发送冷邮件] ${tr.subject}`,
              last_msg_at: sentHit.date || "已发送",
              last_sender: "ME",
              external_meta: { source: "sent", to_email: tr.to_email, email_subject: tr.subject },
            });
          }
        }

        // 2) 扫描收件箱招聘回复 / 官网 ATS 面试通知
        for (const mail of res.inbox || []) {
          const item = classifyRecruitEmail(mail, trackedEmails);
          if (item) items.push(item);
        }

        onLog(`✅ 163 邮箱只读同步完成：匹配 ${items.length} 条招聘邮件/冷邮件进展`);
        return {
          status: "OK",
          message: `已同步 163 邮箱 ${items.length} 条招聘相关动态`,
          items,
          nextCursor: {
            syncedAt: new Date().toISOString(),
            inboxCount: (res.inbox || []).length,
            sentCount: sentList.length,
            draftCount: (res.draftSubjects || []).length,
          },
        };
      }
    );
  },
};
