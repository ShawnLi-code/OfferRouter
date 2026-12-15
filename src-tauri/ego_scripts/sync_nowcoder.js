const randDelay = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
const profileId = __ARGS__.profileId || "Profile 1";
const handOffOnVerify = Boolean(__ARGS__.handOffOnVerify);
const deliverUrl = String(__ARGS__.deliverUrl || "https://www.nowcoder.com/jobs/mine/deliver");
const task = await taskSpace("nowcoder-sync-" + Date.now(), { profileId });
let handedOff = false;
try {
  const page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));
  if (typeof __orEnableResourceBlock === "function") {
    await __orEnableResourceBlock(page);
  }
  await page.goto(deliverUrl, { waitUntil: "domcontentloaded", timeout: 25000 });
  await page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(randDelay(1800, 2500));

  const authCheck = await page.evaluate(() => {
    const url = location.href;
    const body = (document.body?.innerText || "").slice(0, 800);
    const isLogin = /\/login|passport/i.test(url) || (/登录\/注册/.test(body) && /手机验证码登录|扫码登录/.test(body));
    const isVerify = /请完成安全验证|滑动验证|拖动滑块|行为验证/.test(body);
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
      message: authCheck.isVerify ? "牛客网触发安全验证，已单平台熔断" : "牛客网登录态失效，请重新登录 Ego Profile 1",
    }));
    process.exit(0);
  }

  const deliverItems = await page.evaluate(() => {
    const pad = (n) => String(n).padStart(2, "0");
    const d = new Date();
    const todayStr = d.getFullYear() + "/" + pad(d.getMonth() + 1) + "/" + pad(d.getDate());
    const out = [];
    const seen = new Set();
    const anchors = [...document.querySelectorAll("a[href*='nowpick.nowcoder.com'], a[href*='/jobs/detail/']")];
    for (const a of anchors) {
      const idm = a.href.match(/jobId=(\d+)/) || a.href.match(/\/jobs\/detail\/(\d+)/);
      if (!idm) continue;
      const jobId = idm[1];
      let card = a;
      for (let i = 0; i < 6 && card.parentElement; i++) {
        card = card.parentElement;
        const r = card.getBoundingClientRect();
        if (r.height > 60 && r.width > 400) break;
      }
      const text = (card.innerText || "").replace(/\s+/g, " ").trim();
      const dateM = text.match(/\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}/);
      if (!dateM || !dateM[0].startsWith(todayStr)) continue;
      if (seen.has(jobId)) continue;
      seen.add(jobId);
      const titleEl = card.querySelector("a[href*='nowpick.nowcoder.com'], a[href*='/jobs/detail/']");
      const companyEl = card.querySelector("a[href*='/jobs/school/schedule/'], a[href*='/company/']");
      const stageM = text.match(/(简历待处理|简历初选|被查看|通过初筛|不合适|面试中|面试|笔试|Offer|已结束|待处理)/);
      const salaryM = text.match(/(\d+(?:\.\d+)?[Kk]-\d+(?:\.\d+)?[Kk]|\d+-\d+\/天|薪资面议)/);
      out.push({
        source: "deliver",
        job_id: jobId,
        company_name: (companyEl?.innerText || "").trim(),
        job_title: (titleEl?.innerText || "").replace(/\s+/g, " ").trim(),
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
