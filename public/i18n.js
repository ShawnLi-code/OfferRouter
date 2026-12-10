// OfferRouter i18n DOM layer: locale state, static-node application and the
// module-level t() used across app.js. zh text lives inline at call sites and
// in index.html; this file only swaps in the English renderings.
import {
  I18N_EN,
  LOCALE_ZH,
  LOCALE_EN,
  SUPPORTED_LOCALES,
  resolveUiLocale,
  makeTranslator,
} from "./i18n-core.js";

export { LOCALE_ZH, LOCALE_EN, SUPPORTED_LOCALES, resolveUiLocale, I18N_EN };

const LOCALE_CACHE_KEY = "offerrouter:locale";

let currentLocale = LOCALE_ZH;
let translator = makeTranslator(currentLocale);

// zh source snapshots for static index.html nodes (taken on first apply,
// before any overwrite, so switching back to zh is always lossless).
const staticZh = new WeakMap();

export function getUiLocale() {
  return currentLocale;
}

export function t(key, zhText, vars) {
  return translator(key, zhText, vars);
}

function readCachedLocale() {
  try {
    const v = localStorage.getItem(LOCALE_CACHE_KEY);
    return v === LOCALE_ZH || v === LOCALE_EN ? v : null;
  } catch {
    return null;
  }
}

function cacheLocale(locale) {
  try {
    localStorage.setItem(LOCALE_CACHE_KEY, locale);
  } catch {}
}

function snapshotZh(el, attr) {
  if (staticZh.has(el)) return staticZh.get(el);
  const zh = attr ? el.getAttribute(attr) : el.textContent;
  staticZh.set(el, zh == null ? "" : zh);
  return zh;
}

function applyStaticNodes(root = document) {
  const attrs = [
    ["data-i18n-title", "title"],
    ["data-i18n-aria", "aria-label"],
    ["data-i18n-placeholder", "placeholder"],
  ];
  for (const el of root.querySelectorAll("[data-i18n]")) {
    const key = el.getAttribute("data-i18n");
    const zh = snapshotZh(el, null);
    el.textContent = t(key, zh);
  }
  // Rich-text nodes (trusted static HTML only, e.g. the onboarding intro).
  for (const el of root.querySelectorAll("[data-i18n-html]")) {
    const key = el.getAttribute("data-i18n-html");
    const zh = snapshotZh(el, null);
    el.innerHTML = t(key, zh);
  }
  for (const [sel, attr] of attrs) {
    for (const el of root.querySelectorAll(`[${sel}]`)) {
      const key = el.getAttribute(sel);
      el.setAttribute(attr, t(key, snapshotZh(el, attr)));
    }
  }
}

let zhTitleSnapshot = null;

// Apply a locale to the whole shell (static nodes, <html lang>, title) and
// notify dynamic renderers via the "offerrouter:locale" window event.
export function applyUiLocale(locale, { persist = false } = {}) {
  currentLocale = locale === LOCALE_EN ? LOCALE_EN : LOCALE_ZH;
  translator = makeTranslator(currentLocale);
  if (persist) cacheLocale(currentLocale);
  try {
    document.documentElement.lang = currentLocale;
  } catch {}
  if (zhTitleSnapshot == null) zhTitleSnapshot = document.title || "";
  document.title = t("app.title", zhTitleSnapshot);
  applyStaticNodes();
  try {
    window.dispatchEvent(new CustomEvent("offerrouter:locale", { detail: currentLocale }));
  } catch {}
  return currentLocale;
}

export function initI18n() {
  const cached = readCachedLocale();
  if (cached) applyUiLocale(cached);
  return currentLocale;
}

// Resolve the effective locale from backend state (+ navigator tie-break)
// and apply it. Returns the locale actually applied.
export function applyLocaleFromState(stateData) {
  const pref = String(stateData?.ui_locale || "auto");
  const systemLocale = stateData?.system_locale || null;
  let nav = null;
  try {
    nav = navigator.language || (navigator.languages && navigator.languages[0]) || null;
  } catch {}
  const resolved = resolveUiLocale(pref, systemLocale, nav);
  if (resolved !== currentLocale) applyUiLocale(resolved, { persist: true });
  else cacheLocale(resolved);
  return resolved;
}

export { makeTranslator };

// Early paint from the cached locale (zh-CN stays the default — zero
// regression for Chinese users; en users get the static shell swapped
// before app.js renders dynamic content).
initI18n();
