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
const searches = rawSearches
  .map((s) => ({
    keyword: String(s?.keyword || ""),
    searchUrl: String(s?.searchUrl || ""),
  }))
  .filter((s) => s.searchUrl);

function parseSalaryMinK(sal) {
  const s = String(sal || "");
  if (!s || /面议|\*\*/.test(s)) return null;
  const kM = s.match(/(\d+(?:\.\d+)?)\s*[-~到至]\s*\d+(?:\.\d+)?\s*[kK千]/);
  if (kM) return Number(kM[1]);
  const wM = s.match(/(\d+(?:\.\d+)?)\s*[-~到至]\s*\d+(?:\.\d+)?\s*万/);
  if (wM) return Number((Number(wM[1]) * 10).toFixed(1));
  const sM = s.match(/(\d+(?:\.\d+)?)\s*[kK千]/);
  return sM ? Number(sM[1]) : null;
}

const task = await taskSpace("zhaopin-scrape-jobs-" + Date.now(), { profileId });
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
      const visibleLoginDialog = [...document.querySelectorAll(".zppp-submit, .a-dialog")]
        .some((el) => el.offsetParent !== null && /登录|扫码/.test(el.innerText || ""));
      const isLogin = /passport\.zhaopin\.com|\/login/i.test(url) || visibleLoginDialog;
      const isVerify = /请完成安全验证|滑动验证|拖动滑块|安全校验|访问过于频繁/.test(body);
      return { isLogin, isVerify, url };
    });
  }

  async function handOffAuth(status, urlFallback) {
    if (typeof __orDisableResourceBlock === "function") {
      await __orDisableResourceBlock(page);
      await page.reload({ waitUntil: "domcontentloaded", timeout: 15000 }).catch(() => {});
    }
    handedOff = true;
    authStatus = status;
    verifyUrl = await page.url().catch(() => urlFallback || "");
    await task.handOff();
  }

  for (let sIdx = 0; sIdx < searches.length; sIdx++) {
    const { keyword, searchUrl } = searches[sIdx];
    console.log("PATROL_PROGRESS:" + JSON.stringify({
      step: sIdx + 1,
      total: searches.length,
      keyword,
      platform: "zhaopin",
      savedCount: collected.length,
    }));
    console.error(`[智联 PATROL ${sIdx + 1}/${searches.length}] 切换关键词「${keyword || "默认"}」...`);

    await page.goto(searchUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForSelector(".job-card, .joblist-box__item, .positionlist__item", { timeout: 12000 }).catch(() => {});
    await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(randDelay(1500, 2300));

    const auth = await checkAuth();
    if (auth.isVerify || auth.isLogin) {
      await handOffAuth(auth.isVerify ? "VERIFICATION_REQUIRED" : "AUTH_EXPIRED", searchUrl);
      break;
    }

    // Scroll gently to load more cards in split list
    for (let r = 0; r < 2; r++) {
      await page.mouse.wheel(0, 680, { label: "scroll zhaopin list" }).catch(() => {});
      await page.waitForTimeout(randDelay(900, 1400));
    }

    const cards = await page.evaluate(() => {
      // 2026 Zhaopin split-view (.job-list-panel .job-card)
      const splitNodes = [...document.querySelectorAll(".job-list-panel .job-card, .job-card")];
      if (splitNodes.length > 0) {
        return splitNodes.slice(0, 50).map((el, cardIndex) => {
          const q = (sel) => (el.querySelector(sel)?.innerText || "").replace(/\s+/g, " ").trim();
          const jobTitle = q(".job-card__title-clamp .vue-clamp__text, .job-card__title-main");
          const hasMask = Boolean(el.querySelector(".job-card__salary-mask svg"));
          const rawSal = hasMask ? "" : q(".job-card__salary");
          const companyName = q(".job-card__company-name");
          const city = q(".job-card__location span, .job-card__location");
          const tags = [...el.querySelectorAll(".job-card__skill-tag")].map((n) => (n.innerText || "").trim()).filter(Boolean);
          const expReq = tags.find((x) => /年|经验|不限|应届|在校/.test(x)) || "";
          const eduReq = tags.find((x) => /大专|本科|硕士|博士|学历|中专/.test(x)) || "";
          const compLink = el.querySelector(".job-card__company-name--link")?.getAttribute("href") || "";
          return {
            layout: "split",
            cardIndex,
            external_id: "",
            job_title: jobTitle,
            company_name: companyName,
            salary_range: rawSal && !/\*\*/.test(rawSal) ? rawSal : "",
            city,
            experience_req: expReq,
            education_req: eduReq,
            scale: "",
            financing: "",
            recruiter_title: "智联 HR",
            welfare_tags: tags.slice(0, 12),
            jd_text: `${jobTitle} ${tags.join(" ")}`.trim(),
            job_url: "",
            company_url: compLink,
          };
        }).filter((x) => x.job_title && x.company_name);
      }

      // Legacy Zhaopin layout fallback (.joblist-box__item)
      const nodes = [...document.querySelectorAll(".joblist-box__item, .positionlist__item, [class*='joblist-box__item']")];
      return nodes.slice(0, 50).map((el, cardIndex) => {
        const q = (sel) => (el.querySelector(sel)?.innerText || "").replace(/\s+/g, " ").trim();
        const titleEl = el.querySelector("a.jobinfo__name, .jobinfo__name a, a[href*='zhaopin.com/CC'], a[href*='jobs.zhaopin.com']");
        const jobTitle = (titleEl?.innerText || q(".jobinfo__name") || "").trim();
        const rawHref = titleEl?.getAttribute("href") || "";
        const jobUrl = rawHref ? (rawHref.startsWith("http") ? rawHref : "https:" + (rawHref.startsWith("//") ? rawHref : "//www.zhaopin.com" + rawHref)) : "";
        const idMatch = jobUrl.match(/\/(CC\w+)\.htm/i) || jobUrl.match(/jobNumber=([A-Za-z0-9_-]+)/i);
        const companyName = q(".companyinfo__name, a[href*='company/'], [class*='companyinfo__name']");
        const salaryRange = q(".jobinfo__salary, [class*='jobinfo__salary']");
        const otherInfo = [...el.querySelectorAll(".jobinfo__other-info-item, [class*='other-info-item']")].map((n) => (n.innerText || "").trim()).filter(Boolean);
        const city = otherInfo[0] || "";
        const expReq = otherInfo.find((x) => /年|经验|不限|应届|在校/.test(x)) || "";
        const eduReq = otherInfo.find((x) => /大专|本科|硕士|博士|学历|中专/.test(x)) || "";
        const tags = [...el.querySelectorAll(".jobinfo__tag span, .welfare-tag, [class*='tag-item']")].map((n) => (n.innerText || "").trim()).filter(Boolean).slice(0, 12);
        const companyMeta = [...el.querySelectorAll(".companyinfo__tag span, [class*='companyinfo__tag']")].map((n) => (n.innerText || "").trim()).filter(Boolean);
        const scale = companyMeta.find((x) => /人/.test(x)) || "";
        const financing = companyMeta.find((x) => /轮|上市|无需融资|未融资/.test(x)) || "";
        const recruiterText = q(".companyinfo__staff, [class*='hr-info'], [class*='recruiter']");
        const desc = q(".jobinfo__desc, [class*='job-desc']");

        return {
          layout: "legacy",
          cardIndex,
          external_id: idMatch ? `zhaopin:${idMatch[1]}` : "",
          job_title: jobTitle,
          company_name: companyName,
          salary_range: salaryRange,
          city,
          experience_req: expReq,
          education_req: eduReq,
          scale,
          financing,
          recruiter_title: recruiterText || "智联 HR",
          welfare_tags: tags,
          jd_text: desc || `${jobTitle} ${tags.join(" ")}`,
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

      let jobUrl = c.job_url;
      let extId = c.external_id;
      let jdText = c.jd_text;
      let scale = c.scale;
      let financing = c.financing;
      let salaryRange = c.salary_range;
      let workAddress = "";

      if (c.layout === "split") {
        // Click card in split-view to load detail panel without full page reload
        await page.evaluate((idx) => {
          const card = document.querySelectorAll(".job-list-panel .job-card, .job-card")[idx];
          if (card) {
            card.scrollIntoView({ block: "center" });
            card.click();
          }
        }, c.cardIndex).catch(() => {});
        await page.waitForTimeout(randDelay(650, 1050));

        const detail = await page.evaluate(() => {
          const panel = document.querySelector(".job-detail-panel");
          if (!panel) return null;
          const viewMore = panel.querySelector("a.job-detail-view-more, a[href*='/jobdetail/']");
          const rawHref = viewMore?.getAttribute("href") || "";
          const jobUrl = rawHref ? rawHref.split("?")[0] : "";
          const meta = (panel.querySelector(".job-detail-summary__company-meta")?.innerText || "").trim();
          const bodyEl = panel.querySelector(".job-detail-modules__body") || panel;
          const jd = (bodyEl?.innerText || "").trim();
          const salEl = panel.querySelector(".job-detail-summary__salary");
          const salText = salEl && !salEl.querySelector("svg") ? (salEl.innerText || "").trim() : "";
          const addr = (panel.querySelector("[class*='address']")?.innerText || "").trim();
          return { jobUrl, meta, jd, salText, addr };
        }).catch(() => null);

        if (detail) {
          if (detail.jobUrl) {
            jobUrl = detail.jobUrl.startsWith("http") ? detail.jobUrl : "https:" + detail.jobUrl;
            const idM = jobUrl.match(/\/(CC\w+)\.htm/i);
            if (idM) extId = `zhaopin:${idM[1]}`;
          }
          if (detail.jd) jdText = detail.jd.slice(0, 4000);
          if (detail.salText && !/\*\*/.test(detail.salText)) salaryRange = detail.salText;
          if (detail.addr) workAddress = detail.addr;
          if (detail.meta) {
            const parts = detail.meta.split("·").map((s) => s.replace(/^\//, "").trim()).filter(Boolean);
            financing = parts.find((p) => /轮|上市|融资/.test(p)) || financing;
            scale = parts.find((p) => /人/.test(p)) || scale;
          }
        }
      } else if (c.job_url && kwCollected < totalTarget) {
        try {
          await page.waitForTimeout(randDelay(1000, 1800));
          await page.goto(c.job_url, { waitUntil: "domcontentloaded", timeout: 20000 });
          await page.waitForTimeout(randDelay(900, 1500));
          const detailAuth = await checkAuth();
          if (detailAuth.isVerify || detailAuth.isLogin) {
            await handOffAuth(detailAuth.isVerify ? "VERIFICATION_REQUIRED" : "AUTH_EXPIRED", c.job_url);
            break;
          }
          const detail = await page.evaluate(() => {
            const jd = (document.querySelector(".job-detail-modules__body, .describtion__detail-content, .job-detail__content, [class*='describtion__detail'], .pos-ul")?.innerText || "").trim();
            const addr = (document.querySelector(".job-address__content-text, [class*='job-address']")?.innerText || "").trim();
            return { jd, addr };
          });
          if (detail.jd) jdText = detail.jd.slice(0, 4000);
          if (detail.addr) workAddress = detail.addr;
        } catch (_) {}
      }

      extId = extId || `zhaopin:${c.company_name}::${c.job_title}`.toLowerCase();
      if (skipExisting && (knownSet.has(extId) || seenIds.has(extId))) {
        skippedExisting++;
        consecutiveKnown++;
        if (consecutiveKnown >= earlyStopKnownStreak) {
          earlyStopped = true;
          break;
        }
        continue;
      }
      consecutiveKnown = 0;

      const item = {
        external_id: extId,
        platform: "zhaopin",
        job_title: c.job_title,
        company_name: c.company_name,
        salary_range: salaryRange,
        city: c.city,
        experience_req: c.experience_req,
        education_req: c.education_req,
        scale,
        financing,
        recruiter_title: c.recruiter_title,
        welfare_tags: c.welfare_tags,
        jd_text: jdText,
        job_url: jobUrl,
        work_address: workAddress,
        matched_query: keyword,
      };
      seenIds.add(extId);
      collected.push(item);
      kwCollected++;
      console.log("ITEM_JSON:" + JSON.stringify(item));
      console.error(`[智联 SCRAPED ${collected.length}] (${keyword || "默认"} ${kwCollected}/${totalTarget}) ${item.company_name} | ${item.job_title} | ${item.salary_range || "薪资登录后可见"}`);
    }

    keywordStats.push({ keyword, scanned: cards.length, collected: kwCollected, earlyStopped });
    if (handedOff) break;
    if (sIdx < searches.length - 1) {
      await page.waitForTimeout(randDelay(1200, 2000));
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
    platform: "zhaopin",
    taskSpaceId: task.spaceId,
    url: verifyUrl,
    jobs: collected,
    keywordStats,
    stats: { scannedCards, skippedExisting, skippedPreFilter },
  }));
} else {
  console.log("RESULT_JSON:" + JSON.stringify({
    status: "OK",
    platform: "zhaopin",
    taskSpaceId: task.spaceId,
    jobs: collected,
    keywordStats,
    stats: { scannedCards, skippedExisting, skippedPreFilter },
  }));
}
