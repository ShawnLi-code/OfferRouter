const randDelay = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
const companies = Array.isArray(__ARGS__.companies) ? __ARGS__.companies : [];
const profileId = __ARGS__.profileId || "Profile 1";
const task = await taskSpace("boss-intel-search-" + Date.now(), { profileId });
const results = {};
try {
  const page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));
  if (typeof __orEnableResourceBlock === "function") {
    await __orEnableResourceBlock(page);
  }

  async function queryBaidu(wd) {
    const url = "https://www.baidu.com/s?wd=" + encodeURIComponent(wd);
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 22000 }).catch(() => {});
    await page.waitForTimeout(randDelay(1300, 2100));
    const needVerify = await page.evaluate(() => /wappass\.baidu\.com|安全验证/.test(location.href + (document.title || "")));
    if (needVerify) return { blocked: true, items: [] };
    const items = await page.evaluate(() => {
      const out = [];
      document.querySelectorAll("#content_left .c-container, #content_left .result").forEach((el) => {
        const title = (el.querySelector("h3")?.innerText || "").trim();
        const href = el.querySelector("h3 a")?.href || "";
        const snippet = (el.innerText || "").replace(/\s+/g, " ").trim().slice(0, 380);
        if (title && snippet) out.push({ title, url: href, snippet });
      });
      return out.slice(0, 7);
    });
    return { blocked: false, items };
  }

  for (let i = 0; i < companies.length; i++) {
    const name = companies[i];
    const shortBrand = name
      .replace(/^(?:中国|广东|深圳|广州|北京|上海|杭州|成都|河北|香港)/g, "")
      .replace(/(?:科技游戏|信息技术|网络科技|教育科技|电子科技|广告传媒|数字科技|科技有限公司|有限责任公司|股份有限公司|科技|信息|网络|软件|智能|电子|股份|有限|责任|公司|集团|游戏|传媒|贸易|教育|咨询|服饰|服务|（.*?）|\(.*?\))/g, "")
      .trim();

    const q1 = shortBrand && shortBrand.length >= 2 && shortBrand !== name
      ? `("${name}" OR "${shortBrand}") (爱企查 OR 天眼查 OR 企查查 OR 参保人数 OR 融资)`
      : `"${name}" (爱企查 OR 天眼查 OR 企查查 OR 参保人数 OR 融资)`;
    const r1 = await queryBaidu(q1);
    if (r1.blocked) { results[name] = { query: q1, blocked: true }; break; }

    let registeredName = "";
    const fullRe = /([\u4e00-\u9fa5]{2,22}(?:股份有限公司|有限责任公司|有限公司))/g;
    const counts = new Map();
    const stem = shortBrand.slice(0, 2);
    for (const it of r1.items) {
      const txt = `${it.title} ${it.snippet}`;
      for (const m of txt.matchAll(fullRe)) {
        if ((shortBrand.length >= 2 && m[1].includes(shortBrand)) || (stem.length >= 2 && m[1].includes(stem)) || m[1].includes(name)) {
          counts.set(m[1], (counts.get(m[1]) || 0) + 1);
        }
      }
    }
    registeredName = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)[0]?.[0] || "";

    const entityExpr = registeredName && registeredName !== name
      ? `("${registeredName}" OR "${name}"${shortBrand.length >= 2 ? ` OR "${shortBrand}"` : ""})`
      : (shortBrand && shortBrand.length >= 2 && shortBrand !== name ? `("${name}" OR "${shortBrand}")` : `"${name}"`);

    const q2 = `${entityExpr} (主营业务 OR 核心产品 OR 营收 OR 盈利 OR 融资 OR 商业模式)`;
    const r2 = await queryBaidu(q2);
    if (r2.blocked) { results[name] = { query: q2, blocked: true }; break; }

    const q3 = `${entityExpr} (知乎 OR 脉脉 OR 看准 OR 双休 OR 福利 OR 加班 OR 欠薪 OR 裁员 OR 外包)`;
    const r3 = await queryBaidu(q3);
    if (r3.blocked) { results[name] = { query: q3, blocked: true }; break; }

    const teamQuery = '"' + (registeredName || name) + '" (创始人 OR 研发团队 OR 测试团队 OR 产品交付 OR 投资机构)';
    const team = await queryBaidu(teamQuery);
    results[name] = {
      teamSearchBlocked: Boolean(team.blocked),
      query: `${q1} || ${q2} || ${q3} || ${teamQuery}`,
      blocked: false,
      registeredName,
      creditItems: r1.items,
      bizItems: r2.items,
      repItems: r3.items,
      bgItems: team.blocked ? [] : (team.items || []).slice(0, 2),
    };
    if (team.blocked) break;
    if (i < companies.length - 1) {
      await page.waitForTimeout(randDelay(1200, 2000));
    }
  }
} finally {
  await task.finish({ keep: [] }).catch(() => {});
}
console.log("RESULT_JSON:" + JSON.stringify({ status: "OK", results }));
