const randDelay = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
const profileId = __ARGS__.profileId || "Profile 1";
const targetMeta = {
  externalId: String(__ARGS__.externalId || ""),
  companyName: String(__ARGS__.companyName || ""),
  jobTitle: String(__ARGS__.jobTitle || ""),
  recruiterName: String(__ARGS__.recruiterName || ""),
};

const task = await taskSpace("boss-read-chat-" + Date.now(), { profileId });
let handedOff = false;
try {
  const page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));
  await page.goto("https://www.zhipin.com/web/geek/chat", { waitUntil: "domcontentloaded", timeout: 20000 });
  if (__ARGS__.fast !== false) {
    await page.waitForSelector(".user-list .friend-content, .chat-user .friend-content, li.friend-content", { timeout: 7000 }).catch(() => {});
    await page.waitForTimeout(700);
  } else {
    await page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(randDelay(2000, 2800));
  }

  const verify = await page.evaluate(() => {
    const body = (document.body?.innerText || "").slice(0, 600);
    return /verify-slider|security-check|\/security(?:\/|$)|\/web\/user/i.test(location.pathname)
      || /请完成安全验证|拖动滑块|点击按钮进行验证|访问异常|账号异常|扫码登录/.test(body);
  });
  if (verify) {
    handedOff = true;
    const url = await page.url().catch(() => "");
    await task.handOff();
    console.log("RESULT_JSON:" + JSON.stringify({
      status: "VERIFICATION_REQUIRED",
      taskSpaceId: task.spaceId,
      url,
      messages: [],
      message: "拉取 Boss 对话需要登录或安全验证，请在 Ego 完成后重试",
    }));
    process.exit(0);
  }

  const result = await readBossThread(page, {
    external_id: targetMeta.externalId, job_title: targetMeta.jobTitle,
    company_name: targetMeta.companyName, recruiter_name: targetMeta.recruiterName,
  }, Date.now() + (__ARGS__.fast !== false ? 8000 : 12000), { fast: __ARGS__.fast !== false, budgetMs: __ARGS__.fast !== false ? 4000 : 15000 });
  console.log("RESULT_JSON:" + JSON.stringify({
    status: (result.contextComplete || result.visibleVerified) ? "OK" : "CHECK_HISTORY", ...result,
  }));
} finally {
  if (!handedOff) {
    await task.finish({ keep: [] }).catch(() => {});
  }
}
