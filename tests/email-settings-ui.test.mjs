import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const indexHtml = fs.readFileSync(path.join(ROOT, "public/index.html"), "utf8");
const appJs = fs.readFileSync(path.join(ROOT, "public/app.js"), "utf8");

function extractFunction(name) {
  const re = new RegExp(`(?:async\\s+)?function\\s+${name}\\b[\\s\\S]*?\\r?\\n\\}`);
  const m = appJs.match(re);
  assert.ok(m, `missing function ${name}`);
  return m[0];
}

function makeEl(id, extra = {}) {
  return {
    id,
    value: "",
    textContent: "",
    innerHTML: "",
    className: "",
    disabled: false,
    dataset: {},
    style: {},
    ...extra,
  };
}

function buildRenderHarness({ settings = {}, info = {} } = {}) {
  const form = {
    email_notify_enabled: makeEl("email_notify_enabled"),
    email_smtp_user: makeEl("email_smtp_user"),
    email_smtp_to: makeEl("email_smtp_to"),
    email_ordinary_interval_min: makeEl("email_ordinary_interval_min"),
    email_daily_time: makeEl("email_daily_time"),
  };
  const elements = {
    "email-notify-badge": makeEl("email-notify-badge"),
    "email-notify-last-status": makeEl("email-notify-last-status"),
    "email-secret-status": makeEl("email-secret-status"),
    "email-notify-status": makeEl("email-notify-status"),
  };
  const ctx = {
    els: { settingsForm: form },
    state: { data: { settings, email_summary: info } },
    document: {
      activeElement: null,
      getElementById: (id) => elements[id] || null,
    },
    t: (_key, zh, vars) => String(zh).replace(/\{(\w+)\}/g, (_m, k) => String(vars?.[k] ?? "")),
    esc: (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
    fmtShortClock: () => "10:00",
    fmtTime: () => "2026-12-24 10:00",
    emailSummaryErrorLabel: (code) => (code === "AUTH_FAILED" ? "认证失败" : (code || "发送失败")),
  };
  const fn = vm.runInNewContext(`(${extractFunction("renderEmailNotifySettings")})`, ctx);
  return { form, elements, ctx, run: () => fn() };
}

test("1. email settings render shows config/status and never echoes or persists a secret", () => {
  const harness = buildRenderHarness({
    settings: { email_smtp_user: "fallback@example.invalid" },
    info: {
      last_status: "SENT",
      updated_at: "2026-12-24T02:00:00.000Z",
      last_error: "",
      pending_ordinary: 2,
      pending_rejections: 1,
      recent: [
        { category: "TEST", subject: "[OfferRouter][ORJobReply7Q92] 邮件通知测试 <x>", status: "SENT", error: "", updated_at: "2026-12-24T02:00:00.000Z" },
        { category: "REPLY", subject: "普通回复汇总", status: "FAILED", error: "AUTH_FAILED", updated_at: "2026-12-24T01:00:00.000Z" },
      ],
      config: {
        enabled: true,
        active: true,
        configured: true,
        credential_saved: true,
        secret_available: true,
        user: "fake-sender@example.invalid",
        from: "fake-sender@example.invalid",
        to: "fake-recipient@example.invalid",
        host: "smtp.163.com",
        port: 465,
        ssl: true,
        ordinary_interval_min: 45,
        daily_time: "22:10",
      },
    },
  });
  harness.run();
  assert.equal(harness.form.email_notify_enabled.value, "true");
  assert.equal(harness.form.email_smtp_user.value, "fake-sender@example.invalid");
  assert.equal(harness.form.email_smtp_to.value, "fake-recipient@example.invalid");
  assert.equal(harness.form.email_ordinary_interval_min.value, "45");
  assert.equal(harness.form.email_daily_time.value, "22:10");
  assert.match(harness.elements["email-notify-badge"].textContent, /已开启/);
  assert.match(harness.elements["email-notify-badge"].className, /zone-GREEN/);
  assert.match(harness.elements["email-secret-status"].textContent, /本机加密保存/);
  assert.match(harness.elements["email-notify-last-status"].textContent, /已发送/);
  const statusHtml = harness.elements["email-notify-status"].innerHTML;
  assert.match(statusHtml, /smtp\.163\.com:465/);
  assert.match(statusHtml, /待发普通回复 2/);
  assert.match(statusHtml, /待发拒绝 1/);
  assert.match(statusHtml, /&lt;x&gt;/);
  assert.match(statusHtml, /认证失败/);
  assert.ok(!JSON.stringify(harness.ctx.state).includes("TOPSECRET"));
});

test("2. disabled/incomplete state renders warning badge and missing-secret hint", () => {
  const harness = buildRenderHarness({
    info: {
      last_status: "FAILED",
      last_error: "AUTH_FAILED",
      recent: [],
      config: { enabled: true, active: false, configured: false, credential_saved: false, secret_available: false, ordinary_interval_min: 30, daily_time: "21:30" },
    },
  });
  harness.run();
  assert.match(harness.elements["email-notify-badge"].textContent, /配置待完善/);
  assert.match(harness.elements["email-notify-badge"].className, /zone-YELLOW/);
  assert.match(harness.elements["email-secret-status"].textContent, /未保存/);
  assert.match(harness.elements["email-notify-last-status"].textContent, /认证失败/);
  assert.match(harness.elements["email-notify-status"].innerHTML, /配置未完成/);
  assert.equal(harness.form.email_notify_enabled.value, "true");
  assert.equal(harness.form.email_ordinary_interval_min.value, "30");
  assert.equal(harness.form.email_daily_time.value, "21:30");
});

function buildActionHarness({ confirmResult = true, apiImpl, secretValue = "" } = {}) {
  const calls = { api: [], alerts: [], toasts: [], confirms: [], refresh: 0 };
  const elements = {
    "email-smtp-secret-input": makeEl("email-smtp-secret-input", { value: secretValue }),
    "btn-save-email-secret": makeEl("btn-save-email-secret"),
    "btn-test-email": makeEl("btn-test-email", { textContent: "发送测试邮件" }),
  };
  const ctx = {
    document: { getElementById: (id) => elements[id] || null },
    t: (_key, zh, vars) => String(zh).replace(/\{(\w+)\}/g, (_m, k) => String(vars?.[k] ?? "")),
    api: async (url, opts) => {
      calls.api.push({ url, opts });
      if (apiImpl) return apiImpl(url, opts);
      return { ok: true };
    },
    refreshState: async () => { calls.refresh += 1; },
    showToast: (msg, opts) => calls.toasts.push({ msg, opts }),
    appAlert: (msg, opts) => calls.alerts.push({ msg, opts }),
    appConfirm: async (msg, opts) => {
      calls.confirms.push({ msg, opts });
      return confirmResult;
    },
  };
  const saveFn = vm.runInNewContext(`(${extractFunction("saveEmailSecretFromSettings")})`, ctx);
  const testFn = vm.runInNewContext(`(${extractFunction("sendTestEmailFromSettings")})`, ctx);
  return { elements, calls, saveFn, testFn };
}

test("3. save/replace secret posts only to the local encrypted endpoint and clears input", async () => {
  const fixtureToken = ["fake", "ui", "token", "9471"].join("-");
  const h = buildActionHarness({ secretValue: `  ${fixtureToken}  ` });
  const ok = await h.saveFn();
  assert.equal(ok, true);
  assert.equal(h.calls.api.length, 1);
  assert.equal(h.calls.api[0].url, "/api/settings/email/secret");
  assert.equal(h.calls.api[0].opts.method, "POST");
  assert.deepEqual(JSON.parse(h.calls.api[0].opts.body), { secret: fixtureToken });
  assert.equal(h.elements["email-smtp-secret-input"].value, "");
  assert.equal(h.elements["btn-save-email-secret"].disabled, false);
  assert.equal(h.calls.refresh, 1);
  assert.equal(h.calls.toasts.length, 1);
  assert.ok(!JSON.stringify(h.calls).includes("localStorage"));
});

test("4. save secret validation and failure paths alert without echoing secret", async () => {
  const empty = buildActionHarness({ secretValue: "   " });
  assert.equal(await empty.saveFn(), false);
  assert.equal(empty.calls.api.length, 0);
  assert.equal(empty.calls.alerts.length, 1);

  const fixtureToken = ["fake", "ui", "token", "fail"].join("-");
  const h = buildActionHarness({
    secretValue: fixtureToken,
    apiImpl: async () => { throw new Error("请求失败 (403)"); },
  });
  assert.equal(await h.saveFn(), false);
  assert.equal(h.calls.alerts.length, 1);
  assert.equal(h.calls.alerts[0].msg, "请求失败 (403)");
  assert.ok(!h.calls.alerts[0].msg.includes(fixtureToken));
  assert.equal(h.elements["btn-save-email-secret"].disabled, false);
});

test("5. test email button requires manual confirmation and sends explicit confirm flag", async () => {
  const cancelled = buildActionHarness({ confirmResult: false });
  assert.equal(await cancelled.testFn(), false);
  assert.equal(cancelled.calls.confirms.length, 1);
  assert.equal(cancelled.calls.api.length, 0);
  assert.match(cancelled.calls.confirms[0].msg, /确认/);

  const h = buildActionHarness({ confirmResult: true });
  assert.equal(await h.testFn(), true);
  assert.equal(h.calls.api.length, 1);
  assert.equal(h.calls.api[0].url, "/api/settings/email/test");
  assert.equal(h.calls.api[0].opts.method, "POST");
  assert.deepEqual(JSON.parse(h.calls.api[0].opts.body), { confirm: true });
  assert.equal(h.calls.refresh, 1);
  assert.equal(h.calls.toasts.length, 1);
  assert.equal(h.elements["btn-test-email"].disabled, false);
  assert.equal(h.elements["btn-test-email"].textContent, "发送测试邮件");

  const failed = buildActionHarness({
    confirmResult: true,
    apiImpl: async () => { throw new Error("测试邮件发送失败（AUTH_FAILED）"); },
  });
  assert.equal(await failed.testFn(), false);
  assert.equal(failed.calls.alerts.length, 1);
  assert.equal(failed.elements["btn-test-email"].disabled, false);
});

test("6. settings HTML wires email fields with fixed host, no secret name, and desktop-only buttons", () => {
  const sectionStart = indexHtml.indexOf('id="email-notify-card"');
  assert.ok(sectionStart > 0, "missing email notification settings card");
  const sectionEnd = indexHtml.indexOf("</section>", sectionStart);
  assert.ok(sectionEnd > sectionStart, "missing end of email notification settings card");
  const section = indexHtml.slice(sectionStart, sectionEnd);
  for (const name of ["email_notify_enabled", "email_smtp_user", "email_smtp_to", "email_ordinary_interval_min", "email_daily_time"]) {
    assert.ok(section.includes(`name="${name}"`), `missing field name=${name}`);
  }
  assert.ok(!section.includes('name="email_smtp_host"'), "must not expose arbitrary SMTP host field");
  assert.ok(!section.includes('name="email_smtp_pass"'), "secret must not be part of main settings form");
  assert.ok(section.includes("smtp.163.com · SSL 465"));
  const secretTag = section.match(/<input[^>]*id="email-smtp-secret-input"[^>]*>/)?.[0] || "";
  assert.ok(secretTag.includes('type="password"'));
  assert.ok(!/\bname=/.test(secretTag), "secret input must not have a name attribute");
  assert.ok(section.includes('id="btn-save-email-secret"'));
  assert.ok(section.includes('id="btn-test-email"'));
  assert.ok(section.includes('id="email-notify-status"'));
  assert.match(appJs, /addEventListener\("click",\s*\(\)\s*=>\s*\{\s*void saveEmailSecretFromSettings\(\);/);
  assert.match(appJs, /addEventListener\("click",\s*\(\)\s*=>\s*\{\s*void sendTestEmailFromSettings\(\);/);
  assert.match(appJs, /renderEmailNotifySettings\(\);/);
  assert.doesNotMatch(appJs, /localStorage[^\n]*(?:email-smtp-secret|email_smtp_pass|email_smtp_secret)/i);
});
