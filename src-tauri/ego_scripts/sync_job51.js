const randDelay = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
const profileId = __ARGS__.profileId || "Profile 1";
const handOffOnVerify = Boolean(__ARGS__.handOffOnVerify);
const task = await taskSpace("job51-sync-" + Date.now(), { profileId });
let handedOff = false;
try {
  const page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));
  if (typeof __orEnableResourceBlock === "function") {
    await __orEnableResourceBlock(page);
  }
  await page.goto("https://i.51job.com/userset/my_apply.php", { waitUntil: "domcontentloaded", timeout: 25000 });
  await page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(randDelay(1800, 2600));

  const authCheck = await page.evaluate(() => {
    const url = location.href;
    const body = (document.body?.innerText || "").slice(0, 800);
    const isLogin = /login\.51job\.com|passport/i.test(url) || /密码登录|短信登录|扫码登录|立即登录/.test(body);
    const isVerify = /滑动验证|安全验证|拖动滑块|阿里云|访问验证|点击完成验证/.test(body);
    return { isLogin, isVerify, url };
  });

  if (authCheck.isLogin || authCheck.isVerify) {
    const status = authCheck.isVerify ? "VERIFICATION_REQUIRED" : "AUTH_EXPIRED";
    if (handOffOnVerify) {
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
      taskSpaceId: handOffOnVerify ? task.spaceId : null,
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
      const idMatch = href.match(/\/(\d{6,12})\.html|jobid=(\d{6,12})/i);
      const jobId = idMatch ? (idMatch[1] || idMatch[2]) : "";
      const text = (el.innerText || "").trim();
      const lines = text.split(/\n+/).map((s) => s.trim()).filter(Boolean);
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
        const lines = text.split(/\n+/).map((s) => s.trim()).filter(Boolean);
        const unreadEl = el.querySelector("[class*='unread'], [class*='badge'], [class*='dot']");
        const unreadNum = Number((unreadEl?.innerText || "").replace(/[^\d]/g, "") || 0);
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
