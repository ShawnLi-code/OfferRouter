// Only the strict batch path uses this routine. Never confirm a second dialog.
async function nativeBatch(page, targetUrl, guard) {
  const inspect = ({ targetUrl, guard, submit }) => {
    const target = new URL(targetUrl);
    const visible = e => e.offsetHeight > 0 && getComputedStyle(e).visibility !== "hidden";
    const all = selector => [...document.querySelectorAll(selector)].filter(visible);
    const body = document.body.innerText;
    if (location.origin !== target.origin || location.pathname !== target.pathname) return "CHECK_TARGET";
    if (/安全验证|验证码|扫码登录|拖动滑块|人机验证|操作频繁|账号异常/.test(body)) return "VERIFICATION_REQUIRED";
    if (/限额|次数不足|达到上限|今日已达|开通会员后|支付后/.test(body)) return "LIMIT";
    if (all("[role=dialog],dialog,.el-dialog,.ant-modal,.dialog-wrap,.apply-component-resume-dialog").length) return "CHECK_DIALOG";
    if (guard) {
      if (!(Date.now() < guard.until * 1000)) return "EXPIRED";
      const users = all("header [data-user-id],.user-info[data-user-id],.user-avatar[data-user-id]");
      const resumes = all("[data-resume-id].selected,[data-resume-id][aria-selected=true],[data-resume-id][data-default=true]");
      if (users.length !== 1 || users[0].dataset.userId !== guard.accountId) return "CHECK_ACCOUNT";
      if (resumes.length !== 1 || resumes[0].dataset.resumeId !== guard.resumeId) return "CHECK_RESUME";
    }
    const buttons = all("button,a,[role=button],.apply-btn-new");
    const sent = buttons.some(b => /^(已投递|已申请)$/.test(b.innerText.trim()));
    if (!submit) return sent ? "SENT" : "UNKNOWN";
    if (sent) return "ALREADY_CONTACTED";
    const apply = buttons.filter(b => /^(立即投递|立即申请|申请职位|投递简历|一键投递|投简历)$/.test(b.innerText.trim()));
    if (apply.length !== 1 || apply[0].disabled) return "CHECK_ACTION";
    apply[0].click();
    return "SUBMITTED";
  };
  const first = await page.evaluate(inspect, {targetUrl,guard,submit:true});
  if (first !== "SUBMITTED") return first;
  await page.waitForTimeout(2500);
  return page.evaluate(inspect, {targetUrl,guard,submit:false});
}
