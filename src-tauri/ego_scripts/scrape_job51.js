const randDelay = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
const knownSet = new Set(__ARGS__.existingIds || []);
const skipExisting = Boolean(__ARGS__.skipExisting !== false);
const filterMinSalaryK = Number(__ARGS__.filterMinSalaryK ?? 0);
const excludeIntern = Boolean(__ARGS__.excludeIntern !== false);
const customExcludeKeywords = Array.isArray(__ARGS__.customExcludeKeywords)
  ? __ARGS__.customExcludeKeywords.map((s) => String(s || "").toLowerCase()).filter(Boolean)
  : [];
const targetCityName = String(__ARGS__.targetCityName || "");
const totalTarget = Number(__ARGS__.safeMax || 10);
const earlyStopKnownStreak = Number(__ARGS__.earlyStopKnownStreak || 15);
const profileId = __ARGS__.profileId || "Profile 1";

const rawSearches = Array.isArray(__ARGS__.searches) && __ARGS__.searches.length > 0
  ? __ARGS__.searches
  : [{ keyword: String(__ARGS__.keyword || ""), searchUrl: String(__ARGS__.searchUrl || "") }];
const minDelay = Math.max(3000, Number(__ARGS__.safeMinDelay) || 4500);
const maxDelay = Math.max(minDelay, Number(__ARGS__.safeMaxDelay) || 8500);
const searchUrls = new Set();
const searches = rawSearches
  .map((s) => ({
    keyword: String(s?.keyword || ""),
    searchUrl: String(s?.searchUrl || ""),
  }))
  .filter(({ searchUrl }) => {
    if (!searchUrl || searchUrls.has(searchUrl)) return false;
    searchUrls.add(searchUrl);
    return true;
  });

function parseSalaryMinK(sal) {
  const s = String(sal || "");
  if (!s || /面议/.test(s)) return null;
  const kM = s.match(/(\d+(?:\.\d+)?)\s*[-~到至]\s*\d+(?:\.\d+)?\s*[kK千]/);
  if (kM) return Number(kM[1]);
  const wM = s.match(/(\d+(?:\.\d+)?)\s*[-~到至]\s*\d+(?:\.\d+)?\s*万/);
  if (wM) return Number((Number(wM[1]) * 10).toFixed(1));
  const kwM = s.match(/(\d+(?:\.\d+)?)\s*[kK千]\s*[-~到至]\s*\d+(?:\.\d+)?\s*万/);
  if (kwM) return Number(kwM[1]);
  const sM = s.match(/(\d+(?:\.\d+)?)\s*[kK千]/);
  return sM ? Number(sM[1]) : null;
}

const task = await taskSpace("job51-scrape-jobs-" + Date.now(), { profileId });
let handedOff = false;
const collected = [];
const seenIds = new Set();
const keywordStats = [];
let skippedExisting = 0;
let skippedPreFilter = 0;
let scannedCards = 0;
let verifyUrl = "";
let authStatus = "";

try {
  const page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));
  if (typeof __orEnableResourceBlock === "function") {
    await __orEnableResourceBlock(page);
  }

  async function checkAuth() {
    return await page.evaluate(() => {
      const url = location.href;
      const body = (document.body?.innerText || "").slice(0, 800);
      const isLogin = /login\.51job\.com|passport/i.test(url) || (/密码登录|短信登录|扫码登录/.test(body) && !document.querySelector(".joblist-item"));
      const isVerify = /滑动验证|安全验证|拖动滑块|访问验证|点击完成验证/i.test(body) || /^(?:阿里云.*安全验证|waf(?: challenge|拦截))/i.test(document.title);
      return { isLogin, isVerify, url };
    });
  }

  async function handOffAuth(status, urlFallback) {
    handedOff = true;
    if (typeof __orDisableResourceBlock === "function") {
      await __orDisableResourceBlock(page).catch(() => {});
    }
    authStatus = status;
    verifyUrl = await page.url().catch(() => urlFallback || "");
    await task.handOff().catch(() => {});
  }

  for (let sIdx = 0; sIdx < searches.length; sIdx++) {
    const { keyword, searchUrl } = searches[sIdx];
    console.log("PATROL_PROGRESS:" + JSON.stringify({
      step: sIdx + 1,
      total: searches.length,
      keyword,
      platform: "job51",
      savedCount: collected.length,
    }));
    console.error(`[51job PATROL ${sIdx + 1}/${searches.length}] 切换关键词「${keyword || "默认"}」...`);

    await page.goto(searchUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForSelector(".joblist-item", { timeout: 12000 }).catch(() => {});
    await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(randDelay(1500, 2300));

    const auth = await checkAuth();
    if (auth.isVerify || auth.isLogin) {
      await handOffAuth(auth.isVerify ? "VERIFICATION_REQUIRED" : "AUTH_EXPIRED", searchUrl);
      break;
    }

    for (let r = 0; r < 2; r++) {
      await page.mouse.wheel(0, 680, { label: "scroll 51job list" }).catch(() => {});
      await page.waitForTimeout(randDelay(900, 1400));
    }

    const cards = await page.evaluate(() => {
      const items = [...document.querySelectorAll(".joblist-item")];
      return items.slice(0, 50).map((el) => {
        let meta = {};
        try {
          const raw = el.querySelector("[sensorsdata]")?.getAttribute("sensorsdata") || "";
          if (raw) meta = JSON.parse(raw);
        } catch (_) {}
        const q = (sel) => (el.querySelector(sel)?.innerText || "").replace(/\s+/g, " ").trim();
        const jobId = String(meta.jobId || "").trim();
        const jobTitle = String(meta.jobTitle || q(".jname") || "").trim();
        const salaryRange = String(meta.jobSalary || q(".sal") || "").trim();
        const city = String(meta.jobArea || q(".area") || "").replace(/·/g, " ").trim();
        const expReq = String(meta.jobYear || "").trim();
        const eduReq = String(meta.jobDegree || "").trim();
        const companyName = q(".cname");
        const dcTexts = [...el.querySelectorAll(".joblist-item-right .bc .dc")].map((n) => (n.innerText || "").trim()).filter(Boolean);
        const scale = dcTexts.find((x) => /人/.test(x)) || "";
        const financing = dcTexts.find((x) => /民营|外资|国企|上市|合资|创业|股份/.test(x)) || "";
        const tags = [...el.querySelectorAll(".joblist-item-tags .tag, .tags .tag")].map((n) => (n.innerText || "").trim()).filter(Boolean).slice(0, 12);
        const tip = q(".tip");
        const jobUrl = jobId ? `https://jobs.51job.com/all/${jobId}.html` : "";
        return {
          external_id: jobId ? `job51:${jobId}` : "",
          job_title: jobTitle,
          company_name: companyName,
          salary_range: salaryRange,
          city,
          experience_req: expReq,
          education_req: eduReq,
          scale,
          financing,
          recruiter_title: tip ? `51job HR (${tip})` : "51job HR",
          welfare_tags: tags,
          jd_text: `${jobTitle} ${tags.join(" ")}`.trim(),
          job_url: jobUrl,
        };
      }).filter((x) => x.job_title && x.company_name);
    });

    let kwCollected = 0;
    let consecutiveKnown = 0;
    let earlyStopped = false;

    for (const c of cards) {
      if (kwCollected >= totalTarget) break;
      scannedCards++;
      const extId = c.external_id || `job51:${c.company_name}::${c.job_title}`.toLowerCase();
      if ((skipExisting && knownSet.has(extId)) || seenIds.has(extId)) {
        skippedExisting++;
        consecutiveKnown++;
        if (consecutiveKnown >= earlyStopKnownStreak) {
          earlyStopped = true;
          break;
        }
        continue;
      }
      consecutiveKnown = 0;

      const tLow = c.job_title.toLowerCase();
      let preSkip = false;
      if (excludeIntern && (/实习|兼职|校招|暑期/.test(c.job_title) || /在校|应届/.test(c.experience_req))) preSkip = true;
      if (!preSkip && customExcludeKeywords.some((kw) => tLow.includes(kw))) preSkip = true;
      if (!preSkip && filterMinSalaryK > 0) {
        const sMin = parseSalaryMinK(c.salary_range);
        if (sMin !== null && sMin < filterMinSalaryK) preSkip = true;
      }
      if (!preSkip && targetCityName && c.city && !c.city.includes(targetCityName)) preSkip = true;
      if (preSkip) {
        skippedPreFilter++;
        continue;
      }

      let jdText = c.jd_text;
      let workAddress = "";
      if (c.job_url && kwCollected < totalTarget) {
        await page.waitForTimeout(randDelay(minDelay, maxDelay));
        await page.goto(c.job_url, { waitUntil: "domcontentloaded", timeout: 20000 });
        await page.waitForTimeout(randDelay(900, 1500));
        const detailAuth = await checkAuth();
        if (detailAuth.isVerify || detailAuth.isLogin) {
          await handOffAuth(detailAuth.isVerify ? "VERIFICATION_REQUIRED" : "AUTH_EXPIRED", c.job_url);
          break;
        }
        const detail = await page.evaluate(() => {
          const jd = (document.querySelector(".bmsg.job_msg.inbox, .job_msg, [class*='job_msg']")?.innerText || "").trim();
          const addr = (document.querySelector(".bmsg.inbox p.fp, [class*='workplace']")?.innerText || "").trim();
          const intro = (document.querySelector(".tmsg.inbox, .company-intro, .company_intro")?.innerText || "").trim();
          return { jd, addr, intro };
        });
        if (detail.jd) jdText = detail.jd;
        if (detail.intro) c.company_intro = detail.intro;
        if (detail.addr && !/职能类别/.test(detail.addr)) workAddress = detail.addr;
      }

      const item = {
        ...c,
        external_id: extId,
        platform: "job51",
        jd_text: jdText,
        work_address: workAddress,
        matched_query: keyword,
      };
      seenIds.add(extId);
      collected.push(item);
      kwCollected++;
      console.log("ITEM_JSON:" + JSON.stringify(item));
      console.error(`[51job SCRAPED ${collected.length}] (${keyword || "默认"} ${kwCollected}/${totalTarget}) ${item.company_name} | ${item.job_title} | ${item.salary_range || "面议"}`);
    }

    keywordStats.push({ keyword, scanned: cards.length, collected: kwCollected, earlyStopped });
    if (handedOff) break;
    if (sIdx < searches.length - 1) {
      await page.waitForTimeout(randDelay(minDelay, maxDelay));
    }
  }
} finally {
  if (!handedOff) {
    await task.finish({ keep: [] }).catch(() => {});
  }
}

if (handedOff) {
  console.log("RESULT_JSON:" + JSON.stringify({
    status: authStatus || "VERIFICATION_REQUIRED",
    platform: "job51",
    taskSpaceId: task.spaceId,
    url: verifyUrl,
    jobs: collected,
    keywordStats,
    stats: { scannedCards, skippedExisting, skippedPreFilter },
  }));
} else {
  console.log("RESULT_JSON:" + JSON.stringify({
    status: "OK",
    platform: "job51",
    taskSpaceId: task.spaceId,
    jobs: collected,
    keywordStats,
    stats: { scannedCards, skippedExisting, skippedPreFilter },
  }));
}
