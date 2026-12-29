const profileId = __ARGS__.profileId || "Profile 1";
const trackKey = __ARGS__.trackKey || "primary";
const task = await taskSpace("boss-sync-resume-" + trackKey + "-" + Date.now(), { profileId });
let handedOff = false;
try {
const page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));
await page.goto("https://www.zhipin.com/web/geek/resume", { waitUntil: "domcontentloaded", timeout: 25000 });
await page.waitForLoadState("networkidle", { timeout: 12000 }).catch(() => {});
await page.waitForTimeout(2400 + Math.floor(Math.random() * 1200));
await page.mouse.wheel(0, 260, { label: "scroll resume gently" });
await page.waitForTimeout(900);

const url = await page.url();
const parsed = await page.evaluate(() => {
  const body = (document.body?.innerText || "");
  const needVerify = /verify-slider|security-check|\/security(?:\/|$)|\/web\/user/i.test(location.pathname)
    || /请完成安全验证|拖动滑块|扫码登录|手机号登录|密码登录/.test(body.slice(0, 600));
  if (needVerify) {
    return { needVerify: true, preview: body.slice(0, 250) };
  }
  const getTxt = (sel) => (document.querySelector(sel)?.innerText || "").trim();
  const baseText = getTxt(".resume-baseInfo, .resume-userinfo");
  const summaryText = getTxt(".resume-userDesc, .resume-summary");
  const expectText = getTxt(".resume-expectList, .resume-purpose");
  const workText = getTxt(".resume-workExpList, .resume-history");
  const projectText = getTxt(".resume-projectExpList, .resume-project");
  const eduText = getTxt(".resume-educationExpList, .resume-education");
  const skillText = getTxt(".resume-professionalSkill, .resume-professional-skill");
  const certText = getTxt(".resume-certificationList, .resume-certification");

  const lines = baseText.split(/\n+/).map(s => s.trim()).filter(Boolean)
    .filter(s => !s.includes("邮箱是简历重要的基本信息"));
  const candidateName = lines[0] || "";
  const yearsMatch = baseText.match(/\d+年(?:以上)?经验|应届生|在校生/);
  const yearsLabel = yearsMatch ? yearsMatch[0] : "";

  const workItems = [...document.querySelectorAll(".resume-workExpList .history-item, .resume-history .history-item")].map(el => ({
    raw: (el.innerText || "").trim(),
    company: (el.querySelector(".name, h4, .company-name")?.innerText || "").trim(),
    role: (el.querySelector(".project-name, .position, .title")?.innerText || "").trim(),
    period: (el.querySelector(".period, .time")?.innerText || "").trim(),
    content: (el.querySelector(".item-text, .text-type, .content")?.innerText || "").trim(),
  }));

  const projectItems = [...document.querySelectorAll(".resume-projectExpList .history-item, .resume-project .history-item")].map(el => ({
    raw: (el.innerText || "").trim(),
    name: (el.querySelector(".name, h4")?.innerText || "").trim(),
    role: (el.querySelector(".project-name, .position, .title")?.innerText || "").trim(),
    period: (el.querySelector(".period, .time")?.innerText || "").trim(),
    content: (el.querySelector(".item-text, .text-type, .content")?.innerText || "").trim(),
  }));

  const eduItems = [...document.querySelectorAll(".resume-educationExpList .history-item, .resume-education .history-item")].map(el => ({
    raw: (el.innerText || "").trim(),
  }));

  return {
    needVerify: false,
    candidateName,
    yearsLabel,
    baseText,
    summaryText,
    expectText,
    workText,
    projectText,
    eduText,
    skillText,
    certText,
    workItems,
    projectItems,
    eduItems,
    fullRawText: [baseText, summaryText, expectText, workText, projectText, eduText, skillText, certText].filter(Boolean).join("\n\n"),
  };
});

if (parsed.needVerify) {
  await task.handOff();
  handedOff = true;
  console.log("RESULT_JSON:" + JSON.stringify({
    status: "VERIFICATION_REQUIRED",
    taskSpaceId: task.spaceId,
    profileId,
    url,
    message: "Boss直聘需要登录或安全验证，已把控制权交给你，请在 Ego 浏览器中完成验证后重试",
  }));
} else {
  console.log("RESULT_JSON:" + JSON.stringify({
    status: "OK",
    taskSpaceId: null,
    url,
    parsed,
  }));
}
} finally {
  if (!handedOff) {
    await task.finish({ keep: [] }).catch(() => {});
  }
}
