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

test("RESULT_JSON and cleanup filtering still never surface raw lines", () => {
  const { handleServerEvent, els } = loadRealHandleServerEvent();
  els.liveLogLatest.textContent = "操作提示";
  for (const line of [
    '  result_json: {"ok":true}',
    '[211 "official-contact-1" closed] RESULT_JSON:{"ok":true}',
  ]) {
    handleServerEvent("log", { message: line });
    assert.equal(els.liveLogLatest.textContent, "操作提示", `raw line must be hidden: ${line}`);
  }
});

test("cleanup near-matches hide raw text; real failed/timeout lines show a friendly hint", () => {
  const { handleServerEvent, els } = loadRealHandleServerEvent();
  for (const line of [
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
    els.liveLogLatest.textContent = "操作提示";
    handleServerEvent("log", { message: line });
    assert.equal(els.liveLogLatest.textContent, "操作提示", `raw abnormal cleanup line must be hidden: ${JSON.stringify(line)}`);
  }
  for (const line of [
    '[211 "official-contact-1798014954193" closed] failed',
    '[500 "official-contact-1798014954193" failed]',
    '[211 "official-contact-1798014954193" timeout]',
  ]) {
    els.liveLogLatest.textContent = "";
    handleServerEvent("log", { message: line });
    assert.match(els.liveLogLatest.textContent, /(?:后台任务异常|巡检达到时间上限).*巡检记录/, `failure must be understandable: ${line}`);
    assert.doesNotMatch(els.liveLogLatest.textContent, /\[211|official-contact/);
  }
});

test("verification and failures show understandable hints; ordinary raw logs stay hidden", () => {
  const { handleServerEvent, els } = loadRealHandleServerEvent();
  const expectations = [
    ["verification required: captcha", /安全验证/],
    ["verification failed: timeout", /安全验证/],
    ["[error] verification required: captcha", /安全验证/],
    ["[error] official contact request failed", /后台任务异常.*巡检记录/],
    ["[error] 巡检采集失败: ego-browser exited with code 1", /巡检未正常完成.*巡检记录/],
    ["[error] 错误：连接超时", /后台任务异常.*巡检记录/],
  ];
  for (const [line, pattern] of expectations) {
    els.liveLogLatest.textContent = "";
    handleServerEvent("log", { message: line });
    assert.match(els.liveLogLatest.textContent, pattern, `failure must be understandable: ${line}`);
    assert.doesNotMatch(els.liveLogLatest.textContent, /\[error\]|captcha/);
  }
  for (const [line, level] of [["patrol progress 3/10", "info"], ["普通日志", "error"], ["[error] [PATROL 1/1] 切换关键词「测试」...", "error"]]) {
    els.liveLogLatest.textContent = "操作提示";
    handleServerEvent("log", { message: line, level });
    assert.equal(els.liveLogLatest.textContent, "操作提示", `ordinary raw log must stay hidden: ${line} (${level})`);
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
