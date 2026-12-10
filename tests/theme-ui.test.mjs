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

test("2. HTML 关键 ID、雨燕水印与 FOUC 防闪脚本完整保留", () => {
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
  assert.match(indexHtml, /class="sidebar-spacer"[\s\S]*class="sidebar-swift-watermark"[^>]*aria-hidden="true"/);
  assert.match(stylesCss, /@container\s*\(max-height:\s*108px\)/);
  assert.match(stylesCss, /@media\s*\(max-height:\s*670px\)/);
  assert.match(stylesCss, /\.settings-save-bar[\s\S]*backdrop-filter:\s*blur\(14px\)/);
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
