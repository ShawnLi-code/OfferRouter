const profileId = __ARGS__.profileId || "Profile 1";
const task = await taskSpace("boss-phone-" + Date.now(), { profileId });
try {
  const page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));
  await page.goto("https://www.zhipin.com/web/geek/resume", { waitUntil: "domcontentloaded", timeout: 25000 });
  await page.waitForTimeout(1800);
  const res = await page.evaluate(() => {
    const txt = (document.querySelector(".resume-baseInfo, .resume-userinfo")?.innerText || document.body?.innerText || "");
    const m = txt.match(/1[3-9]\d[\d*]{4,8}\d{2,4}/);
    return { phone: m ? m[0] : "" };
  });
  await task.finish({ keep: [] });
  console.log("RESULT_JSON:" + JSON.stringify({ status: "OK", phone: res.phone }));
} finally {
  await task.finish({ keep: [] }).catch(() => {});
}
