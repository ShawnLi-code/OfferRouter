import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "offer-zp-"));
process.env.OFFERROUTER_DATA_DIR = dir;
process.env.ROUTER_DB_PATH = path.join(dir, "router.db");
const { db } = await import("../src/db.mjs");
const { reconcilePlatformItems } = await import("../src/platform-sync.mjs");
const { buildZhaopinSyncScript, classifyZhaopinStage } = await import("../src/adapters/zhaopin-adapter.mjs");
test.after(() => {
  db.close();
  fs.rmSync(dir, { recursive: true });
});

for (const [name, script] of [
  ["desktop", fs.readFileSync(new URL("../src-tauri/ego_scripts/sync_zhaopin.js", import.meta.url), "utf8")],
  ["node", buildZhaopinSyncScript()],
]) {
  test(name + " 智联未读角标不能证明预览发送方向", async () => {
    const source = script.slice(script.indexOf("const imItems ="), script.indexOf("console.log(\"RESULT_JSON:", script.indexOf("const imItems =")));
    const collect = new Function("page", "document", "location", "task", "randDelay", "return (async()=>{" + source + "; return imItems})()");
    const rows = ["已发送附件简历", "可以安排面试吗", "已发送附件简历，请查收"].map((msg, i) => ({
      querySelector(sel) {
        return { innerText: sel.endsWith("__badge") ? "1" : sel.endsWith("__preview-text") ? msg : "虚构公司" + i };
      },
    }));
    const items = await collect({ evaluate: fn => fn() }, { querySelectorAll: () => rows }, {}, { finish: async () => {} });
    assert.deepEqual(items.map(i => i.last_sender), ["SYSTEM", "UNKNOWN", "UNKNOWN"]);
    for (const i of items) {
      assert.equal(i.hr_replied, false);
      assert.equal(classifyZhaopinStage("", i.last_msg, i.unread_count, false).mapped_status, "DELIVERED");
    }

    const row = {
      click() {},
      querySelector: sel => ({ innerText: sel.endsWith("__badge") ? "" :
        sel.endsWith("__preview-text") ? "方便联系吗" : "虚构联系人" }),
    };
    for (const sender of ["ME", "HR", "UNKNOWN"]) {
      const bubble = sender === "UNKNOWN" ? null : { classList: { contains: () => sender === "ME" } };
      const last = { querySelector: sel => sel.endsWith("-inner") ? { innerText: "方便联系吗" } : bubble };
      const document = {
        querySelectorAll: () => [row],
        querySelector: sel => sel.endsWith("__name") ? { innerText: "虚构联系人" } : { querySelectorAll: () => [last] },
      };
      const page = { evaluate: (fn, arg) => fn(arg), waitForTimeout: async () => {} };
      const [result] = await collect(page, document, {}, { finish: async () => {} }, () => 0);
      assert.equal(result.last_sender, sender);
      assert.equal(result.hr_replied, sender === "HR");
    }
  });
}

test("智联首次未读仅提示未读，同文核实后才报 HR", () => {
  for (const sender of ["ME", "SYSTEM", "UNKNOWN"]) {
    const item = { company_name: "虚构" + sender, job_title: "测试", last_sender: sender,
      last_msg: sender === "SYSTEM" ? "已发送附件简历" : "方便联系吗", unread_count: 1 };
    const sync = () => reconcilePlatformItems("zhaopin", [item]).newEvents.map(e => e.event_type);
    assert.deepEqual(sync(), ["UNREAD_INCREASED"]);
    assert.deepEqual(sync(), []);
    item.last_sender = "HR";
    item.unread_count = 0;
    item.last_msg = "方便联系吗";
    assert.deepEqual(sync(), ["NEW_REPLY"]);
    assert.deepEqual(sync(), []);
  }
});
