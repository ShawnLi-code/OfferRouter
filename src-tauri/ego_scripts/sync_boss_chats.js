const randDelay = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
const profileId = __ARGS__.profileId || "Profile 1";
const maxItems = Number(__ARGS__.maxItems || 300);
const handOffOnVerify = Boolean(__ARGS__.handOffOnVerify !== false);
const syncMode = String(__ARGS__.mode || "incremental") === "full" ? "full" : "incremental";

const task = await taskSpace("boss-sync-chats-" + Date.now(), { profileId });
let handedOff = false;
try {
  const page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));
  if (typeof __orEnableResourceBlock === "function") {
    await __orEnableResourceBlock(page);
  }
  await page.goto("https://www.zhipin.com/web/geek/chat", { waitUntil: "domcontentloaded", timeout: 25000 });
  await page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(randDelay(2200, 3200));

  const verify = await page.evaluate(() => {
    const body = (document.body?.innerText || "").slice(0, 600);
    return /verify-slider|security-check|\/security(?:\/|$)|\/web\/user/i.test(location.pathname)
      || /请完成安全验证|拖动滑块|点击按钮进行验证|访问异常|账号异常|扫码登录/.test(body);
  });
  if (verify) {
    const url = await page.url().catch(() => "");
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
      status: "VERIFICATION_REQUIRED",
      taskSpaceId: handOffOnVerify ? task.spaceId : null,
      url,
      chats: [],
      message: "同步 Boss 沟通列表需要登录或安全验证，请在 Ego 完成后重试",
    }));
    process.exit(0);
  }

  const scrollRounds = syncMode === "full" ? 20 : 3;
  for (let s = 0; s < scrollRounds; s++) {
    await page.evaluate(() => {
      const box = document.querySelector(".user-list, .chat-user, .geek-list");
      if (box) box.scrollTop += 600;
    }).catch(() => {});
    await page.waitForTimeout(700);
  }

  const chats = await page.evaluate(({ limit, syncMode }) => {
    const nodes = [...document.querySelectorAll(".user-list .friend-content, .chat-user .friend-content, li.friend-content, .geek-item, [class*='friend-item']")];
    const seen = new Set();
    const out = [];
    for (const el of nodes) {
      if (out.length >= limit) break;
      const li = el.closest("li") || el.parentElement;
      const vue = li?.__vue__ || el.__vue__ || {};
      const vueData = vue._props?.source || vue.data || vue.source || vue.friend || {};
      const nameSpan = (el.querySelector(".name-text")?.innerText || "").trim();
      const boxSpans = [...el.querySelectorAll(".name-box > span")]
        .map((s) => (s.innerText || "").trim())
        .filter(Boolean);
      const domCompany = boxSpans.find((t) => t && t !== nameSpan && !/^(?:HR|招聘者|经理|主管|总监|CEO|CTO|人事)$/i.test(t)) || "";
      const companyName = String(vueData.brandName || vueData.companyName || domCompany || "").trim();
      const jobTitle = String(vueData.positionName || vueData.jobName || "").trim();
      const recruiterName = String(vueData.name || vueData.geekName || nameSpan || "HR").trim();
      const lastMsg = String(vueData.lastText || vueData.lastMsg || el.querySelector(".last-msg-text")?.innerText || "").trim();
      const externalId = String(vueData.encryptJobId || "").trim();
      const hrReplied = vueData.lastIsSelf === false || vueData.lastIsSelf === 0;
      const unreadCount = Number(vueData.unreadCount || 0);
      const relationType = Number(vueData.relationType || 0);
      if (syncMode === "incremental" && !(unreadCount > 0 || hrReplied || relationType === 1)) continue;
      const lines = (el.innerText || "").split(/\n+/).map((x) => x.trim()).filter(Boolean);
      const key = (externalId || (companyName + "|" + jobTitle + "|" + recruiterName)).toLowerCase();
      if (!companyName && !lines.length) continue;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        idx: out.length,
        domIdx: nodes.indexOf(el),
        external_id: externalId,
        peer: String(vueData.encryptUid || vueData.encryptBossId || vueData.uid || ""),
        company_name: companyName,
        job_title: jobTitle,
        salary_range: String(vueData.salaryDesc || "").trim(),
        city: String(vueData.locationName || "").trim(),
        recruiter_name: recruiterName,
        last_msg: lastMsg,
        hr_replied: hrReplied,
        unread_count: unreadCount,
        relation_type: relationType,
        raw_text: lines.join(" | ").slice(0, 140),
      });
    }
    return out;
  }, { limit: maxItems, syncMode });

  if (syncMode === "incremental") {
    const deadline = Date.now()+30000;
    const ordered = [...chats].sort((a,b)=>b.unread_count-a.unread_count);
    for (const ch of ordered) {
      ch.thread = Date.now() >= deadline
        ? {messages:[], contextComplete:false, truncated:true, reason:"TIME_BUDGET"}
        : await readBossThread(page,ch,deadline).catch(()=>({messages:[],contextComplete:false,truncated:true,reason:"READ_FAILED"}));
    }
  }

  const stageKeys = { INTERVIEW: [], EXCHANGED: [], NOT_INTERESTED: [] };
  const tabDefs = [
    { label: "有面试", stage: "INTERVIEW" },
    { label: "有交换", stage: "EXCHANGED" },
    { label: "不感兴趣", stage: "NOT_INTERESTED" },
  ];
  for (const td of tabDefs) {
    const clicked = await page.evaluate((tabName) => {
      const moreBtn = [...document.querySelectorAll(".chat-filter span, .label-list span, .user-list-top span, [class*='filter'] span")].find((s) => (s.innerText || "").trim().startsWith("更多"));
      const findTab = () => [...document.querySelectorAll(".chat-filter span, .label-list span, .user-list-top span, [class*='filter'] span, .dropdown-list span, li")].find((s) => (s.innerText || "").replace(/\d+/g, "").trim() === tabName);
      let el = findTab();
      if ((!el || el.offsetParent === null) && moreBtn) {
        moreBtn.click();
        el = findTab();
      }
      if (!el) return false;
      el.click();
      return true;
    }, td.label).catch(() => false);
    if (!clicked) continue;
    await page.waitForTimeout(550);
    const matchedKeys = await page.evaluate(() => {
      const nodes = [...document.querySelectorAll(".user-list .friend-content, .chat-user .friend-content, li.friend-content")];
      return nodes.map((el) => {
        const li = el.closest("li") || el.parentElement;
        const vue = li?.__vue__ || el.__vue__ || {};
        const v = vue._props?.source || vue.data || vue.source || vue.friend || {};
        const ext = String(v.encryptJobId || "").trim();
        const brand = String(v.brandName || v.companyName || "").trim();
        const pos = String(v.positionName || v.jobName || "").trim();
        return ext || (brand + "|" + pos).toLowerCase();
      }).filter(Boolean);
    }).catch(() => []);
    stageKeys[td.stage] = matchedKeys;
  }
  await page.evaluate(() => {
    const allTab = [...document.querySelectorAll(".chat-filter span, .label-list span, .user-list-top span, [class*='filter'] span")].find((s) => (s.innerText || "").replace(/\d+/g, "").trim() === "全部");
    allTab?.click();
  }).catch(() => {});
  await page.waitForTimeout(350);

  const interviewSet = new Set(stageKeys.INTERVIEW);
  const exchangedSet = new Set(stageKeys.EXCHANGED);
  const notIntSet = new Set(stageKeys.NOT_INTERESTED);
  for (const ch of chats) {
    const k = ch.external_id || (ch.company_name + "|" + ch.job_title).toLowerCase();
    if (interviewSet.has(k)) ch.boss_stage = "INTERVIEW";
    else if (exchangedSet.has(k)) ch.boss_stage = "EXCHANGED";
    else if (notIntSet.has(k)) ch.boss_stage = "NOT_INTERESTED";
    else if (ch.relation_type === 1 || (ch.hr_replied && !ch.raw_text)) ch.boss_stage = "NEW_GREET";
    else ch.boss_stage = "CHATTING";
  }

  for (const ch of syncMode === "full" ? chats.slice(0, 12) : []) {
    if (ch.job_title && ch.salary_range) continue;
    await page.click(".user-list .friend-content >> nth=" + ch.domIdx, { label: "read chat header job info" }).catch(() => {});
    await page.waitForTimeout(750);
    const hdr = await page.evaluate(() => {
      const box = document.querySelector(".chat-position-content, .position-main");
      if (!box) return {};
      const vue = box.__vue__ || box.closest(".position-main")?.__vue__ || {};
      const src = vue._props?.data || vue.data || vue.positionInfo || {};
      return {
        job_title: (box.querySelector(".position-name")?.innerText || src.positionName || "").trim(),
        salary_range: (box.querySelector(".salary")?.innerText || src.salaryDesc || "").trim(),
        city: (box.querySelector(".city")?.innerText || src.locationName || "").trim(),
        external_id: String(src.encryptJobId || "").trim(),
      };
    }).catch(() => ({}));
    if (hdr.job_title) ch.job_title = hdr.job_title;
    if (hdr.salary_range) ch.salary_range = hdr.salary_range;
    if (hdr.city) ch.city = hdr.city;
    if (hdr.external_id && !ch.external_id) ch.external_id = hdr.external_id;
  }

  await task.finish({ keep: [] });
  console.log("RESULT_JSON:" + JSON.stringify({ status: "OK", mode: syncMode, chats }));
} finally {
  if (!handedOff) {
    await task.finish({ keep: [] }).catch(() => {});
  }
}
