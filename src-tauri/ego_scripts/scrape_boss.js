const randDelay = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
const knownSet = new Set(__ARGS__.existingIds || []);
const skipExisting = Boolean(__ARGS__.skipExisting !== false);
const filterMinSalaryK = Number(__ARGS__.filterMinSalaryK ?? 0);
const excludeIntern = Boolean(__ARGS__.excludeIntern !== false);
const excludeNonQa = Boolean(__ARGS__.excludeNonQa);
const jobProfilePreset = String(__ARGS__.jobProfilePreset || "general");
const customExcludeKeywords = Array.isArray(__ARGS__.customExcludeKeywords)
  ? __ARGS__.customExcludeKeywords.map((s) => String(s || "").toLowerCase()).filter(Boolean)
  : [];
const targetCityName = String(__ARGS__.targetCityName || "");
const maxClickBudget = Number(__ARGS__.maxClickBudget || 32);
const totalTarget = Number(__ARGS__.safeMax || 10);
const safeMinDelay = Number(__ARGS__.safeMinDelay || 4500);
const safeMaxDelay = Number(__ARGS__.safeMaxDelay || 8500);
const earlyStopKnownStreak = Number(__ARGS__.earlyStopKnownStreak || 15);
const profileId = __ARGS__.profileId || "Profile 1";
const activePolicy = String(__ARGS__.minHrActive || "week");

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
  const dayM = s.match(/(\d+(?:\.\d+)?)\s*[-~到至]?\s*\d*\s*元?\s*\/\s*天/);
  if (dayM) return Number(((Number(dayM[1]) * 21.75) / 1000).toFixed(1));
  const kM = s.match(/(\d+(?:\.\d+)?)\s*[-~到至]\s*\d+(?:\.\d+)?\s*[kK千]/);
  if (kM) return Number(kM[1]);
  const sM = s.match(/(\d+(?:\.\d+)?)\s*[kK千]/);
  return sM ? Number(sM[1]) : null;
}

const task = await taskSpace("boss-scrape-jobs-" + Date.now(), { profileId });
let handedOff = false;
const collected = [];
const seenIds = new Set();
const keywordStats = [];
let skippedExisting = 0;
let skippedPreFilter = 0;
let detailClicks = 0;
let scannedIdx = 0;
let earlyStoppedKeywords = 0;
let verifyUrl = "";

try {
  const page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));
  if (typeof __orEnableResourceBlock === "function") {
    await __orEnableResourceBlock(page);
  }

  async function checkVerify() {
    return await page.evaluate(() => {
      const body = (document.body?.innerText || "").slice(0, 700);
      return /verify-slider|security-check|\/security(?:\/|$)|\/web\/user/i.test(location.pathname)
        || /请完成安全验证|拖动滑块|点击按钮进行验证|访问异常|账号异常|扫码登录/.test(body);
    });
  }

  async function handOffVerify(urlFallback) {
    if (typeof __orDisableResourceBlock === "function") {
      await __orDisableResourceBlock(page);
      await page.reload({ waitUntil: "domcontentloaded", timeout: 15000 }).catch(() => {});
    }
    handedOff = true;
    verifyUrl = await page.url().catch(() => urlFallback || "");
    await task.handOff();
  }

  const maxScanCards = Math.min(165, Math.max(75, totalTarget * 4 + 30));

  for (let sIdx = 0; sIdx < searches.length; sIdx++) {
    const { keyword, searchUrl } = searches[sIdx];
    console.log("PATROL_PROGRESS:" + JSON.stringify({
      step: sIdx + 1,
      total: searches.length,
      keyword,
      savedCount: collected.length,
    }));
    console.error(`[PATROL ${sIdx + 1}/${searches.length}] 切换关键词「${keyword || "默认"}」...`);

    await page.goto(searchUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForSelector(".job-card-wrap", { timeout: 10000 }).catch(() => {});
    await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(randDelay(1800, 3000));

    if (await checkVerify()) {
      await handOffVerify(searchUrl);
      break;
    }

    let scrollStalls = 0;
    let kwCollected = 0;
    let kwClicks = 0;
    let kwScanned = 0;
    let consecutiveKnown = 0;
    let earlyStopped = false;
    let stopReason = "";
    let kwSkippedExisting = 0;
    let kwSkippedPreFilter = 0;

    for (let idx = 0; idx < maxScanCards && kwCollected < totalTarget && kwClicks < maxClickBudget; idx++) {
      scannedIdx++;
      kwScanned++;
      let cardCount = await page.evaluate(() => document.querySelectorAll(".job-card-wrap").length);
      while (idx >= cardCount && scrollStalls < 3) {
        await page.evaluate(() => {
          const cards = document.querySelectorAll(".job-card-wrap");
          cards[cards.length - 1]?.scrollIntoView({ block: "end" });
          window.scrollBy(0, 620);
        }).catch(() => {});
        await page.mouse.wheel(0, 560, { label: "scroll job list slowly" }).catch(() => {});
        await page.waitForTimeout(randDelay(2200, 3400));
        const afterCount = await page.evaluate(() => document.querySelectorAll(".job-card-wrap").length);
        if (afterCount <= cardCount) {
          scrollStalls++;
          if (scrollStalls >= 2) break;
        } else {
          scrollStalls = 0;
        }
        cardCount = afterCount;
      }
      if (idx >= cardCount) {
        stopReason = "card_list_exhausted";
        break;
      }

      const listMeta = await page.evaluate((i) => {
        const el = document.querySelectorAll(".job-card-wrap")[i];
        if (!el) return null;
        const d = el.__vue__?.data || {};
        const href = el.querySelector("a.job-name")?.getAttribute("href") || "";
        const encId = d.encryptJobId || href.split("?")[0] || "";
        return {
          encryptId: encId,
          jobName: d.jobName || (el.querySelector(".job-name")?.innerText || "").trim(),
          brandName: d.brandName || "",
          salaryDesc: d.salaryDesc || "",
          jobExperience: d.jobExperience || "",
          daysPerWeekDesc: d.daysPerWeekDesc || "",
          cityName: d.cityName || "",
          outland: Boolean(d.outland),
        };
      }, idx);
      if (!listMeta) {
        stopReason = "card_meta_unavailable";
        break;
      }

      if (skipExisting && listMeta.encryptId && (knownSet.has(listMeta.encryptId) || seenIds.has(listMeta.encryptId))) {
        skippedExisting++;
        kwSkippedExisting++;
        consecutiveKnown++;
        if (consecutiveKnown >= earlyStopKnownStreak && kwScanned >= 12) {
          earlyStopped = true;
          earlyStoppedKeywords++;
          stopReason = "early_stop_known_streak";
          console.log("PATROL_INFO:" + JSON.stringify({
            code: "EARLY_STOP",
            level: "info",
            keyword,
            knownStreak: consecutiveKnown,
            threshold: earlyStopKnownStreak,
            scanned: kwScanned,
            message: `关键词「${keyword}」连续命中 ${consecutiveKnown} 个已知岗位，提前切词（正常去重）`,
          }));
          break;
        }
        continue;
      }
      consecutiveKnown = 0;

      let preSkipReason = "";
      const t = String(listMeta.jobName || "");
      const tLow = t.toLowerCase();
      const exp = String(listMeta.jobExperience || "");
      if (excludeIntern && (/实习|兼职|校招|管培生|暑期/.test(t) || listMeta.daysPerWeekDesc || /(天\/周|个月|在校|应届)/.test(exp))) {
        preSkipReason = "实习/应届";
      } else if (customExcludeKeywords.some((kw) => tLow.includes(kw))) {
        preSkipReason = "自定义排除";
      } else if (filterMinSalaryK > 0) {
        const salMin = parseSalaryMinK(listMeta.salaryDesc);
        if (salMin !== null && salMin < filterMinSalaryK) preSkipReason = "低于起薪";
      }
      if (!preSkipReason && targetCityName && (listMeta.outland || (listMeta.cityName && !listMeta.cityName.includes(targetCityName)))) {
        preSkipReason = "异地";
      }
      if (!preSkipReason && jobProfilePreset === "qa_ai" && excludeNonQa) {
        const obviousNonQa = /销售|商务|BD|客服|运营|产品经理|产品专家|产品策划|Java开发|前端开发|后端开发|全栈开发|算法工程师|解决方案工程师|实施工程师|自动驾驶|智能驾驶|智驾测试|路测员|安全员|动环|充电桩|电气.*调试|自控调试|硬件测试|元器件测试|整车集成|车身域|EMC|安规|射频测试|测试\s*[\/／]\s*(?:C|Java|Python|开发)/i.test(t);
        if (obviousNonQa && !/软件测试|AI测试|大模型测试|模型评测|AI评测/.test(t)) {
          preSkipReason = "明显非软件AI测";
        }
      }
      if (preSkipReason) {
        skippedPreFilter++;
        kwSkippedPreFilter++;
        continue;
      }

      const targetPoint = await page.evaluate((i) => {
        const cards = document.querySelectorAll(".job-card-wrap");
        const el = cards[i];
        if (!el) return null;
        el.scrollIntoView({ block: "center" });
        const r = el.getBoundingClientRect();
        const cData = el.__vue__?.data || {};
        return {
          x: Math.round(r.left + r.width * 0.82),
          y: Math.round(r.top + r.height * 0.78),
          expectedEncryptId: cData.encryptJobId || "",
        };
      }, idx);
      if (!targetPoint) {
        stopReason = "card_meta_unavailable";
        break;
      }

      await page.waitForTimeout(randDelay(700, 1400));
      await page.mouse.move(targetPoint.x, targetPoint.y, { steps: 6, label: "move to job card" }).catch(() => {});
      await page.mouse.click(targetPoint.x, targetPoint.y, { label: "select job card" });
      detailClicks++;
      kwClicks++;
      await page.waitForTimeout(randDelay(1800, 3000));

      if (await checkVerify()) {
        stopReason = "verification_required";
        await handOffVerify(searchUrl);
        break;
      }

      if (targetPoint.expectedEncryptId) {
        await page.waitForFunction(
          (expId) => {
            const d = document.querySelector(".job-detail-box")?.__vue__?.data;
            return d?.jobInfo?.encryptId === expId;
          },
          targetPoint.expectedEncryptId,
          { timeout: 6000 }
        ).catch(() => {});
      }

      await page.mouse.move(780, 420, { steps: 5, label: "move to job detail" }).catch(() => {});
      await page.mouse.wheel(0, 240, { label: "read jd details" }).catch(() => {});
      await page.waitForTimeout(randDelay(safeMinDelay, safeMaxDelay));
      if (detailClicks > 0 && detailClicks % 12 === 0) {
        const segMs = randDelay(14000, 22000);
        console.error(`[COOLDOWN] 已连续点看 ${detailClicks} 个新详情，分段休眠 ${Math.round(segMs / 1000)}s 防风控...`);
        await page.waitForTimeout(segMs);
      } else if (detailClicks > 0 && detailClicks % 6 === 0) {
        await page.waitForTimeout(randDelay(4500, 7500));
      }

      const item = await page.evaluate((i) => {
        const cardEl = document.querySelectorAll(".job-card-wrap")[i];
        const cardVue = cardEl?.__vue__?.data || {};
        const detailEl = document.querySelector(".job-detail-box");
        const detailVue = detailEl?.__vue__?.data || {};
        const jobInfo = detailVue.jobInfo || {};
        const brandComInfo = detailVue.brandComInfo || {};
        const bossInfo = detailVue.bossInfo || {};

        const jobTitle = jobInfo.jobName || cardVue.jobName || (detailEl?.querySelector(".job-name")?.innerText || "").trim();
        const companyName = brandComInfo.brandName || cardVue.brandName || (cardEl?.querySelector(".boss-name")?.innerText || "").trim();
        const scale = brandComInfo.scaleName || cardVue.brandScaleName || "";
        const financing = brandComInfo.stageName || cardVue.brandStageName || "";
        const industry = brandComInfo.industryName || cardVue.brandIndustry || "";
        const recruiterTitle = bossInfo.title || cardVue.bossTitle || "";
        const recruiterName = bossInfo.name || cardVue.bossName || "";
        const salaryRange = jobInfo.salaryDesc || cardVue.salaryDesc || (detailEl?.querySelector(".job-salary")?.innerText || "").trim();
        const jdText = jobInfo.postDescription || (detailEl?.querySelector(".job-detail-body .desc")?.innerText || "").trim();
        const companyIntro = (brandComInfo.introduce || "").trim();
        const recruiterActive = bossInfo.activeTimeDesc || (cardVue.bossOnline ? "在线" : "") || "";
        const moreHref = detailEl?.querySelector(".more-job-btn")?.getAttribute("href") || cardEl?.querySelector("a.job-name")?.getAttribute("href") || "";
        const externalId = jobInfo.encryptId || cardVue.encryptJobId || moreHref.split("?")[0] || (companyName + "::" + jobTitle);
        const domAddress = (detailEl?.querySelector(".location-address, .job-address")?.innerText || "")
          .replace(/^工作地址\s*/g, "")
          .replace(/点击查看地图/g, "")
          .trim();
        const workAddress = (jobInfo.address || domAddress || "").trim();
        const areaDistrict = [cardVue.areaDistrict, cardVue.businessDistrict].filter(Boolean).join("·");
        const normalizeTags = (list) => {
          if (!Array.isArray(list)) return [];
          return list
            .map((x) => (typeof x === "string" ? x : x?.name || x?.label || x?.text || ""))
            .map((x) => String(x).trim())
            .filter(Boolean);
        };
        const domWelfare = [...document.querySelectorAll(
          ".job-detail-box .job-tags span, .job-detail-box .welfare-tag, .job-detail-box .job-welfare span, .job-detail-box [class*='welfare'] span"
        )].map((el) => (el.innerText || "").trim()).filter(Boolean);
        const welfareTags = [...new Set([
          ...normalizeTags(jobInfo.welfareList),
          ...normalizeTags(brandComInfo.welfareList),
          ...normalizeTags(cardVue.welfareList),
          ...domWelfare,
        ])].slice(0, 24);
        const scheduleSources = [
          brandComInfo.workTime,
          brandComInfo.restTime,
          jobInfo.workTime,
          jobInfo.restTime,
          jobInfo.workTimeDesc,
        ].map((x) => String(x || "").trim()).filter(Boolean);
        const scheduleLine = String(jdText || "").split(/\n+/).map((x) => x.trim()).find((line) =>
          /双休|大小周|单休|排班|作息|工作时间|上班时间|弹性工作|不打卡/.test(line)
        );
        const workTimeHint = (scheduleSources[0] || scheduleLine || "").slice(0, 120);

        return {
          external_id: externalId,
          job_title: jobTitle,
          company_name: companyName,
          customer_brand: brandComInfo.customerBrandName === companyName ? "" : brandComInfo.customerBrandName || "",
          scale,
          financing,
          industry,
          city: jobInfo.locationName || cardVue.cityName || "",
          area_district: areaDistrict,
          work_address: workAddress,
          longitude: jobInfo.longitude ?? null,
          latitude: jobInfo.latitude ?? null,
          recruiter_title: recruiterTitle,
          recruiter_name: recruiterName,
          recruiter_active: recruiterActive,
          salary_range: salaryRange,
          experience_req: jobInfo.experienceName || cardVue.jobExperience || "",
          education_req: jobInfo.degreeName || cardVue.jobDegree || "",
          jd_text: jdText,
          company_intro: companyIntro,
          welfare_tags: welfareTags,
          work_time_hint: workTimeHint,
          job_url: moreHref ? (moreHref.startsWith("http") ? moreHref : "https://www.zhipin.com" + moreHref) : location.href,
        };
      }, idx);

      const passesActive = (() => {
        const act = String(item?.recruiter_active || "");
        if (!act || activePolicy === "all") return true;
        if (/离线|半年前|3月前|半年内|三月内|2月前/.test(act)) return false;
        if (activePolicy === "today") return /在线|刚刚|分钟|小时|今日/.test(act);
        if (activePolicy === "3days") return /在线|刚刚|分钟|小时|今日|昨日|3日|[1-3]天内/.test(act);
        if (activePolicy === "week") return /在线|刚刚|分钟|小时|今日|昨日|天内|本周|3日|7日/.test(act);
        if (activePolicy === "month") return !/半年前|3月前|三月内|半年内/.test(act);
        return true;
      })();

      if (item && item.company_name && item.job_title && !passesActive) {
        console.error(`[SKIP INACTIVE] ${item.company_name} | ${item.job_title}（HR状态：${item.recruiter_active}）`);
        continue;
      }

      if (item && item.company_name && item.job_title && !seenIds.has(item.external_id)) {
        seenIds.add(item.external_id);
        item.matched_query = keyword;
        collected.push(item);
        kwCollected++;
        console.log("ITEM_JSON:" + JSON.stringify(item));
        console.error(`[SCRAPED ${collected.length}] (${keyword || "默认"} ${kwCollected}/${totalTarget}) ${item.company_name} | ${item.job_title} | ${item.salary_range}`);
      }
    }

    if (!stopReason) {
      if (kwCollected >= totalTarget) stopReason = "target_reached";
      else if (kwClicks >= maxClickBudget) stopReason = "click_budget_reached";
      else if (kwScanned >= maxScanCards) stopReason = "scan_limit_reached";
      else stopReason = "card_list_exhausted";
    }

    keywordStats.push({
      keyword,
      scanned: kwScanned,
      collected: kwCollected,
      skippedExisting: kwSkippedExisting,
      skippedPreFilter: kwSkippedPreFilter,
      earlyStopped,
      stopReason,
      ...(earlyStopped ? {
        earlyStopKnownStreak: consecutiveKnown,
        earlyStopThreshold: earlyStopKnownStreak,
      } : {}),
    });

    if (handedOff) break;
    if (sIdx < searches.length - 1) {
      await page.waitForTimeout(randDelay(1200, 2200));
    }
  }
} finally {
  if (!handedOff) {
    await task.finish({ keep: [] }).catch(() => {});
  }
}

if (handedOff) {
  console.log("RESULT_JSON:" + JSON.stringify({
    status: "VERIFICATION_REQUIRED",
    taskSpaceId: task.spaceId,
    url: verifyUrl,
    jobs: collected,
    keywordStats,
    stats: { scannedCards: scannedIdx, detailClicks, skippedExisting, skippedPreFilter, earlyStoppedKeywords },
  }));
} else {
  console.log("RESULT_JSON:" + JSON.stringify({
    status: "OK",
    taskSpaceId: task.spaceId,
    jobs: collected,
    keywordStats,
    stats: { scannedCards: scannedIdx, detailClicks, skippedExisting, skippedPreFilter, earlyStoppedKeywords },
  }));
}
