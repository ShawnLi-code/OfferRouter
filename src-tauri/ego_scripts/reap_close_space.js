// Safe best-effort close of one OfferRouter temporary task space in an isolated nodejs process.
// Enforces ownership & tab-level protection: never closes user spaces, user-opened tabs,
// non-OfferRouter/local-dev tabs (e.g. ZenithQA/localhost/file:/Notion/学信网), or active verification pages.
const __OR_RECRUIT_HOST_RE = /(?:^|\.)(?:zhipin\.com|zhaopin\.com|51job\.com|nowcoder\.com|liepin\.com|163\.com|baidu\.com|map\.baidu\.com|qcc\.com|tianyancha\.com|aiqicha\.baidu\.com)$/i;
const __OR_VERIFY_URL_RE = /(?:verify-slider|security-check|\/security\/certification|\/security(?:\/|$)|passport\.(?:zhaopin|liepin|51job)\.com|\/web\/user)/i;
const __OR_VERIFY_TITLE_RE = /(?:安全认证|安全验证|登录|扫码|人机验证)/;

function __orIsProtectedTab(tab) {
  if (!tab || typeof tab !== "object") return false;
  if (tab.openedBy && tab.openedBy !== "agent") return true;
  const url = String(tab.url || "").trim();
  const title = String(tab.title || "");
  if (/zenithqa|testflow|学信|chsi|notion/i.test(title)) return true;
  if (!url || /^about:blank/i.test(url) || /^chrome:\/\/new-?tab/i.test(url) || /^data:/i.test(url)) {
    return false;
  }
  try {
    const u = new URL(url);
    if (u.protocol === "file:") return true;
    const host = (u.hostname || "").toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host === "::1") return true;
    if (__OR_RECRUIT_HOST_RE.test(host)) return false;
    return true;
  } catch (_) {
    return true;
  }
}

function __orIsVerificationTab(tab) {
  const url = String((tab && tab.url) || "");
  const title = String((tab && tab.title) || "");
  return __OR_VERIFY_URL_RE.test(url) || __OR_VERIFY_TITLE_RE.test(title);
}

const sid = Number(__ARGS__.taskSpaceId || 0);
const sname = String(__ARGS__.taskSpaceName || "").trim();
const explicitTarget = Boolean(__ARGS__.explicitTarget);
const expectedOwnership = String(__ARGS__.ownership || "").trim();
let closed = false;
let skipped = false;
let reason = "";
let resolvedId = sid;

if (sid || sname) {
  try {
    const all = typeof listTaskSpaces === "function" ? await listTaskSpaces().catch(() => []) : [];
    const meta = (Array.isArray(all) ? all : []).find((s) =>
      (sid > 0 && Number(s.id) === sid) || (sname && String(s.name || "") === sname)
    );
    if (Array.isArray(all) && all.length > 0 && !meta) {
      closed = true;
      reason = "ALREADY_ABSENT";
    } else if (meta && meta.createdBy && meta.createdBy !== "agent") {
      skipped = true;
      reason = "USER_CREATED";
      resolvedId = Number(meta.id) || sid;
    } else if (meta && meta.ownership === "user") {
      skipped = true;
      reason = "USER_OWNED";
      resolvedId = Number(meta.id) || sid;
    } else {
      resolvedId = Number((meta && meta.id) || sid);
      const own = String((meta && meta.ownership) || expectedOwnership || "agent");
      const wasDelegated = own === "agentDelegatedToUser";
      const t = wasDelegated
        ? await takeOverTaskSpace(resolvedId)
        : await useTaskSpace(resolvedId).catch(() => takeOverTaskSpace(resolvedId));
      const tabs = typeof t.tabs === "function" ? await t.tabs().catch(() => []) : [];
      const tabArr = Array.isArray(tabs) ? tabs : [];
      if (tabArr.some(__orIsProtectedTab)) {
        if (wasDelegated && typeof t.handOff === "function") await t.handOff().catch(() => {});
        skipped = true;
        reason = "PROTECTED_TAB_PRESENT";
      } else if (wasDelegated && !explicitTarget && tabArr.some(__orIsVerificationTab)) {
        if (typeof t.handOff === "function") await t.handOff().catch(() => {});
        skipped = true;
        reason = "ACTIVE_VERIFICATION_PAGE";
      } else {
        await t.finish({ keep: [] });
        closed = true;
      }
    }
  } catch (e) {
    reason = String((e && e.message) || e || "CLOSE_FAILED").slice(0, 160);
  }
}

console.log("RESULT_JSON:" + JSON.stringify({
  closed,
  skipped,
  taskSpaceId: resolvedId,
  reason: reason || undefined,
}));
process.exit(0);
