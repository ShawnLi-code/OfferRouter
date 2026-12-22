import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

process.env.TZ = "Asia/Shanghai";
const source = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const state = { commuteMaxMin: "all" };
const filters = new Function("state",
  source.slice(source.indexOf("function escapeRegExp("), source.indexOf("function highlightMatchHtml(")) +
  source.slice(source.indexOf("function matchesCreatedDate("), source.indexOf("function getJobsForTabKey(")) +
  "return {matchesCreatedDate, jobMatchesSecondaryFilters};")(state);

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
  Object.assign(state,{dateMode:"today", quickCustomer:true, platformFilter:"boss",
    cityFilter:"甲城", quickHighScore:true, quickIdealSalary:true, searchScope:"all"});
  const j = {created_at:"2026-12-21T16:01:00Z",company_name:"甲公司",customer_brand:"乙公司",
    platform:"boss",city:"甲城",match_score:90,match:{salary_fit:{highlighted:true}},
    work_address:"丙街",customer_address:"丁路",jd_text:"岗".repeat(1100)+"末尾"};
  const match = patch => filters.jobMatchesSecondaryFilters({...j,...patch},"2026-12-22",["甲公司","乙公司","丙街","丁路","末尾"]);
  assert.ok(match({}));
  for (const patch of [{city:"乙城"},{match_score:70},{match:{}},{platform:"job51"},{created_at:"2026-12-20T00:00:00Z"}]) assert.ok(!match(patch));
  assert.ok(!filters.jobMatchesSecondaryFilters({...j,customer_brand:"甲公司"},"2026-12-22",[]));
});
