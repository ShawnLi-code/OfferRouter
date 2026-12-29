import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

async function runSpaceScript(relPath, args, spacesInit) {
  const src = read(relPath);
  const spaces = spacesInit.map((s) => ({ ...s, tabs: (s.tabs || []).map((t) => ({ ...t })) }));
  const calls = [];
  const logs = [];
  const makeTask = (entry) => ({
    spaceId: entry.id,
    async tabs() { return entry.tabs; },
    async handOff() { calls.push(["handOff", entry.id]); entry.ownership = "agentDelegatedToUser"; },
    async finish(opts) {
      calls.push(["finish", entry.id, opts]);
      const idx = spaces.findIndex((s) => s.id === entry.id);
      if (idx >= 0) spaces.splice(idx, 1);
    },
  });
  const listTaskSpaces = async () => spaces.map(({ tabs, ...rest }) => ({ ...rest }));
  const useTaskSpace = async (id) => {
    calls.push(["useTaskSpace", id]);
    const e = spaces.find((s) => s.id === id);
    if (!e) throw new Error("missing " + id);
    return makeTask(e);
  };
  const takeOverTaskSpace = async (id) => {
    calls.push(["takeOverTaskSpace", id]);
    const e = spaces.find((s) => s.id === id);
    if (!e) throw new Error("missing " + id);
    return makeTask(e);
  };
  const claimTaskSpace = async (id) => {
    calls.push(["claimTaskSpace", id]);
    const e = spaces.find((s) => s.id === id);
    if (!e) throw new Error("missing " + id);
    return makeTask(e);
  };
  const EXIT = Symbol("exit");
  const fn = new AsyncFunction(
    "__ARGS__", "listTaskSpaces", "useTaskSpace", "takeOverTaskSpace", "claimTaskSpace", "console", "process",
    src
  );
  try {
    await fn(
      args, listTaskSpaces, useTaskSpace, takeOverTaskSpace, claimTaskSpace,
      { log: (s) => logs.push(String(s)), error: () => {} },
      { exit: () => { throw EXIT; } }
    );
  } catch (e) {
    if (e !== EXIT) throw e;
  }
  const line = logs.findLast((l) => l.startsWith("RESULT_JSON:"));
  assert.ok(line, `missing RESULT_JSON from ${relPath}`);
  return { result: JSON.parse(line.slice("RESULT_JSON:".length)), calls, remaining: spaces };
}

test("finish_space.js handles agent/delegated ownership and protects user & non-OfferRouter tabs", async () => {
  const fixture = [
    { id: 10, name: "zhaopin-deliver-1700000000000", createdBy: "agent", ownership: "agent", tabs: [{ openedBy: "agent", url: "https://www.zhaopin.com/jobdetail/1.htm", title: "智联" }] },
    { id: 11, name: "zhaopin-deliver-1700000000001", createdBy: "agent", ownership: "agentDelegatedToUser", tabs: [{ openedBy: "agent", url: "https://www.zhaopin.com/jobdetail/2.htm", title: "智联" }] },
    { id: 12, name: "zhaopin-deliver-1700000000002", createdBy: "agent", ownership: "agentDelegatedToUser", tabs: [{ openedBy: "agent", url: "http://127.0.0.1:19132/", title: "ZenithQA" }] },
    { id: 13, name: "zhaopin-deliver-1700000000003", createdBy: "agent", ownership: "agent", tabs: [{ openedBy: "unknown", url: "https://www.zhaopin.com/jobdetail/3.htm", title: "用户打开" }] },
    { id: 14, name: "user-space", createdBy: "user", ownership: "user", tabs: [] },
    { id: 15, name: "zhaopin-deliver-1700000000004", createdBy: "agent", ownership: "user", tabs: [] },
  ];

  const r1 = await runSpaceScript("src-tauri/ego_scripts/finish_space.js", { taskSpaceId: 10 }, fixture);
  assert.equal(r1.result.closed, true);
  assert.deepEqual(r1.calls[0], ["useTaskSpace", 10]);

  const r2 = await runSpaceScript("src-tauri/ego_scripts/finish_space.js", { taskSpaceId: 11 }, fixture);
  assert.equal(r2.result.closed, true);
  assert.deepEqual(r2.calls[0], ["takeOverTaskSpace", 11]);

  const r3 = await runSpaceScript("src-tauri/ego_scripts/finish_space.js", { taskSpaceId: 12 }, fixture);
  assert.equal(r3.result.closed, false);
  assert.equal(r3.result.reason, "PROTECTED_TAB_PRESENT");
  assert.ok(r3.calls.some((c) => c[0] === "handOff" && c[1] === 12));

  const r4 = await runSpaceScript("src-tauri/ego_scripts/finish_space.js", { taskSpaceId: 13 }, fixture);
  assert.equal(r4.result.closed, false);
  assert.equal(r4.result.reason, "PROTECTED_TAB_PRESENT");

  const r5 = await runSpaceScript("src-tauri/ego_scripts/finish_space.js", { taskSpaceId: 14 }, fixture);
  assert.equal(r5.result.closed, false);
  assert.equal(r5.result.reason, "USER_CREATED_PROTECTED");

  const r6 = await runSpaceScript("src-tauri/ego_scripts/finish_space.js", { taskSpaceId: 15 }, fixture);
  assert.equal(r6.result.closed, false);
  assert.equal(r6.result.reason, "USER_OWNED_PROTECTED");
});

test("reap_close_space.js protects verification pages, ZenithQA tabs, and user spaces while closing idle zhaopin-deliver", async () => {
  const fixture = [
    { id: 20, name: "zhaopin-deliver-1700000000000", createdBy: "agent", ownership: "agent", tabs: [{ openedBy: "agent", url: "about:blank", title: "新标签页" }] },
    { id: 21, name: "zhaopin-deliver-1700000000001", createdBy: "agent", ownership: "agentDelegatedToUser", tabs: [{ openedBy: "agent", url: "https://i.zhaopin.com/security/certification", title: "安全认证" }] },
    { id: 22, name: "zhaopin-deliver-1700000000002", createdBy: "agent", ownership: "agentDelegatedToUser", tabs: [{ openedBy: "agent", url: "http://127.0.0.1:19132/dashboard", title: "ZenithQA" }] },
    { id: 23, name: "zhaopin-deliver-1700000000003", createdBy: "agent", ownership: "user", tabs: [{ openedBy: "unknown", url: "file:///resume.png", title: "resume.png" }] },
  ];

  const r0 = await runSpaceScript("src-tauri/ego_scripts/reap_close_space.js", { taskSpaceId: 20 }, fixture);
  assert.equal(r0.result.closed, true);
  assert.deepEqual(r0.calls[0], ["useTaskSpace", 20]);

  const r1 = await runSpaceScript("src-tauri/ego_scripts/reap_close_space.js", { taskSpaceId: 21, explicitTarget: false }, fixture);
  assert.equal(r1.result.closed, false);
  assert.equal(r1.result.reason, "ACTIVE_VERIFICATION_PAGE");
  assert.ok(r1.calls.some((c) => c[0] === "handOff" && c[1] === 21));

  const r2 = await runSpaceScript("src-tauri/ego_scripts/reap_close_space.js", { taskSpaceId: 22 }, fixture);
  assert.equal(r2.result.closed, false);
  assert.equal(r2.result.reason, "PROTECTED_TAB_PRESENT");

  const r3 = await runSpaceScript("src-tauri/ego_scripts/reap_close_space.js", { taskSpaceId: 23 }, fixture);
  assert.equal(r3.result.closed, false);
  assert.equal(r3.result.reason, "USER_OWNED");
});

test("deliver_zhaopin.js closes space on invalid URL and supports reusable space acquisition", async () => {
  const src = read("src-tauri/ego_scripts/native_batch.js") + "\n" + read("src-tauri/ego_scripts/deliver_zhaopin.js");
  let finished = 0;
  let handed = 0;
  let reusedCalls = 0;
  let result = null;
  const page = { goto: async () => {}, waitForSelector: async () => {}, evaluate: async () => ({}) };
  const task = {
    spaceId: 99,
    pages: async () => [page],
    finish: async (opts) => { assert.deepEqual(opts, { keep: [] }); finished++; },
    handOff: async () => { handed++; },
  };
  const fn = new AsyncFunction("__ARGS__", "taskSpace", "__orAcquireReusableSpace", "console", "setTimeout", src);
  await fn(
    { targetUrl: "", profileId: "Profile 1" },
    async () => { throw new Error("should use reusable helper when present"); },
    async (prefix, pid) => { assert.equal(prefix, "zhaopin-deliver-"); assert.equal(pid, "Profile 1"); reusedCalls++; return task; },
    { log: (s) => { if (String(s).startsWith("RESULT_JSON:")) result = JSON.parse(String(s).slice(12)); } },
    (f) => f()
  );
  assert.equal(reusedCalls, 1);
  assert.equal(finished, 1, "invalid URL must finish space instead of leaking");
  assert.equal(handed, 0);
  assert.equal(result?.status, "CHECK_TARGET");
  assert.equal(result?.taskSpaceId, null);
});

test("deliver_liepin, deliver_nowcoder, search_official_contact clean up on early return without process.exit bypassing finally", async () => {
  for (const [file, args] of [
    ["src-tauri/ego_scripts/deliver_liepin.js", { targetUrl: "", profileId: "Profile 1" }],
    ["src-tauri/ego_scripts/deliver_nowcoder.js", { targetUrl: "", profileId: "Profile 1" }],
    ["src-tauri/ego_scripts/search_official_contact.js", { companyName: "", profileId: "Profile 1" }],
  ]) {
    const src = read(file);
    assert.equal(/\bprocess\.exit\s*\(/.test(src), false, `${file} must not call process.exit inside try/finally`);
    let finished = 0;
    const task = {
      spaceId: 77,
      pages: async () => [{}],
      finish: async () => { finished++; },
      handOff: async () => {},
    };
    const fn = new AsyncFunction("__ARGS__", "taskSpace", "console", src);
    await fn(args, async () => task, { log: () => {} });
    assert.equal(finished, 1, `${file} must finish space on early return`);
  }
});

test("open_boss_job, sync_resume, deliver_boss finish space on unexpected error via try/finally", async () => {
  for (const file of [
    "src-tauri/ego_scripts/open_boss_job.js",
    "src-tauri/ego_scripts/sync_resume.js",
    "src-tauri/ego_scripts/deliver_boss.js",
  ]) {
    const src = read(file);
    let finished = 0;
    const task = {
      spaceId: 88,
      pages: async () => [{ goto: async () => { throw new Error("boom"); } }],
      finish: async () => { finished++; },
      handOff: async () => {},
    };
    const fn = new AsyncFunction("__ARGS__", "taskSpace", "useTaskSpace", "console", "process", src);
    await assert.rejects(
      fn(
        { targetUrl: "https://www.zhipin.com/job_detail/x.html", profileId: "Profile 1" },
        async () => task,
        async () => task,
        { log: () => {} },
        { exit: () => {} }
      ),
      /boom/
    );
    assert.equal(finished, 1, `${file} must finish space when goto throws`);
  }
});
