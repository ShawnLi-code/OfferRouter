const __OR_RECRUIT_HOST_RE = /(?:^|\.)(?:zhipin\.com|zhaopin\.com|51job\.com|nowcoder\.com|liepin\.com|163\.com|baidu\.com|map\.baidu\.com|qcc\.com|tianyancha\.com|aiqicha\.baidu\.com)$/i;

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

const sid = Number(__ARGS__.taskSpaceId || 0);
const sname = String(__ARGS__.taskSpaceName || "").trim();
const allowUserSpace = Boolean(__ARGS__.allowUserSpace);
const requireSafeTabs = __ARGS__.requireSafeTabs !== false;
let closed = false;
let skipped = false;
let skippedReason = "";
let resolvedId = sid;

if (sid || sname) {
  try {
    const all = typeof listTaskSpaces === "function" ? await listTaskSpaces().catch(() => []) : [];
    const meta = (Array.isArray(all) ? all : []).find((s) =>
      (sid > 0 && Number(s.id) === sid) || (sname && String(s.name || "") === sname)
    );
    if (!meta) {
      closed = true;
      skippedReason = "ALREADY_ABSENT";
    } else if (meta.createdBy === "user" && !allowUserSpace) {
      skipped = true;
      skippedReason = "USER_CREATED_PROTECTED";
      resolvedId = Number(meta.id) || sid;
    } else if (meta.ownership === "user" && !allowUserSpace) {
      skipped = true;
      skippedReason = "USER_OWNED_PROTECTED";
      resolvedId = Number(meta.id) || sid;
    } else {
      resolvedId = Number(meta.id) || sid;
      const wasDelegated = meta.ownership === "agentDelegatedToUser";
      const t = meta.ownership === "user"
        ? await claimTaskSpace(resolvedId)
        : wasDelegated
          ? await takeOverTaskSpace(resolvedId)
          : await useTaskSpace(resolvedId).catch(() => takeOverTaskSpace(resolvedId));
      const tabs = requireSafeTabs && typeof t.tabs === "function" ? await t.tabs().catch(() => []) : [];
      if (requireSafeTabs && Array.isArray(tabs) && tabs.some(__orIsProtectedTab)) {
        if (wasDelegated && typeof t.handOff === "function") await t.handOff().catch(() => {});
        skipped = true;
        skippedReason = "PROTECTED_TAB_PRESENT";
      } else {
        await t.finish({ keep: [] });
        closed = true;
      }
    }
  } catch (e) {
    skippedReason = String((e && e.message) || e || "CLOSE_FAILED").slice(0, 160);
  }
} else {
  skippedReason = "MISSING_TARGET";
}

console.log("RESULT_JSON:" + JSON.stringify({
  ok: closed,
  closed,
  skipped,
  taskSpaceId: resolvedId,
  reason: skippedReason || undefined,
}));
process.exit(0);
