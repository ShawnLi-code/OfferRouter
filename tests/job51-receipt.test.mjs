import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const script = name => readFileSync(new URL("../src-tauri/ego_scripts/" + name + ".js", import.meta.url), "utf8");
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const source = platform => script("native_batch") + "\n" + script("deliver_" + platform);
for (const platform of ["job51", "zhaopin", "liepin", "nowcoder"]) {
  test(`native_batch + deliver_${platform} 在同一作用域编译`, () => {
    assert.doesNotThrow(() => new AsyncFunction("__ARGS__", "taskSpace", source(platform)));
  });
}

const run = new AsyncFunction("__ARGS__", "taskSpace", "console", "process", source("job51"));
const targetUrl = "https://jobs.51job.com/all/12345678.html";
const job = { company_name: "虚构软件有限公司", job_title: "测试工程师" };
const noop = async () => {};

// The clock starts on the first application click, excluding page load and jitter.
async function simulate(options = {}) {
  const { strict = false, buttons = [{}], receiptAt = 4500, dialogAt = Infinity, blockAt = Infinity } = options;
  const actions = [], spaces = [], waits = [], results = [];
  let elapsed = 0, location = new URL(options.location || targetUrl);
  const clicked = () => actions.length > 0;
  const due = time => clicked() && elapsed >= time;
  const element = (innerText, props = {}) => ({
    offsetHeight: 30, offsetParent: {}, innerText, dataset: {}, className: "",
    getAttribute(key) { return this[key] ?? null; },
    classList: { contains: name => props.className?.split(" ").includes(name) },
    matches: selector => selector === ":disabled" && !!props.disabled,
    closest: selector => selector === ".jobapply-wrapper" && props.inWrapper ? {} : null,
    ...props,
  });
  const doc = {
    body: {
      get innerText() {
        return [job.company_name, job.job_title, options.body, due(blockAt) && options.block,
          due(receiptAt) && options.toast].filter(Boolean).join("\n");
      },
    },
    querySelector(s) { return this.querySelectorAll(s)[0] || null; },
    querySelectorAll(s) {
      const confirming = due(dialogAt);
      if (s.includes("resume-dialog-footer a.btn") || s.includes("attachment_resume_dialog .dialog-footer")) {
        const selector = options.attachment ? "attachment_resume_dialog .dialog-footer" : "resume-dialog-footer";
        if (!confirming || !s.includes(selector)) return [];
        return [element(options.confirmText || (options.attachment ? "确定发送" : "确认投递"), {
          click() { actions.push("confirm"); if (options.lostConfirm) throw Error("context lost"); },
        })];
      }
      if (s.includes("role=dialog") || s.includes("login")) {
        if (due(blockAt) && options.login) return [element("扫码登录")];
        return confirming ? [element("请选择简历")] : [];
      }
      if (s.includes(".success-popup-2") && options.popup !== undefined && due(receiptAt)) {
        return [element(options.popup, { className: "success-popup-2" })];
      }
      if (s.startsWith("header")) return [element("", { dataset: { userId: clicked() && options.changeAccount ? "other" : "demo" } })];
      if (s.startsWith("[data-resume-id]")) return [element("", { dataset: { resumeId: clicked() && options.changeResume ? "other" : "demo-r" } })];
      if (s.startsWith(".jobapply-wrapper") && options.wrapper && due(receiptAt)) return [element("已申请")];
      if (!s.includes(".apply-btn-new") && !s.startsWith("button")) return [];
      return buttons.map(({ label = "立即投递", hidden, ...props }, index) => {
        const sent = due(receiptAt) && actions.includes("apply" + index) &&
          options.popup === undefined && !options.toast && !options.wrapper;
        return element(sent ? options.receipt || "已投递" : label, {
          className: sent ? "apply-btn-new big disabled" : "apply-btn-new",
          disabled: sent, offsetHeight: hidden ? 0 : 30, offsetParent: hidden ? null : {},
          click() {
            actions.push("apply" + index);
            if (options.redirect) location = new URL(options.redirect);
            if (options.lostApply) throw Error("context lost");
          },
          ...props,
        });
      });
    },
  };
  const page = {
    goto: noop, waitForSelector: noop, waitForLoadState: noop, url: async () => location.href,
    async waitForTimeout(ms) {
      if (clicked()) { elapsed += ms; waits.push(ms); }
      assert.ok(waits.length <= 32, "回执轮询必须有界");
    },
    // Like Ego, serialize the browser callback without any Node-side closures.
    async evaluate(fn, arg) {
      return Function("document", "location", "getComputedStyle", "args", "return (" + fn + ")(args)")(
        doc, location, el => ({ visibility: "visible", opacity: el.opacity ?? "1" }), arg);
    },
  };
  const task = {
    spaceId: "offline-demo", pages: async () => [page],
    handOff: async () => spaces.push("handOff"),
    finish: async ({ keep }) => { assert.deepEqual(keep, []); spaces.push("finish"); },
  };
  const args = { targetUrl, job, autoSend: true, strictBatch: strict,
    ...(strict && { autoApply: true, batchTarget: job }), ...options.args };
  await run(args, async () => task, {
    log(line) { if (line.startsWith("RESULT_JSON:")) results.push(JSON.parse(line.slice(12))); },
  }, { exit() { assert.fail("提前退出会跳过 task.finish"); } });
  assert.equal(results.length, 1);
  return { ...results[0], actions, spaces, elapsed, waits };
}

for (const strict of [false, true]) {
  const mode = strict ? "严格" : "单次";
  test(`51job ${mode}投递只点第一个同岗按钮，4.5 秒后识别 disabled 已投递`, async () => {
    const r = await simulate({ strict, buttons: [{}, {}] });
    assert.deepEqual([r.status, r.applied, r.submitted], ["SENT", true, true]);
    assert.deepEqual(r.actions, ["apply0"]);
    assert.deepEqual(r.spaces, ["finish"]);
    assert.ok(r.elapsed >= 4500 && r.elapsed <= 5300 && r.waits.every(ms => ms <= 800));
  });

  test(`51job ${mode}超时保留现场并提示核实，绝不再点投递`, async () => {
    const r = await simulate({ strict, receiptAt: Infinity });
    assert.deepEqual([r.status, r.applied, r.submitted], ["UNKNOWN", false, true]);
    assert.deepEqual(r.actions, ["apply0"]);
    assert.deepEqual(r.spaces, ["handOff"]);
    assert.equal(r.taskSpaceId, "offline-demo");
    assert.match(r.message, /尚未确认成功回执.*我的申请.*勿重复投递/);
    assert.ok(r.elapsed >= (strict ? 8000 : 12000) && r.elapsed <= 15000);
  });

  test(`51job ${mode}进页已有回执时不点击，含另一个按钮仍可投的情况`, async () => {
    for (const label of ["已投递", "已申请"]) {
      const r = await simulate({ strict, buttons: [{}, { label, disabled: true }] });
      assert.deepEqual([r.status, r.submitted, r.actions, r.spaces], ["ALREADY_CONTACTED", false, [], ["finish"]]);
    }
  });

  test(`51job ${mode}滑块、登录和限额优先于确认和成功提示`, async () => {
    for (const [block, status] of [["请拖动滑块", "VERIFICATION_REQUIRED"], ["今日投递已达上限", "LIMIT"], ["", "AUTH_EXPIRED"]]) {
      const r = await simulate({ strict, block, login: !block, blockAt: 1500, dialogAt: 1500, receiptAt: 1500 });
      assert.deepEqual([r.status, r.submitted, r.applied, r.actions], [status, true, false, ["apply0"]]);
      assert.deepEqual(r.spaces, ["handOff"]);
      assert.ok(r.elapsed <= 2250);
    }
  });

  test(`51job ${mode}只认明确回执，空弹窗、成功率提示和聊天入口不算成功`, async () => {
    for (const options of [{ popup: "简历投递成功！" }, { toast: "申请成功" }, { toast: "您的简历已投递成功！" },
      { wrapper: true }, { receipt: "已申请" }]) {
      const r = await simulate({ strict, ...options });
      assert.deepEqual([r.status, r.applied, r.actions], ["SENT", true, ["apply0"]]);
    }
    for (const options of [{ popup: "" }, { toast: "如何提高投递成功率" }, { receipt: "已沟通" }, { receipt: "聊一聊" }]) {
      const r = await simulate({ strict, ...options });
      assert.deepEqual([r.status, r.applied, r.actions], ["UNKNOWN", false, ["apply0"]]);
    }
  });

  test(`51job ${mode}提交后跳错岗位或域名不确认，点击回调丢失只读等待`, async () => {
    for (const redirect of ["https://jobs.51job.com/all/87654321.html", "https://jobs.51job.com.invalid/all/12345678.html"]) {
      const r = await simulate({ strict, redirect, dialogAt: 0, receiptAt: 0 });
      assert.deepEqual([r.status, r.submitted, r.applied, r.actions, r.spaces], ["CHECK_TARGET", true, false, ["apply0"], ["handOff"]]);
    }
    const r = await simulate({ strict, lostApply: true, dialogAt: 1500 });
    assert.deepEqual([r.status, r.submitted, r.actions], ["SENT", true, ["apply0"]]);
  });
}

test("51job 仅单次流程可确认延迟出现的简历或附件，回调丢失也不重试", async () => {
  for (const options of [{}, { attachment: true }, { lostConfirm: true }]) {
    const r = await simulate({ dialogAt: 3000, receiptAt: 6750, ...options });
    assert.deepEqual([r.status, r.actions], ["SENT", ["apply0", "confirm"]]);
  }
  const r = await simulate({ strict: true, dialogAt: 500, receiptAt: Infinity });
  assert.deepEqual([r.status, r.submitted, r.actions, r.spaces], ["UNKNOWN", true, ["apply0"], ["handOff"]]);
  for (const options of [{ dialogAt: 750, confirmText: "确认支付" }, { dialogAt: 8250 }]) {
    const late = await simulate({ receiptAt: Infinity, ...options });
    assert.deepEqual([late.status, late.actions], ["UNKNOWN", ["apply0"]]);
  }
});

test("51job 严格模式拒绝异岗、异义、禁用或无归属的重复入口", async () => {
  for (const second of [{ dataset: { jobId: "87654321" } }, { href: "/all/87654321.html" },
    { href: "?jobid=87654321" }, { formaction: "/all/87654321.html" },
    { label: "申请职位" }, { disabled: true }, { "aria-disabled": "true" },
    { className: "apply-btn-new disabled" }, { className: "other-action" }]) {
    const r = await simulate({ strict: true, buttons: [{}, second] });
    assert.deepEqual([r.status, r.submitted, r.actions], ["CHECK_ACTION", false, []]);
  }
});

test("51job 仅选可见可用按钮，预览和下线均不投递", async () => {
  const r = await simulate({ buttons: [{ hidden: true }, { disabled: true }, { opacity: "0" }, {}, {}] });
  assert.deepEqual([r.status, r.actions], ["SENT", ["apply3"]]);
  const preview = await simulate({ args: { autoSend: false } });
  assert.deepEqual([preview.status, preview.actions, preview.spaces], ["PREPARED_HANDOFF", [], ["handOff"]]);
  const offline = await simulate({ body: "职位已下线" });
  assert.deepEqual([offline.status, offline.actions, offline.spaces], ["OFFLINE", [], ["finish"]]);
});

test("51job CLI 严格投递核对公司、岗位、账号、简历及回执期间的变化", async () => {
  const guard = { accountId: "demo", resumeId: "demo-r", until: Date.now() / 1000 + 60 };
  const args = { autoApply: false, chatGuard: guard };
  const options = { strict: true, buttons: [{}, { className: "", inWrapper: true }], args };
  const success = await simulate(options);
  assert.deepEqual([success.status, success.submitted, success.actions], ["SENT", true, ["apply0"]]);
  for (const [override, status] of [
    [{ batchTarget: { ...job, company_name: "其他公司" } }, "CHECK_TARGET"],
    [{ batchTarget: { ...job, job_title: "其他岗位" } }, "CHECK_TARGET"],
    [{ chatGuard: { ...guard, accountId: "other" } }, "CHECK_ACCOUNT"],
    [{ chatGuard: { ...guard, resumeId: "other" } }, "CHECK_RESUME"],
  ]) {
    const r = await simulate({ ...options, args: { ...args, ...override } });
    assert.deepEqual([r.status, r.submitted, r.actions], [status, false, []]);
  }
  for (const [key, status] of [["changeAccount", "CHECK_ACCOUNT"], ["changeResume", "CHECK_RESUME"]]) {
    const r = await simulate({ ...options, [key]: true });
    assert.deepEqual([r.status, r.submitted, r.applied, r.actions], [status, true, false, ["apply0"]]);
  }
});

test("猎聘和牛客的重复按钮需明确同岗，已沟通和聊一聊不作为投递回执", async () => {
  const batch = Function(script("native_batch") + "\nreturn nativeBatch")();
  for (const url of ["https://www.liepin.com/job/123.shtml", "https://www.nowcoder.com/jobs/detail/123"]) {
    for (const [id, receipt, status] of [
      ["123", "已申请", "SENT"], ["123", "已沟通", "UNKNOWN"], ["123", "聊一聊", "UNKNOWN"],
      ["321", "已申请", "CHECK_ACTION"], [undefined, "已投递", "CHECK_ACTION"],
    ]) {
      const clicks = [];
      let elapsed = 0;
      const doc = {
        body: { innerText: job.company_name + " " + job.job_title },
        querySelectorAll(selector) {
          if (!selector.startsWith("button")) return [];
          return ["123", id].map((jobId, index) => ({
            offsetHeight: 20, innerText: elapsed >= 4000 ? receipt : "立即申请",
            dataset: { jobId }, click: () => clicks.push(index),
          }));
        },
      };
      const page = {
        waitForTimeout: async ms => { elapsed += ms; },
        evaluate: (fn, args) => Function("document", "location", "getComputedStyle", "args", "return (" + fn + ")(args)")(
          doc, new URL(url), () => ({}), args),
      };
      const state = await batch(page, url, null, { job });
      assert.deepEqual([state, clicks], [status, status === "CHECK_ACTION" ? [] : [0]]);
    }
  }
});
