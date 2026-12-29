import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const indexHtml = fs.readFileSync(path.join(ROOT, "public/index.html"), "utf8");
const stylesCss = fs.readFileSync(path.join(ROOT, "public/styles.css"), "utf8");
const appJs = fs.readFileSync(path.join(ROOT, "public/app.js"), "utf8");

test("1. 黑金曜石/暖铂/曜石三套主题 CSS Token 与彻底清除天青残留校验", () => {
  assert.match(stylesCss, /:root\[data-theme="black-gold"\]/);
  assert.match(stylesCss, /:root\[data-theme="light"\]/);
  assert.match(stylesCss, /:root\[data-theme="dark"\]/);
  assert.match(stylesCss, /:root:has\(>\s*head\s*>\s*meta\[name="color-scheme"\]\[content="dark"\]\)/);
  assert.match(stylesCss, /:root:has\(>\s*head\s*>\s*meta\[name="color-scheme"\]\[content="light"\]\)/);

  // 黑金曜石核心色值
  assert.match(stylesCss, /--bg-rail:\s*#0d0e12/i);
  assert.match(stylesCss, /--bg-canvas:\s*#121419/i);
  assert.match(stylesCss, /--bg-card:\s*#181b22/i);
  assert.match(stylesCss, /--accent-teal:\s*#d4b483/i);
  assert.match(stylesCss, /--cta-bg:\s*#e6cca3/i);
  assert.match(stylesCss, /rgba\(212,\s*180,\s*131,\s*0\.065\)/);

  // 暖铂核心色值
  assert.match(stylesCss, /--bg-rail:\s*#eeede8/i);
  assert.match(stylesCss, /--bg-canvas:\s*#f6f5f1/i);
  assert.match(stylesCss, /--accent-teal:\s*#9a7b4f/i);

  // 午夜曜石铂银核心色值
  assert.match(stylesCss, /--bg-rail:\s*#0b0d11/i);
  assert.match(stylesCss, /--bg-canvas:\s*#101319/i);
  assert.match(stylesCss, /--accent-teal:\s*#d7dfea/i);

  // 彻底清除天青绿残留
  for (const forbidden of ["celadon", "天青", "#0f766e", "#115e59", "#2dd4bf", "#5eead4", "light-dark(", "--bg-panel", "--text-primary"]) {
    assert.equal(stylesCss.toLowerCase().includes(forbidden.toLowerCase()), false, `styles.css 不应残留 ${forbidden}`);
    assert.equal(indexHtml.toLowerCase().includes(forbidden.toLowerCase()), false, `index.html 不应残留 ${forbidden}`);
    assert.equal(appJs.toLowerCase().includes(forbidden.toLowerCase()), false, `app.js 不应残留 ${forbidden}`);
  }
});

test("2. 保留关键 ID 和 FOUC 防闪脚本，侧栏无水印，设置页头提供唯一保存入口", () => {
  const requiredIds = [
    "app-version-tag",
    "nav-jobs-count",
    "nav-deliveries-count",
    "side-a-label",
    "side-a-quota",
    "side-quota-fill",
    "side-scrape-retention",
    "side-patrol-status",
    "worker-pill",
    "worker-status-text",
    "btn-cancel-task",
    "btn-open-onboarding",
    "btn-check-update",
    "theme-toggle-btn",
    "theme-toggle-label",
    "patrol-drawer",
    "filters-drawer",
    "job-list-pane",
    "job-inspector-pane",
    "delivery-kpi-strip",
    "patrol-kpi-strip",
    "funnel-cards",
  ];
  for (const id of requiredIds) {
    assert.ok(indexHtml.includes(`id="${id}"`), `缺少既有元素 ID: #${id}`);
  }
  assert.match(indexHtml, /<meta name="color-scheme" content="dark light">\s*<script>/);
  assert.match(indexHtml, /class="sidebar-spacer"[^>]*aria-hidden="true"/);
  assert.doesNotMatch(indexHtml, /sidebar-swift-watermark|sidebar-swift-svg|settings-save-bar/);
  const header = indexHtml.match(/<section id="view-settings"[^>]*>\s*<div class="view-header">([\s\S]*?)<div class="settings-stack">/)?.[1];
  assert.ok(header, "设置页应在滚动内容上方保留页头");
  assert.match(header, /<button\b(?=[^>]*type="submit")(?=[^>]*form="settings-form")[^>]*>\s*<span data-i18n="settings\.saveAll">/);
  assert.equal(indexHtml.match(/data-i18n="settings\.saveAll"/g)?.length, 1);
  assert.match(indexHtml, /<form id="settings-form"/);
  assert.match(stylesCss, /#view-settings > \.settings-stack\s*\{[^}]*overflow-y:\s*auto/);
});

test("3. FOUC 内联脚本与三态主题切换状态机（black-gold → light → dark → black-gold）", () => {
  const inlineMatch = indexHtml.match(/<meta name="color-scheme" content="dark light">\s*<script>([\s\S]*?)<\/script>/);
  assert.ok(inlineMatch, "应存在防 FOUC 内联主题初始化脚本");
  const inlineCode = inlineMatch[1];

  function runInline({ stored = null, throwStorage = false } = {}) {
    const attrs = {};
    const meta = { content: "dark light" };
    const sandbox = {
      localStorage: {
        getItem() {
          if (throwStorage) throw new Error("SecurityError");
          return stored;
        },
      },
      document: {
        documentElement: {
          setAttribute(k, v) { attrs[k] = v; },
        },
        querySelector: (sel) => (sel === 'meta[name="color-scheme"]' ? meta : null),
      },
    };
    vm.runInNewContext(inlineCode, sandbox);
    return { theme: attrs["data-theme"], metaContent: meta.content };
  }

  // 无本地记录或历史无效值（含旧 celadon）时默认直出 black-gold
  assert.deepEqual(runInline({ stored: null }), { theme: "black-gold", metaContent: "dark" });
  assert.deepEqual(runInline({ stored: "celadon" }), { theme: "black-gold", metaContent: "dark" });
  assert.deepEqual(runInline({ stored: "black-gold" }), { theme: "black-gold", metaContent: "dark" });
  assert.deepEqual(runInline({ stored: "light" }), { theme: "light", metaContent: "light" });
  assert.deepEqual(runInline({ stored: "dark" }), { theme: "dark", metaContent: "dark" });
  assert.deepEqual(runInline({ throwStorage: true }), { theme: "black-gold", metaContent: "dark" });

  // 提取 app.js 中的三态切换逻辑并验证循环顺序与持久化
  const themeBlockMatch = appJs.match(/(const THEME_STORAGE_KEY[\s\S]*?\r?\nwindow\.addEventListener\("storage"[\s\S]*?\r?\n\}\);)/);
  assert.ok(themeBlockMatch, "app.js 应包含三态主题切换与持久化代码块");

  const storageMap = new Map();
  const rootAttrs = {};
  const meta = { content: "dark light" };
  const btnListeners = [];
  const winListeners = [];
  const themeToggleBtn = {
    dataset: {},
    title: "",
    attrs: {},
    setAttribute(k, v) { this.attrs[k] = v; },
    addEventListener(type, fn) { if (type === "click") btnListeners.push(fn); },
  };
  const themeToggleLabel = { textContent: "" };

  const sandbox = {
    els: { themeToggleBtn, themeToggleLabel },
    // i18n shim: the theme block renders labels through t(key, zhSource).
    t: (key, zh) => zh,
    localStorage: {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => { storageMap.set(k, String(v)); },
      removeItem: (k) => { storageMap.delete(k); },
    },
    window: {
      addEventListener(type, fn) { winListeners.push({ type, fn }); },
    },
    document: {
      documentElement: {
        getAttribute: (k) => rootAttrs[k] ?? null,
        setAttribute: (k, v) => { rootAttrs[k] = v; },
      },
      querySelector: (sel) => (sel === 'meta[name="color-scheme"]' ? meta : null),
    },
  };

  vm.runInNewContext(themeBlockMatch[1], sandbox);
  assert.equal(rootAttrs["data-theme"], "black-gold");
  assert.equal(themeToggleLabel.textContent, "黑金");
  assert.equal(meta.content, "dark");

  // 点击切换顺序：black-gold（黑金）→ light（暖铂）→ dark（曜石）→ black-gold（黑金）
  btnListeners[0]();
  assert.equal(rootAttrs["data-theme"], "light");
  assert.equal(themeToggleLabel.textContent, "暖铂");
  assert.equal(storageMap.get("offerrouter:theme"), "light");
  assert.equal(meta.content, "light");

  btnListeners[0]();
  assert.equal(rootAttrs["data-theme"], "dark");
  assert.equal(themeToggleLabel.textContent, "曜石");
  assert.equal(storageMap.get("offerrouter:theme"), "dark");
  assert.equal(meta.content, "dark");

  btnListeners[0]();
  assert.equal(rootAttrs["data-theme"], "black-gold");
  assert.equal(themeToggleLabel.textContent, "黑金");
  assert.equal(storageMap.get("offerrouter:theme"), "black-gold");
  assert.equal(meta.content, "dark");

  // 跨标签页 storage 同步
  const storageHandler = winListeners.find((x) => x.type === "storage")?.fn;
  assert.ok(storageHandler, "应监听跨标签页 storage 事件");
  storageHandler({ key: "offerrouter:theme", newValue: "light" });
  assert.equal(rootAttrs["data-theme"], "light");
  assert.equal(themeToggleLabel.textContent, "暖铂");
});

test("居住城市、高德 Key 与通勤起点在引导和设置中均可配置", () => {
  for (const id of ["ob-home-city", "ob-home-addr", "ob-amap-key"]) {
    assert.equal(indexHtml.split('id="' + id + '"').length, 2);
    assert.ok(appJs.includes('getElementById("' + id + '")'));
  }
  assert.match(indexHtml, /type="password"[^>]*id="ob-amap-key"/);
  const settings = indexHtml.match(/<form id="settings-form"[^>]*>[\s\S]*?<\/form>/)?.[0];
  assert.ok(settings);
  assert.match(settings, /<input[^>]*name="home_city"/);
  assert.match(settings, /<input[^>]*name="home_address"/);
  assert.match(settings, /<input[^>]*type="password"[^>]*name="amap_api_key"/);
  const hints = indexHtml.match(/<span\b[^>]*data-i18n-title="settings\.amapHint"[^>]*>/g) || [];
  assert.equal(hints.length, 2);
  for (const hint of hints) assert.match(hint, /title="[^"]*个人实名认证[^"]*Web 服务[^"]*仅同城/);
});

test("独立与综合评分同时展示，各自显示维度差距且不推测旧评分类型", () => {
  const ctx = { t: (_, text) => text, esc: text => String(text).replaceAll("<", "&lt;") };
  vm.runInNewContext(appJs.slice(appJs.indexOf("function assessmentLabel("), appJs.indexOf("function buildJobRowHtml(")), ctx);
  const html = ctx.renderAssessments({
    analysis_assessment: { score: 77, rubric: {core_responsibility: 31, skill_match: 30, business_seniority:16},
      deductions: [{dimension: "skill_match", lost:5, reason:"缺少<示例>实践"}] },
    all_assessment: { score: 75, rubric: {core_responsibility: 31, skill_match: 30, business_seniority:14} },
  });
  assert.match(html, /岗位匹配分（独立分析） · 77/);
  assert.match(html, /综合推荐分（综合分析） · 75/);
  assert.match(html, /30\/35 （−5）缺少&lt;示例>实践/);
  assert.match(ctx.assessmentLabel(undefined), /类型未记录/);
  assert.equal(ctx.renderAssessments({ai_score:88}), "");
});
