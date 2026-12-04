import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// 完全隔离的空数据库目录，验证全新用户首次启动（零个人偏好绑定）
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "offerrouter-universal-test-"));
process.env.BOSS_ROUTER_DATA_DIR = tmpDir;
process.env.ROUTER_DB_PATH = path.join(tmpDir, "router.db");

const dbMod = await import("../src/db.mjs");
const { evaluateJobEligibility, matchResumeToJob } = await import("../src/matcher.mjs");
const { evaluateJobRisk } = await import("../src/scoring.mjs");
const { analyzeConversationAndSuggestReplies } = await import("../src/reply-advisor.mjs");
const { resolveEgoBrowserBinary } = await import("../src/ego-worker.mjs");
const { selectReleaseAssetForPlatform } = await import("../src/updater.mjs");
const { matchesSmartTag, parseSmartTags } = await import("../src/profiles.mjs");

test.after(() => {
  try { dbMod.db.close(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test("1. 新空库零个人硬编码默认值：general + balanced + 未完成引导 + 空城市/薪资门槛", () => {
  const s = dbMod.getSettings();
  assert.equal(s.onboarding_completed, "false");
  assert.equal(s.job_profile_preset, "general");
  assert.equal(s.company_risk_mode, "balanced");
  assert.equal(s.expected_cities, "[]");
  assert.equal(s.watchlist_keywords, "[]");
  assert.equal(s.filter_min_salary_k, "0");
  assert.equal(s.target_salary_min_k, "0");
  assert.equal(s.target_salary_max_k, "0");
  assert.equal(s.filter_exp_mode, "all");
  assert.equal(s.llm_base_url, "https://api.deepseek.com/v1");
  assert.equal(s.llm_model, "deepseek-chat");
  assert.equal(s.home_address, "");
  assert.equal(s.home_city, "");
});

test("2. 非测试岗位（前端 / 后端 / 产品 / 通用）正常放行且精准匹配、话术无 QA 偏见", () => {
  const feJob = {
    company_name: "星河云科技",
    job_title: "高级前端开发工程师 (React / TypeScript)",
    city: "上海",
    salary_range: "22-30K",
    experience_req: "3-5年",
    jd_text: "负责 B 端工作台研发，熟练掌握 TypeScript、React、Next.js、Vite 与性能优化。",
  };
  const feResume = {
    years_label: "4年经验",
    summary: "专注前端工程化与 React/TypeScript 架构搭建，主导首屏性能优化 45%。",
    skills: ["TypeScript", "React", "Next.js", "Vite", "性能优化"],
    experiences: [{ company: "示例云", role: "前端工程师", content: "使用 React 和 TypeScript 开发 SaaS 工作台" }],
    projects: [{ name: "低代码工作台", role: "前端负责人", content: "基于 Vite 与 React Hooks 实现可视化编排" }],
    education: [],
  };
  const feSettings = {
    job_profile_preset: "frontend",
    filter_exp_mode: "prefer_3_5",
    filter_min_salary_k: "15",
    target_salary_min_k: "20",
    target_salary_max_k: "35",
    expected_cities: JSON.stringify(["上海", "杭州"]),
  };

  const elig = evaluateJobEligibility(feJob, feSettings, feResume);
  assert.equal(elig.eligible, true);
  assert.equal(elig.filter_status, "PASS");

  const match = matchResumeToJob(feJob, feResume, feSettings);
  assert.ok(match.match_score >= 70, `expected >= 70, got ${match.match_score}`);
  assert.ok(!match.custom_greeting.includes("测试"), `greeting leaked QA bias: ${match.custom_greeting}`);
  assert.ok(!match.advice_summary.includes("测试"), `summary leaked QA bias: ${match.advice_summary}`);

  // 通用模式也应放行跨领域后端岗，不执行 QA 过滤
  const beJob = {
    company_name: "微光数科",
    job_title: "Golang 服务端开发工程师",
    city: "成都",
    salary_range: "18-26K",
    jd_text: "负责微服务高并发架构设计，熟悉 Go、Redis、Kafka、MySQL 与 Kubernetes。",
  };
  const beElig = evaluateJobEligibility(beJob, { job_profile_preset: "general", filter_min_salary_k: "0", filter_exp_mode: "all" });
  assert.equal(beElig.eligible, true);

  // 回复建议对非测试简历不出现测试话术
  const advice = analyzeConversationAndSuggestReplies({
    job: feJob,
    resume: feResume,
    messages: [{ sender: "HR", text: "你平时 React 性能优化做过哪些？" }],
    settings: feSettings,
  });
  assert.equal(advice.intent, "TECH_PROBE");
  for (const tpl of advice.templates) {
    assert.ok(!tpl.text.includes("测哪块"), `reply template leaked QA bias: ${tpl.text}`);
  }
});

test("3. 企业风控模式区分：balanced / big_tech / strict_bgcheck 与反诈黑名单全拦截", () => {
  const bigTechJob = {
    company_name: "某已上市云智科技有限公司",
    scale: "1000-9999人",
    financing: "已上市",
    recruiter_title: "HRBP",
    job_title: "后端开发工程师",
    jd_text: "负责分布式网关开发，大厂背景优先。",
  };
  const strictRes = evaluateJobRisk(bigTechJob, null, { riskMode: "strict_bgcheck" });
  const balRes = evaluateJobRisk(bigTechJob, null, { riskMode: "balanced" });
  const btRes = evaluateJobRisk(bigTechJob, null, { riskMode: "big_tech" });

  assert.equal(strictRes.zone, "RED");
  assert.equal(balRes.zone, "GREEN");
  assert.ok(btRes.risk_score <= balRes.risk_score);
  assert.equal(btRes.zone, "GREEN");

  // 培训贷与黑名单在所有模式下均须 SKIP 拦截
  const scamJob = { company_name: "某机构", job_title: "前端实训", jd_text: "零基础接受小白，收费培训推荐就业。" };
  assert.equal(evaluateJobRisk(scamJob, null, { riskMode: "balanced" }).zone, "SKIP");
  assert.equal(evaluateJobRisk(bigTechJob, null, { blacklisted: { company_name: "某已上市云智" }, riskMode: "big_tech" }).zone, "SKIP");
});

test("4. 自定义专题标签、自定义排除词、Ego 路径探测与三端 Release 资产匹配", () => {
  const tags = parseSmartTags("🏠 远程/居家: 远程, remote, 居家办公\n🤖 Agent实战: agent, rag");
  assert.equal(tags.length, 2);
  assert.equal(matchesSmartTag({ job_title: "远程 React 开发", jd_text: "支持 remote 办公" }, tags[0]), true);
  assert.equal(matchesSmartTag({ job_title: "Java 后端", jd_text: "驻场办公" }, tags[0]), false);

  const exclElig = evaluateJobEligibility(
    { company_name: "A公司", job_title: "产品经理（外派驻场）", jd_text: "负责 B端产品" },
    { job_profile_preset: "product", custom_exclude_keywords: "外派, 电销", filter_min_salary_k: "0", filter_exp_mode: "all" }
  );
  assert.equal(exclElig.eligible, false);
  assert.equal(exclElig.filter_category, "CUSTOM_EXCLUDED");

  const egoProbe = resolveEgoBrowserBinary();
  assert.equal(typeof egoProbe.bin, "string");
  assert.equal(typeof egoProbe.exists, "boolean");

  const sampleAssets = [
    { name: "OfferRouter_0.8.0_x64-setup.exe", browser_download_url: "https://github.com/a" },
    { name: "OfferRouter_0.8.0_aarch64.dmg", browser_download_url: "https://github.com/b" },
    { name: "OfferRouter_0.8.0_x64.dmg", browser_download_url: "https://github.com/c" },
    { name: "OfferRouter_0.8.0_amd64.AppImage", browser_download_url: "https://github.com/d" },
    { name: "OfferRouter_0.8.0_amd64.deb", browser_download_url: "https://github.com/e" },
  ];
  assert.equal(selectReleaseAssetForPlatform(sampleAssets, "win32", "x64").name, "OfferRouter_0.8.0_x64-setup.exe");
  assert.equal(selectReleaseAssetForPlatform(sampleAssets, "darwin", "arm64").name, "OfferRouter_0.8.0_aarch64.dmg");
  assert.equal(selectReleaseAssetForPlatform(sampleAssets, "darwin", "x64").name, "OfferRouter_0.8.0_x64.dmg");
  assert.equal(selectReleaseAssetForPlatform(sampleAssets, "linux", "x64").name, "OfferRouter_0.8.0_amd64.AppImage");
});
