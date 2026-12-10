// System UI-locale detection (Node runtime). Mirrors src-tauri/src/locale.rs.
// Env-only here: the OS-level fallback lives in the Rust backend; when the
// environment is undetermined the frontend re-resolves with navigator.language.

export const LOCALE_ZH = "zh-CN";
export const LOCALE_EN = "en";

// Parse a single locale tag ("zh_CN.UTF-8", "zh-Hant-TW", "C", "POSIX", ...).
// Returns "zh-CN" / "en" when determined, null when empty.
export function parseLocaleTag(tag) {
  const t = String(tag || "").trim();
  if (!t) return null;
  const base = t.split(/[.@]/)[0].trim();
  if (!base) return null;
  const lower = base.toLowerCase();
  if (lower.startsWith("zh")) return LOCALE_ZH;
  return LOCALE_EN; // "C" / "POSIX" / "en_*" / any non-Chinese locale
}

// Walk POSIX env vars in standard order; `lookup` is injectable for tests.
export function detectLocaleFromEnv(lookup = (k) => process.env[k]) {
  for (const key of ["LC_ALL", "LC_MESSAGES", "LANG"]) {
    const v = lookup(key);
    if (v != null) {
      const parsed = parseLocaleTag(v);
      if (parsed) return parsed;
    }
  }
  return null;
}

// Only "zh-CN"/"en" are explicit choices; anything else is "auto" (null).
export function normalizeUiLocalePref(raw) {
  const t = String(raw || "").trim();
  if (t === "zh-CN") return LOCALE_ZH;
  if (t === "en") return LOCALE_EN;
  return null;
}

// Final backend resolution; undetermined system locale defaults to zh-CN.
export function resolveUiLocaleBackend(pref, detected) {
  const explicit = normalizeUiLocalePref(pref);
  if (explicit) return explicit;
  return detected || LOCALE_ZH;
}
