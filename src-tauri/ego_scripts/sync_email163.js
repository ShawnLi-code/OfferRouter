const randDelay = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
const profileId = __ARGS__.profileId || "Profile 1";
const handOffOnVerify = Boolean(__ARGS__.handOffOnVerify);
const task = await taskSpace("email163-sync-" + Date.now(), { profileId });
let handedOff = false;
try {
  const page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));
  if (typeof __orEnableResourceBlock === "function") {
    await __orEnableResourceBlock(page);
  }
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
    const loginUrl = /passport\.163\.com|\/login/i.test(url);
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
    if (handOffOnVerify && status !== "NOT_READY") {
      if (typeof __orDisableResourceBlock === "function") {
        await __orDisableResourceBlock(page);
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15000 }).catch(() => {});
      }
      handedOff = true;
      await task.handOff();
    } else {
      await task.finish({ keep: [] }).catch(() => {});
    }
    console.log("RESULT_JSON:" + JSON.stringify({
      status,
      taskSpaceId: handOffOnVerify && status !== "NOT_READY" ? task.spaceId : null,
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
        .filter((n) => re.test((n.innerText || "").replace(/\s+/g, "").trim()) && n.getBoundingClientRect().x < 260 && n.getBoundingClientRect().height > 12 && n.getBoundingClientRect().height < 48)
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
        const lines = text.split(/\n+/).map((s) => s.trim()).filter(Boolean);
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

  await clickFolder("^收件箱(?:\\(\\d+\\))?$");
  const inbox = await readMailRows(30);

  await clickFolder("^已发送(?:\\(\\d+\\))?$");
  const sentRows = await readMailRows(30);

  await clickFolder("^草稿箱(?:\\(\\d+\\))?$");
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
