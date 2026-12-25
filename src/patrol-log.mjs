// Normalize patrol log lines before they enter logs / SSE.
// Early-stop is an ordinary info event, never an error.

export function normalizePatrolLogLine(message, level = "info") {
  const raw = String(message ?? "");
  const trimmed = raw.trimStart();
  if (trimmed.startsWith("PATROL_INFO:")) {
    try {
      const info = JSON.parse(trimmed.slice("PATROL_INFO:".length).trim());
      if (info && typeof info === "object" && info.message) {
        const nextLevel = info.level === "warn" || info.level === "error" ? info.level : "info";
        return {
          message: String(info.message),
          level: nextLevel,
          meta: {
            code: info.code || "",
            keyword: info.keyword || "",
            knownStreak: info.knownStreak ?? null,
            threshold: info.threshold ?? null,
          },
        };
      }
    } catch {
      // Fall through to the raw line if the marker payload is malformed.
    }
  }
  // Older ego scripts/wrappers emitted stderr as "[error] [EARLY_STOP] ...".
  if (/\[EARLY_STOP\]/.test(raw)) {
    const cleaned = raw
      .replace(/^\s*\[error\]\s*/i, "")
      .replace(/^\s*\[EARLY_STOP\]\s*/, "")
      .trim();
    return {
      message: cleaned || raw.trim(),
      level: "info",
      meta: { code: "EARLY_STOP" },
    };
  }
  return { message: raw, level: level || "info", meta: {} };
}
