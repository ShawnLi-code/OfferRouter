import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const { I18N_EN, resolveUiLocale, makeTranslator, LOCALE_ZH, LOCALE_EN } = await import(
  pathToFileURL(path.join(ROOT, "public/i18n-core.js"))
);
const indexHtml = fs.readFileSync(path.join(ROOT, "public/index.html"), "utf8");
const appJs = fs.readFileSync(path.join(ROOT, "public/app.js"), "utf8") + "\n" + fs.readFileSync(path.join(ROOT, "public/i18n.js"), "utf8");
const patrolReviewJs = fs.readFileSync(path.join(ROOT, "public/patrol-review.js"), "utf8");

test("1. resolveUiLocale fallback chain (pref > system > navigator)", () => {
  // Explicit preference always wins
  assert.equal(resolveUiLocale("zh-CN", "en", "en-US"), "zh-CN");
  assert.equal(resolveUiLocale("en", "zh-CN", "zh-CN"), "en");
  // auto: backend-detected system locale wins
  assert.equal(resolveUiLocale("auto", "zh-CN", "en-US"), "zh-CN");
  assert.equal(resolveUiLocale("auto", "en", "zh-CN"), "en");
  // auto + undetermined backend: navigator.language tie-breaker
  assert.equal(resolveUiLocale("auto", null, "zh-CN"), "zh-CN");
  assert.equal(resolveUiLocale("auto", null, "zh"), "zh-CN");
  assert.equal(resolveUiLocale("auto", null, "zh-TW"), "zh-CN");
  assert.equal(resolveUiLocale("auto", null, "en-US"), "en");
  assert.equal(resolveUiLocale("auto", null, "fr"), "en");
  assert.equal(resolveUiLocale("auto", null, undefined), "en");
  // unknown pref values behave as auto
  assert.equal(resolveUiLocale("fr-FR", "en", "zh-CN"), "en");
  assert.equal(resolveUiLocale("", "zh-CN", "en-US"), "zh-CN");
});

test("2. makeTranslator: zh renders inline source, en renders dict + {vars}", () => {
  const tEn = makeTranslator(LOCALE_EN);
  const tZh = makeTranslator(LOCALE_ZH);
  assert.equal(tZh("list.count", "共 {n} 岗", { n: 5 }), "共 5 岗");
  assert.equal(tEn("list.count", "共 {n} 岗", { n: 5 }), I18N_EN["list.count"].replace("{n}", "5"));
  assert.equal(tEn("list.count", "共 {n} 岗"), I18N_EN["list.count"]);
  // missing dict key falls back to the inline zh text (never blank)
  assert.equal(tEn("no.such.key", "中文"), "中文");
  assert.equal(tZh("no.such.key", "中文"), "中文");
});

test("3. i18n key parity: every data-i18n* key in index.html has an en entry", () => {
  const used = new Set();
  for (const m of indexHtml.matchAll(/data-i18n(?:-title|-aria|-placeholder|-html)?="([^"]+)"/g)) {
    used.add(m[1]);
  }
  const missing = [...used].filter((k) => !(k in I18N_EN));
  assert.deepEqual(missing, [], "index.html uses keys missing from I18N_EN");
});

test("4. i18n key parity: every t() literal key in app.js has an en entry", () => {
  const used = new Set();
  for (const m of appJs.matchAll(/\bt\("([a-zA-Z0-9_.]+)"/g)) {
    used.add(m[1]);
  }
  const missing = [...used].filter((k) => !(k in I18N_EN));
  assert.deepEqual(missing, [], "app.js t() keys missing from I18N_EN");
});

test("5. i18n key parity: dynamic template keys resolve to real entries", () => {
  // status.${lower}
  const statuses = ["NEW", "DRAFT", "SKIP", "PREPARED", "DELIVERED", "REPLIED", "INTERVIEW", "REJECTED"];
  for (const s of statuses) assert.ok(`${s.toLowerCase()}` === s.toLowerCase() && (`status.${s.toLowerCase()}` in I18N_EN), `status.${s.toLowerCase()} missing`);
  // advice.${key}
  for (const a of ["DIRECT_APPLY", "REVISE_FIRST", "LOW_FIT"]) assert.ok(`advice.${a}` in I18N_EN, `advice.${a} missing`);
  // plat.${key} + .short
  for (const p of ["boss", "zhaopin", "job51", "nowcoder", "email163"]) {
    assert.ok(`plat.${p}` in I18N_EN, `plat.${p} missing`);
    assert.ok(`plat.${p}.short` in I18N_EN, `plat.${p}.short missing`);
  }
  // theme.${key}
  for (const th of ["black_gold", "light", "dark"]) assert.ok(`theme.${th}` in I18N_EN, `theme.${th} missing`);
});

test("6. reverse parity: no stale dict entries (every key is referenced)", () => {
  const referenced = new Set();
  for (const m of indexHtml.matchAll(/data-i18n(?:-title|-aria|-placeholder|-html)?="([^"]+)"/g)) referenced.add(m[1]);
  for (const m of appJs.matchAll(/\bt\("([a-zA-Z0-9_.]+)"/g)) referenced.add(m[1]);
  for (const m of patrolReviewJs.matchAll(/\bt\("([a-zA-Z0-9_.]+)"/g)) referenced.add(m[1]);
  // dynamic patterns
  for (const s of ["new", "draft", "skip", "prepared", "delivered", "replied", "interview", "rejected"]) referenced.add(`status.${s}`);
  for (const a of ["DIRECT_APPLY", "REVISE_FIRST", "LOW_FIT"]) referenced.add(`advice.${a}`);
  for (const p of ["boss", "zhaopin", "job51", "nowcoder", "email163"]) {
    referenced.add(`plat.${p}`);
    referenced.add(`plat.${p}.short`);
  }
  for (const th of ["black_gold", "light", "dark"]) referenced.add(`theme.${th}`);
  for (const k of ["NEW_GREET", "CHATTING", "EXCHANGED", "INTERVIEW", "DRAFT", "NOT_INTERESTED"]) referenced.add(`stage.${k}`);
  for (const k of ["qa_ai", "backend", "frontend", "ai_algo", "product", "ops_mkt", "design", "custom", "general"]) {
    referenced.add(`preset.${k}`);
    referenced.add(`presetDesc.${k}`);
  }
  for (const k of ["balanced", "big_tech", "strict_bgcheck"]) {
    referenced.add(`risk.${k}`);
    referenced.add(`riskDesc.${k}`);
  }
  for (const k of ["all", "fresh_0_1", "1_3_only", "prefer_1_3_allow_3_5", "prefer_3_5", "prefer_5_plus"]) referenced.add(`exp.${k}`);
  for (const k of ["deepseek", "siliconflow", "zhipu", "qwen", "moonshot", "openai", "ollama", "commandcode", "custom"]) referenced.add(`llmpreset.${k}`);
  const stale = Object.keys(I18N_EN).filter((k) => !referenced.has(k));
  assert.deepEqual(stale, [], "I18N_EN has entries never referenced (typos or dead keys)");
});

test("7. index.html zh nodes always carry their zh source next to the key", () => {
  // For every data-i18n node the zh source text is inline in the element, so
  // the DOM snapshot mechanism can restore zh after switching to en and back.
  const nodeRe = /<(?:\w+)[^>]*data-i18n(?:-title|-aria|-placeholder|-html)?="([^"]+)"[^>]*>([^<]*)</g;
  let emptyCount = 0;
  for (const m of indexHtml.matchAll(nodeRe)) {
    if (!m[2].trim()) emptyCount++;
  }
  // empty snapshot text nodes are allowed only if translated via attrs, but the
  // simple data-i18n nodes must all carry visible zh source text.
  const simple = [...indexHtml.matchAll(/<(?:\w+)[^>]*\sdata-i18n="([^"]+)"[^>]*>([^<]*)</g)];
  for (const m of simple) {
    assert.ok(m[2].trim().length > 0, `data-i18n="${m[1]}" node has no zh source text inline`);
  }
});

test("8. ui_locale round-trip contract in /api/state payloads (both runtimes)", () => {
  // Rust payload builder
  const apiRs = fs.readFileSync(path.join(ROOT, "src-tauri/src/api.rs"), "utf8");
  assert.match(apiRs, /"ui_locale": ui_locale/);
  assert.match(apiRs, /"system_locale": system_locale/);
  assert.match(apiRs, /"resolved_locale": resolved_locale/);
  assert.match(apiRs, /normalize_ui_locale_pref/);
  // Node payload builder
  const server = fs.readFileSync(path.join(ROOT, "src/server.mjs"), "utf8");
  assert.match(server, /ui_locale: uiLocalePref/);
  assert.match(server, /system_locale: systemLocale/);
  assert.match(server, /resolved_locale: resolvedLocale/);
});
