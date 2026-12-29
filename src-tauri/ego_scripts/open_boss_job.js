const profileId = __ARGS__.profileId || "Profile 1";
const targetUrl = __ARGS__.targetUrl;
const task = await taskSpace("boss-open-" + Date.now(), { profileId });
let handedOff = false;
try {
  const page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));
  await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 25000 });
  await page.waitForTimeout(1600);
  const handoffUrl = await page.url().catch(() => targetUrl);
  await task.handOff();
  handedOff = true;
  console.log("RESULT_JSON:" + JSON.stringify({
    status: "HANDOFF",
    taskSpaceId: task.spaceId,
    url: handoffUrl,
    message: "已在 Ego 浏览器打开岗位页面并交给你操作，你可以直接查看或发起沟通、发送简历",
  }));
} finally {
  if (!handedOff) {
    await task.finish({ keep: [] }).catch(() => {});
  }
}
