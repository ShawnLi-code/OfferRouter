import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

process.env.TZ = "Asia/Shanghai";
const source = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const state = { commuteMaxMin: "all" };
const buttons = ["customer", "high", "salary"].map(quickSlice => ({
  dataset: {quickSlice}, classList: {toggle() {}}, setAttribute() {},
}));
const filters = new Function("state", "document", "t",
  source.slice(source.indexOf("function quickPreferences("), source.indexOf("els.btnResetListFilters?.addEventListener")) +
  source.slice(source.indexOf("function escapeRegExp("), source.indexOf("function highlightMatchHtml(")) +
  source.slice(source.indexOf("function matchesCreatedDate("), source.indexOf("function getJobsForTabKey(")) +
  "return {matchesCreatedDate, jobMatchesSecondaryFilters, syncQuickSliceUi};")(
    state, {querySelectorAll: () => buttons}, (_, zh) => zh);

test("按北京时间处理零点、滚动自然日和自定义闭区间", () => {
  const check = (stamp, dateMode) => filters.matchesCreatedDate(stamp, "2026-12-22",
    {dateMode, dateFrom:"2026-12-20", dateTo:"2026-12-21"});
  assert.ok(check("2026-12-21T16:00:00Z","today"));
  assert.ok(check("2026-12-21T15:59:59Z","yesterday"));
  assert.ok(check("2026-12-19T16:00:00Z","custom"));
  assert.ok(!check("2026-12-21T16:00:00Z","custom"));
  for (const n of [3,7,30]) {
    const start = Date.parse("2026-12-21T16:00:00Z") - (n-1)*86400000;
    assert.ok(check(new Date(start).toISOString(),String(n)));
    assert.ok(!check(new Date(start-1).toISOString(),String(n)));
  }
  assert.ok(!check("invalid","today"));
  assert.ok(check(null,"all"));
});

test("组合筛选匹配 JD 尾部、客户、地址，排除 BOSS 同名品牌", () => {
  Object.assign(state,{data:{settings:{quick_score_min:"83"}},dateMode:"today", quickCustomer:true, platformFilter:"boss",
    cityFilter:"甲城", quickHighScore:true, quickIdealSalary:true, searchScope:"all"});
  const j = {created_at:"2026-12-21T16:01:00Z",company_name:"甲公司",customer_brand:"乙公司",
    platform:"boss",city:"甲城",match_score:90,match:{salary_fit:{highlighted:true}},
    work_address:"丙街",customer_address:"丁路",jd_text:"岗".repeat(1100)+"末尾"};
  const match = patch => filters.jobMatchesSecondaryFilters({...j,...patch},"2026-12-22",["甲公司","乙公司","丙街","丁路","末尾"]);
  assert.ok(match({}));
  for (const patch of [{city:"乙城"},{match_score:70},{match:{}},{platform:"job51"},{created_at:"2026-12-20T00:00:00Z"}]) assert.ok(!match(patch));
  assert.ok(!filters.jobMatchesSecondaryFilters({...j,customer_brand:"甲公司"},"2026-12-22",[]));
});

test("新用户不显示个人快捷筛选，旧薪资区间沿用，隐藏后清除筛选", () => {
  const settings = {};
  Object.assign(state, {data:{settings}, dateMode:"all", platformFilter:"all", cityFilter:"all"});
  const visible = () => {
    filters.syncQuickSliceUi();
    return buttons.filter(b => !b.hidden).map(b => b.dataset.quickSlice);
  };
  assert.deepEqual(visible(), []);
  Object.assign(settings, {target_salary_min_k:"20", target_salary_max_k:"30"});
  assert.deepEqual(visible(), ["salary"]);
  Object.assign(settings, {quick_customer:"true", quick_score_min:"91"});
  assert.deepEqual(visible(), ["customer","high","salary"]);
  assert.equal(buttons[1].textContent, "高分 ≥91");
  state.quickHighScore = true;
  const match = j => filters.jobMatchesSecondaryFilters(j, "2026-12-22", []);
  assert.ok(match({match_score:91}));
  assert.ok(!match({match_score:90}));
  assert.ok(!match({match_score:99, ai_enriched:true, match:{ai_score:90}}));
  state.quickCustomer = state.quickIdealSalary = true;
  Object.assign(settings, {quick_customer:"false", quick_salary:"false", quick_score_min:"0"});
  assert.deepEqual(visible(), []);
  assert.ok(match({match_score:1}));
  settings.quick_salary = "auto";
  settings.target_salary_max_k = "10";
  for (const bad of ["-1","101","10.5","abc"]) {
    settings.quick_score_min = bad;
    assert.deepEqual(visible(), []);
  }
});
