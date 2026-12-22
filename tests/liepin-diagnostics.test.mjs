import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const script = readFileSync(new URL("../src-tauri/ego_scripts/scrape_liepin.js", import.meta.url), "utf8");
const noop = async () => {};

async function scrape(text, titles = []) {
  const cards = titles.map(title => typeof title === "object" ? title : ({
    getAttribute: () => "",
    querySelectorAll: () => [],
    querySelector: selector => ({
      innerText: selector.endsWith("-name-text") ? title : selector.endsWith("-comp-name") ? "虚构公司" : "",
    }),
  }));
  const page = {
    goto: noop, waitForSelector: noop, waitForTimeout: noop, waitForLoadState: noop,
    mouse: { wheel: noop }, evaluate: fn => fn(),
  };
  let result;
  await vm.runInNewContext("(async () => {" + script + "})()", {
    __ARGS__: { searchUrl: "https://example.invalid/", keyword: "样例" },
    location: { href: "https://example.invalid/" },
    document: {
      body: { innerText: text }, querySelector: () => null,
      querySelectorAll: selector => selector.includes(".search-job-card") ? cards :
        selector === ".company-other .label-box" ? ["注册地址：示例路9号", "职位地址：示例园区2号", "人数规模：1-49人"].map(innerText => ({innerText})) : [],
    },
    taskSpace: async () => ({ pages: async () => [page], finish: noop }),
    console: { error() {}, log(line) {
      if (line.startsWith("RESULT_JSON:")) result = JSON.parse(line.slice(12));
    }},
  });
  return result;
}

test("猎聘区分空提示、未识别页面与失效卡片", async () => {
  assert.equal((await scrape("暂无相关职位")).keywordStats[0].listStatus, "EMPTY");
  assert.equal((await scrape("加载中")).keywordStats[0].listStatus, "NO_CARDS_DETECTED");
  assert.equal((await scrape("暂无相关职位", [""])).keywordStats[0].listStatus, "PARSE_FAILED");
});

test("猎聘动态类名卡片按结构解析，忽略急聘和广告标记", async () => {
  const card = {
    getAttribute: key => key === "data-tlg-ext" ? encodeURIComponent('{"jobId":"12345678"}') : "",
    querySelector: () => null,
    querySelectorAll: () => [],
    children: ["测试工程师\n急聘\n10-15k", "3年以上\n本科", "虚构公司\n广州-天河区", "广告"].map(innerText => ({innerText})),
  };
  const { jobs: [job] } = await scrape("", [card]);
  assert.equal(job.job_title, "测试工程师");
  assert.equal(job.salary_range, "10-15k");
  assert.equal(job.work_address, "示例园区2号");
  assert.equal(job.scale, "1-49人");
  assert.equal(job.city, "广州 天河区");
  assert.equal(job.company_name, "虚构公司");
  assert.equal(job.education_req, "本科");
  assert.equal(job.experience_req, "3年以上");
  assert.equal(job.job_url, "https://www.liepin.com/job/1912345678.shtml");
  for (const getAttribute of [
    key => key === "data-tlg-ext" ? encodeURIComponent('{"jobId":"12345678","jobKind":"1"}') : "",
    key => key === "data-tlg-scm" ? "cid=1_12345678" : "",
  ]) {
    const hunter = (await scrape("", [{ ...card, getAttribute }])).jobs[0];
    assert.equal(hunter.job_url, "https://www.liepin.com/a/12345678.shtml");
    assert.notEqual(hunter.external_id, job.external_id);
  }
  assert.equal((await scrape("", [{ ...card, children: card.children.slice(0, 2) }])).keywordStats[0].listStatus, "PARSE_FAILED");
});

test("猎聘保留预筛和成功采集统计", async () => {
  const result = await scrape("", ["测试实习", "测试工程师"]);
  assert.deepEqual(result.stats, { scannedCards: 2, skippedExisting: 0, skippedPreFilter: 1 });
  assert.equal(result.keywordStats[0].collected, 1);
  assert.equal(result.jobs.length, 1);
});
