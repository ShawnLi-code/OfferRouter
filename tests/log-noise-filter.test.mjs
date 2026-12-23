import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const appJs = fs.readFileSync(path.join(ROOT, "public/app.js"), "utf8");

function loadRealHandleServerEvent() {
  const match = appJs.match(/(?:async\s+)?function\s+handleServerEvent\b[\s\S]*?\r?\n\}/);
  assert.ok(match, "missing handleServerEvent in public/app.js");
  const calls = { refreshState: 0, setWorkerBusy: 0, showVerifyBanner: [] };
  const els = {
    liveLogLatest: { textContent: "" },
    updateProgress: { value: 0 },
    updateProgressLabel: { textContent: "" },
  };
  const context = {
    els,
    t: (_key, fallback) => fallback,
    refreshState: () => { calls.refreshState += 1; },
    setWorkerBusy: () => { calls.setWorkerBusy += 1; },
    showVerifyBanner: (p) => { calls.showVerifyBanner.push(p); },
  };
  const handleServerEvent = vm.runInNewContext(`(${match[0]})`, context);
  return { handleServerEvent, els, calls };
}

test("ignores strict whole-line normal cleanup logs", () => {
  const { handleServerEvent, els } = loadRealHandleServerEvent();
  els.liveLogLatest.textContent = "previous";
  for (const line of [
    '[211 "official-contact-1798014954193" closed]',
    '[1 "official-contact-1" closed]',
    '[99999 "task-space_abc" closed]',
  ]) {
    handleServerEvent("log", { message: line });
    assert.equal(els.liveLogLatest.textContent, "previous", `cleanup log should be ignored: ${line}`);
  }
});

test("retains RESULT_JSON filtering alongside cleanup filtering", () => {
  const { handleServerEvent, els } = loadRealHandleServerEvent();
  handleServerEvent("log", { message: '  result_json: {"ok":true}' });
  assert.equal(els.liveLogLatest.textContent, "");
  handleServerEvent("log", { message: '[211 "official-contact-1" closed] RESULT_JSON:{"ok":true}' });
  assert.equal(els.liveLogLatest.textContent, '[211 "official-contact-1" closed] RESULT_JSON:{"ok":true}');
});

test("retains failure and near-match abnormal cleanup logs", () => {
  const { handleServerEvent, els } = loadRealHandleServerEvent();
  for (const line of [
    '[211 "official-contact-1798014954193" closed] failed',
    '[500 "official-contact-1798014954193" failed]',
    '[211 "official-contact-1798014954193" timeout]',
    '[211 "official-contact-1798014954193" closed',
    '211 "official-contact-1798014954193" closed]',
    ' [211 "official-contact-1798014954193" closed]',
    '[211 "official-contact-1798014954193" closed] ',
    '[211 "official-contact-1798014954193" closed]\n',
    '[x "official-contact-1798014954193" closed]',
    '[211 "" closed]',
    '[211 "official-contact-1798014954193" CLOSED]',
    '[211 "official-contact-1798014954193" closed] [212 "other" closed]',
    'prefix [211 "official-contact-1798014954193" closed]',
  ]) {
    els.liveLogLatest.textContent = "";
    handleServerEvent("log", { message: line });
    const expected = line.replace(/^[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\uFE0F\s]+/u, "");
    assert.equal(els.liveLogLatest.textContent, expected, `abnormal log must be retained: ${JSON.stringify(line)}`);
  }
});

test("retains verification and other normal logs", () => {
  const { handleServerEvent, els } = loadRealHandleServerEvent();
  for (const line of [
    "verification required: captcha",
    "verification failed: timeout",
    "[error] official contact request failed",
    "patrol progress 3/10",
    "普通日志",
  ]) {
    els.liveLogLatest.textContent = "";
    handleServerEvent("log", { message: line });
    assert.equal(els.liveLogLatest.textContent, line, `other log must be retained: ${line}`);
  }
});

test("non-log events remain unchanged", () => {
  const { handleServerEvent, els, calls } = loadRealHandleServerEvent();
  const payload = { spaceId: "s1" };
  handleServerEvent("verification", payload);
  assert.deepEqual(calls.showVerifyBanner, [payload]);
  handleServerEvent("update-progress", { percent: 42, downloaded: 1048576, total: 2097152 });
  assert.equal(els.updateProgress.value, 42);
  assert.match(els.updateProgressLabel.textContent, /42%/);
  handleServerEvent("patrol-progress", { done: true });
  assert.equal(calls.refreshState, 1);
});
