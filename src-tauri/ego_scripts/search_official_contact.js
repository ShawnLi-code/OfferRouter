const randDelay = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
const companyName = String(__ARGS__.companyName || "").trim();
const jobTitle = String(__ARGS__.jobTitle || "").trim();
const profileId = __ARGS__.profileId || "Profile 1";

const task = await taskSpace("official-contact-" + Date.now(), { profileId });
try {
  const page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));
  if (!companyName) {
    console.log("RESULT_JSON:" + JSON.stringify({ status: "OK", officialUrls: [], emails: [], searchUrl: "" }));
    process.exit(0);
  }
  if (typeof __orEnableResourceBlock === "function") {
    await __orEnableResourceBlock(page);
  }

  const query = `"${companyName}" (官网 招聘 OR 投递邮箱 OR hr@)`;
  const searchUrl = `https://www.baidu.com/s?wd=${encodeURIComponent(query)}`;
  await page.goto(searchUrl, { waitUntil: "domcontentloaded", timeout: 25000 });
  await page.waitForTimeout(randDelay(1400, 2200));

  const blocked = await page.evaluate(() => /wappass\.baidu\.com|安全验证/.test(location.href + (document.title || "")));
  if (blocked) {
    console.log("RESULT_JSON:" + JSON.stringify({ status: "OK", blocked: true, officialUrls: [], emails: [], searchUrl }));
    process.exit(0);
  }

  const data = await page.evaluate(() => {
    const blockedHosts = /zhihu\.com|zhipin\.com|zhaopin\.com|51job\.com|liepin\.com|nowcoder\.com|qichacha\.com|tianyancha\.com|aiqicha|kanzhun\.com|maimai\.cn|lagou\.com|shixiseng\.com|yingjiesheng\.com|jobui\.com|baike\.baidu/i;
    const containers = [...document.querySelectorAll("#content_left .c-container, #content_left .result")];
    const urlMap = new Map();
    const textChunks = [];
    for (const el of containers.slice(0, 10)) {
      const a = el.querySelector("h3 a");
      const title = (el.querySelector("h3")?.innerText || "").replace(/\s+/g, " ").trim();
      const href = (a?.href || "").trim();
      const snippet = (el.innerText || "").replace(/\s+/g, " ").trim();
      if (snippet) textChunks.push(snippet);
      const isThirdParty = /智联|Boss直聘|前程无忧|51job|猎聘|牛客|爱企查|企查查|天眼查|看准|脉脉|百度百科/.test(title);
      if (href && !blockedHosts.test(href) && !isThirdParty && !urlMap.has(href)) {
        urlMap.set(href, { title: title || href, url: href });
      }
    }

    const combinedText = textChunks.join("\n");
    const emailMatches = combinedText.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || [];
    const emailSet = new Set();
    for (const raw of emailMatches) {
      const e = raw.toLowerCase().replace(/[.,;:)>]+$/, "");
      if (!/\.(png|jpg|jpeg|gif|svg|css|js)$/i.test(e)) {
        emailSet.add(e);
      }
    }
    const emails = [...emailSet].sort((a, b) => {
      const score = (x) => (/^(hr|zhaopin|recruit|jobs?|talent|career|join)@/i.test(x) ? 0 : 1);
      return score(a) - score(b);
    }).slice(0, 6);

    return { officialUrls: [...urlMap.values()].slice(0, 5), emails };
  });

  console.log("RESULT_JSON:" + JSON.stringify({
    status: "OK",
    officialUrls: data.officialUrls || [],
    emails: data.emails || [],
    searchUrl,
    jobTitle,
  }));
} finally {
  await task.finish({ keep: [] }).catch(() => {});
}
