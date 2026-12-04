#!/usr/bin/env node
/**
 * Orca 持久化定时任务轻量预检脚本：
 * - --mode=precheck（默认）：
 *     * 服务不可达 (SERVER_DOWN) 或检测到新动态/回复/异常熔断 (changed=true) -> exit 0（放行唤醒小章鱼）
 *     * 服务健康且全平台零新变化 (changed=false) -> exit 10（静默跳过本轮 skipped_precheck，0 打扰）
 * - --json：输出结构化 JSON 供小章鱼直接汇报
 */

const DEFAULT_PLATFORMS = ["boss", "zhaopin", "job51", "nowcoder", "email163"];

function parseArgs(argv = []) {
  const opts = {
    baseUrl: process.env.BOSS_ROUTER_URL || "http://127.0.0.1:3789",
    platforms: [...DEFAULT_PLATFORMS],
    mode: "precheck",
    json: false,
    skipBroken: true,
    timeoutMs: 180_000,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") opts.json = true;
    else if (a === "--mode" && argv[i + 1]) opts.mode = argv[++i];
    else if (a.startsWith("--mode=")) opts.mode = a.slice("--mode=".length);
    else if (a === "--base-url" && argv[i + 1]) opts.baseUrl = argv[++i];
    else if (a.startsWith("--base-url=")) opts.baseUrl = a.slice("--base-url=".length);
    else if (a === "--platforms" && argv[i + 1]) opts.platforms = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (a.startsWith("--platforms=")) opts.platforms = a.slice("--platforms=".length).split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--no-skip-broken") opts.skipBroken = false;
    else if (a.startsWith("--timeout-ms=")) opts.timeoutMs = Number(a.slice("--timeout-ms=".length)) || opts.timeoutMs;
  }
  opts.baseUrl = opts.baseUrl.replace(/\/+$/, "");
  return opts;
}

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 5000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      ...options,
      headers: { Connection: "close", ...(options.headers || {}) },
      signal: ctrl.signal,
    });
    const text = await resp.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
    return { ok: resp.ok, status: resp.status, data };
  } finally {
    clearTimeout(timer);
  }
}

function outputAndExit(payload, exitCode, asJson) {
  if (asJson) {
    console.log(JSON.stringify(payload));
  } else {
    console.log(JSON.stringify(payload, null, 2));
  }
  process.exitCode = exitCode;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  // 1) 健康探测：服务未启动 -> SERVER_DOWN -> exit 0 唤醒小章鱼拉起服务
  try {
    const health = await fetchJsonWithTimeout(`${opts.baseUrl}/api/health`, { method: "GET" }, 3500);
    if (!health.ok || !health.data?.ok) {
      return outputAndExit(
        {
          ok: false,
          changed: true,
          reason: "SERVER_DOWN",
          base_url: opts.baseUrl,
          http_status: health.status,
          message: `Boss AI Router (${opts.baseUrl}) 健康检查异常（HTTP ${health.status}）`,
        },
        0,
        opts.json
      );
    }
  } catch (err) {
    return outputAndExit(
      {
        ok: false,
        changed: true,
        reason: "SERVER_DOWN",
        base_url: opts.baseUrl,
        error: err.message || String(err),
        message: `Boss AI Router (${opts.baseUrl}) 未运行或无响应，需唤醒拉起服务`,
      },
      0,
      opts.json
    );
  }

  // 2) 调用多平台只读同步（lightweight 模式，减少载荷）
  try {
    const syncRes = await fetchJsonWithTimeout(
      `${opts.baseUrl}/api/deliveries/sync-platforms`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          platforms: opts.platforms,
          mode: "scheduled",
          skipBroken: opts.skipBroken,
          lightweight: true,
        }),
      },
      opts.timeoutMs
    );

    if (!syncRes.ok) {
      return outputAndExit(
        {
          ok: false,
          changed: true,
          reason: "SYNC_HTTP_ERROR",
          http_status: syncRes.status,
          error: syncRes.data?.error || `HTTP ${syncRes.status}`,
        },
        0,
        opts.json
      );
    }

    const body = syncRes.data || {};
    const newEvents = Array.isArray(body.new_events) ? body.new_events : [];
    let changed = Boolean(body.changed) || newEvents.length > 0;

    // 本轮无新变化但历史仍有未通知事件 -> 同样需要唤醒（避免上次未汇报的事件被静默吞掉）
    let pendingUnnotified = [];
    if (!changed) {
      try {
        const ev = await fetchJsonWithTimeout(`${opts.baseUrl}/api/sync-events?unnotified=1&limit=50`, { method: "GET" }, 5000);
        if (ev.ok && Array.isArray(ev.data?.events)) pendingUnnotified = ev.data.events;
      } catch {}
    }
    const mergedEvents = [...newEvents, ...pendingUnnotified.filter((p) => !newEvents.some((e) => e.id === p.id))];
    changed = changed || pendingUnnotified.length > 0;

    const payload = {
      ok: true,
      changed,
      reason: changed ? (newEvents.length > 0 ? "NEW_EVENTS" : "UNNOTIFIED_EVENTS") : "NO_CHANGE",
      checked_platforms: opts.platforms,
      skipped_broken: body.skipped_broken || [],
      new_events_count: mergedEvents.length,
      new_events: mergedEvents.map((e) => ({
        id: e.id,
        platform: e.platform,
        event_type: e.event_type,
        company_name: e.company_name,
        job_title: e.job_title,
        summary: e.summary,
        created_at: e.created_at,
      })),
      platform_results: body.platform_results || {},
    };

    if (opts.mode === "precheck") {
      // 有变化 -> exit 0 放行唤醒；无变化 -> exit 10 静默跳过
      return outputAndExit(payload, changed ? 0 : 10, opts.json);
    }
    return outputAndExit(payload, 0, opts.json);
  } catch (err) {
    return outputAndExit(
      {
        ok: false,
        changed: true,
        reason: "SYNC_EXCEPTION",
        error: err.message || String(err),
      },
      0,
      opts.json
    );
  }
}

main();
