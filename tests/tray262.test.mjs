import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const appJs = fs.readFileSync(path.join(ROOT, "public/app.js"), "utf8");

function extractFunction(name) {
  const re = new RegExp(`(?:async\\s+)?function\\s+${name}\\b[\\s\\S]*?\\r?\\n\\}`);
  const m = appJs.match(re);
  assert.ok(m, `missing function ${name}`);
  return m[0];
}

function makeGate(overrides = {}) {
  const ctx = {
    state: {
      activeView: "deliveries",
      data: {
        monitorPaused: false,
        settings: {
          reply_sync_enabled: "true",
          reply_sync_active_hours: "00:00-23:59",
        },
      },
    },
    document: { hidden: false, visibilityState: "visible" },
    crAutoRefreshIsBusy: () => false,
    crAutoWithinActiveHours: () => true,
    crAutoMsUntilActiveStart: () => null,
    ...overrides,
  };
  vm.runInNewContext(`${extractFunction("crAutoRefreshGate")}\nthis.__gate = crAutoRefreshGate;`, ctx);
  return { gate: ctx.__gate, ctx };
}

test("tray262: frontend auto-refresh is gated off while tray monitor is paused", () => {
  const { gate, ctx } = makeGate();
  assert.equal(gate().ok, true);

  ctx.state.data.monitorPaused = true;
  assert.equal(gate().ok, false, "paused monitor must stop automatic reply sync/chat refresh");
  assert.equal(gate().transient, false);

  ctx.state.data.monitorPaused = false;
  ctx.document.hidden = true;
  ctx.document.visibilityState = "hidden";
  assert.equal(gate().ok, false, "hidden window must not schedule frontend auto-refresh");

  ctx.document.hidden = false;
  ctx.document.visibilityState = "visible";
  ctx.state.activeView = "discover";
  assert.equal(gate().ok, false);
});

test("tray262: monitor-state event updates cached pause state and clears/kicks auto-refresh", () => {
  const ctx = {
    state: { data: { monitorPaused: false }, activeView: "deliveries" },
    cleared: 0,
    kicked: 0,
  };
  ctx.crAutoRefreshClearTimer = () => { ctx.cleared += 1; };
  ctx.crAutoRefreshKickoff = () => { ctx.kicked += 1; };
  vm.runInNewContext(
    `${extractFunction("applyMonitorStateEvent")}\nthis.__apply = applyMonitorStateEvent;`,
    ctx,
  );
  ctx.__apply({ paused: true, menuLabel: "恢复监控" });
  assert.equal(ctx.state.data.monitorPaused, true);
  assert.equal(ctx.cleared, 1);
  assert.equal(ctx.kicked, 0);

  ctx.__apply({ paused: false, menuLabel: "暂停监控" });
  assert.equal(ctx.state.data.monitorPaused, false);
  assert.equal(ctx.kicked, 1);

  // Quitting event must not kick off another auto-refresh loop.
  ctx.__apply({ paused: false, quitting: true });
  assert.equal(ctx.kicked, 1);

  assert.match(appJs, /if \(kind === "monitor-state"\) \{\s*applyMonitorStateEvent\(p\);/);
});
