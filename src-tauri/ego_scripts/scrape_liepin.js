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
  if (!s || /面议/.test(s)) return null;
  const kM = s.match(/(\d+(?:\.\d+)?)\s*[-~到至]\s*\d+(?:\.\d+)?\s*[kK千]/);
  if (kM) return Number(kM[1]);
  const wM = s.match(/(\d+(?:\.\d+)?)\s*[-~到至]\s*\d+(?:\.\d+)?\s*万/);
  if (wM) return Number((Number(wM[1]) * 10).toFixed(1));
  const sM = s.match(/(\d+(?:\.\d+)?)\s*[kK千]/);
  return sM ? Number(sM[1]) : null;
}

const task = await taskSpace("liepin-scrape-jobs-" + Date.now(), { profileId });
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
      const isVisible = (el) => Boolean(el && el.offsetParent !== null);
      const modalLogin = [...document.querySelectorAll(".ant-modal, [class*='login-dialog']")].some((el) => isVisible(el) && /扫码登录|短信登录|密码登录/.test(el.innerText || ""));
      const isLogin = /passport\.liepin\.com|\/login/i.test(url) || (modalLogin && !document.querySelector("a[data-nick='job-detail-job-info']"));
      const isVerify = /滑动验证|安全验证|拖动滑块|人机验证|访问过于频繁/.test(body);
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
      platform: "liepin",
      savedCount: collected.length,
    }));
    console.error(`[猎聘 PATROL ${sIdx + 1}/${searches.length}] 切换关键词「${keyword || "默认"}」...`);

    await page.goto(searchUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForSelector(".search-job-card, a[data-nick='job-detail-job-info'], a[href*='/job/']", { timeout: 12000 }).catch(() => {});
    await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(randDelay(1400, 2200));

    const auth = await checkAuth();
    if (auth.isVerify || auth.isLogin) {
      await handOffAuth(auth.isVerify ? "VERIFICATION_REQUIRED" : "AUTH_EXPIRED", searchUrl);
      break;
    }

    for (let r = 0; r < 2; r++) {
      await page.mouse.wheel(0, 680, { label: "scroll liepin list" }).catch(() => {});
      await page.waitForTimeout(randDelay(800, 1300));
    }

    const { cards, matchedNodes, emptyNotice } = await page.evaluate(() => {
      const splitCards = [...document.querySelectorAll(".job-list-item .search-job-card, .search-job-card")];
      if (splitCards.length > 0) {
        const out = [];
        const seen = new Set();
        for (const card of splitCards) {
          if (out.length >= 45) break;
          let ext = {};
          try {
            const rawExt = card.getAttribute("data-tlg-ext") || "";
            if (rawExt) ext = JSON.parse(decodeURIComponent(rawExt));
          } catch (_) {}
          const rawJobId = String(ext.jobId || "").trim();
          const scmM = (card.getAttribute("data-tlg-scm") || "").match(/cid=(\d+)_(\d+)/);
          const idNum = rawJobId || (scmM ? scmM[2] : "");
          const hunter = String(ext.jobKind || scmM?.[1]) === "1";
          const fullId = idNum ? (!hunter && idNum.length <= 8 ? `19${idNum}` : idNum) : "";
          // 新版卡片子元素使用动态类名，按标题、要求、公司三行读取。
          const lines = i => (card.children?.[i]?.innerText || "").split(/\n+/).map(s => s.trim()).filter(Boolean);
          const head = lines(0);
          const company = lines(2);
          const structured = /^\d+$/.test(idNum) && head.length >= 2 && company.length >= 2;
          const jobTitle = (card.querySelector(".search-job-card-name-text")?.innerText || card.querySelector(".search-job-card-name")?.innerText || (structured ? head[0] : "")).trim();
          const salaryRange = (card.querySelector(".search-job-card-salary")?.innerText || (structured ? head.at(-1) : "")).trim();
          const tags = [...card.querySelectorAll(".search-job-card-tag")].map((n) => (n.innerText || "").trim()).filter(Boolean);
          if (!tags.length && structured) tags.push(...lines(1));
          const expReq = tags.find((t) => /年|经验|不限|应届/.test(t) && !/[kK万]/.test(t)) || "";
          const eduReq = tags.find((t) => /大专|本科|硕士|博士|学历|统招/.test(t)) || "";
          const companyName = (card.querySelector(".search-job-card-comp-name")?.innerText || (structured ? company[0] : "")).trim();
          const city = (card.querySelector(".search-job-card-location")?.innerText || (structured ? company.at(-1) : "")).replace(/-/g, " ").trim();
          const keyId = fullId || `${companyName}::${jobTitle}`;
          if (!jobTitle || !companyName || seen.has(keyId)) continue;
          seen.add(keyId);
          out.push({
            external_id: fullId ? `liepin:${fullId}` : "",
            job_title: jobTitle,
            company_name: companyName,
            salary_range: salaryRange,
            city,
            experience_req: expReq,
            education_req: eduReq,
            scale: "",
            financing: "",
            recruiter_title: "猎聘招聘方",
            welfare_tags: tags.slice(0, 10),
            jd_text: `${jobTitle} ${tags.join(" ")}`.trim(),
            job_url: fullId ? `https://www.liepin.com/${hunter ? "a" : "job"}/${fullId}.shtml` : "",
          });
        }
        return { cards: out, matchedNodes: splitCards.length, emptyNotice: false };
      }

      const boxes = [...document.querySelectorAll(".jobDetailBox, [data-nick='job-detail-job-info']")];
      const out = [];
      const seen = new Set();
      for (const node of boxes) {
        if (out.length >= 45) break;
        const box = node.classList?.contains("jobDetailBox") ? node : (node.closest(".jobDetailBox") || node.parentElement);
        const linkEl = box?.querySelector("a[data-nick='job-detail-job-info'], a[href*='/job/']") || node;
        const rawHref = linkEl?.getAttribute("href") || "";
        const cleanHref = rawHref.split("?")[0];
        const idM = cleanHref.match(/\/job\/(\d+)\.shtml/i);
        const jobId = idM ? idM[1] : "";
        if (!jobId || seen.has(jobId)) continue;
        seen.add(jobId);

        const jobTitle = (box?.querySelector(".jobTitleBox .ellipsis-1")?.innerText || "").trim();
        const city = (box?.querySelector(".jobTitleBox + div, .jobTitleBox .ellipsis-1 + div")?.innerText || "").replace(/[【】]/g, "").replace(/-/g, " ").trim();
        const textLines = (linkEl?.innerText || "").split(/\n+/).map((s) => s.trim()).filter(Boolean);
        const salaryRange = textLines.find((t) => /\d+.*[-~].*\d+[kK万]|薪|面议/.test(t)) || "";
        const expReq = textLines.find((t) => /年|经验|不限|应届/.test(t) && !/[kK万]/.test(t)) || "";
        const eduReq = textLines.find((t) => /大专|本科|硕士|博士|学历|统招/.test(t)) || "";
        const companyName = (box?.querySelector(".companyName, [data-nick='job-detail-company-info'] .companyName")?.innerText || "").trim();
        const compSpans = [...(box?.querySelectorAll("[data-nick='job-detail-company-info'] span") || [])].map((n) => (n.innerText || "").trim()).filter(Boolean);
        const scale = compSpans.find((x) => /人/.test(x)) || "";
        const financing = compSpans.find((x) => /轮|上市|融资/.test(x)) || "";
        const jobUrl = cleanHref.startsWith("http") ? cleanHref : "https://www.liepin.com" + cleanHref;

        if (!jobTitle || !companyName) continue;
        out.push({
          external_id: `liepin:${jobId}`,
          job_title: jobTitle,
          company_name: companyName,
          salary_range: salaryRange,
          city,
          experience_req: expReq,
          education_req: eduReq,
          scale,
          financing,
          recruiter_title: "猎聘招聘方",
          welfare_tags: [expReq, eduReq, ...compSpans.slice(0, 3)].filter(Boolean).slice(0, 10),
          jd_text: `${jobTitle} ${textLines.join(" ")}`.trim(),
          job_url: jobUrl,
        });
      }
      const emptyNotice = boxes.length === 0 && !document.querySelector("a[href*='/job/']") &&
        /^(?:暂无(?:符合条件的|相关|匹配的)?职位|没有找到(?:符合条件的|相关|匹配的)?职位|未找到相关职位)[。！!]?$/m.test(document.body?.innerText || "");
      return { cards: out, matchedNodes: boxes.length, emptyNotice };
    });

    const beforeExisting = skippedExisting;
    const beforeFilter = skippedPreFilter;
    let kwCollected = 0;
    let consecutiveKnown = 0;
    let earlyStopped = false;

    for (const c of cards) {
      if (kwCollected >= totalTarget) break;
      scannedCards++;
      const extId = c.external_id;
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
      let recruiterTitle = c.recruiter_title;
      if (c.job_url && kwCollected < totalTarget) {
        try {
          await page.waitForTimeout(randDelay(1000, 1700));
          await page.goto(c.job_url, { waitUntil: "domcontentloaded", timeout: 20000 });
          await page.waitForTimeout(randDelay(900, 1400));
          const detail = await page.evaluate(() => {
            const jd = (document.querySelector("[data-selector='job-intro-content'], .job-intro-container")?.innerText || "").trim();
            const rec = (document.querySelector("[class*='recruiter-info'], .name-box")?.innerText || "").replace(/\s+/g, " ").trim();
            const labels = [...document.querySelectorAll(".company-other .label-box")].map(el => el.innerText.trim());
            const field = name => (labels.find(line => line.startsWith(name + "：") || line.startsWith(name + ":")) || "")
              .slice(name.length + 1).trim();
            return { jd, rec, address: field("职位地址"), scale: field("人数规模") };
          });
          if (detail.address) c.work_address = detail.address;
          if (detail.scale) c.scale = detail.scale;
          if (detail.jd) jdText = detail.jd;
          if (detail.rec) recruiterTitle = detail.rec.slice(0, 60);
        } catch (_) {}
      }

      const item = {
        ...c,
        recruiter_title: recruiterTitle,
        platform: "liepin",
        jd_text: jdText,
        matched_query: keyword,
      };
      seenIds.add(extId);
      collected.push(item);
      kwCollected++;
      console.log("ITEM_JSON:" + JSON.stringify(item));
      console.error(`[猎聘 SCRAPED ${collected.length}] (${keyword || "默认"} ${kwCollected}/${totalTarget}) ${item.company_name} | ${item.job_title} | ${item.salary_range || "面议"}`);
    }

    keywordStats.push({
      keyword, scanned: cards.length, collected: kwCollected, earlyStopped,
      matchedNodes, skippedExisting: skippedExisting - beforeExisting,
      skippedPreFilter: skippedPreFilter - beforeFilter,
      listStatus: cards.length ? "PARSED" : matchedNodes ? "PARSE_FAILED"
        : emptyNotice ? "EMPTY" : "NO_CARDS_DETECTED",
    });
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
    platform: "liepin",
    taskSpaceId: task.spaceId,
    url: verifyUrl,
    jobs: collected,
    keywordStats,
    stats: { scannedCards, skippedExisting, skippedPreFilter },
  }));
} else {
  console.log("RESULT_JSON:" + JSON.stringify({
    status: "OK",
    platform: "liepin",
    taskSpaceId: task.spaceId,
    jobs: collected,
    keywordStats,
    stats: { scannedCards, skippedExisting, skippedPreFilter },
  }));
}
