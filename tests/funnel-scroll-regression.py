#!/usr/bin/env python3
"""Isolated offline regression for 巡检记录与转化分析 bottom clipping/scroll (#139).

No real server, no production DB, no network, no browser login. All API requests
are fulfilled in memory by the existing fictional mock router from
tests/ui-review-offline.py. Verifies real scrolling of:
  * the 巡检记录 page to the bottom date/keyword cockpit at 1519x960 and 1366x768
  * the date list to its last row
  * the keyword table to its last row
for both non-empty and empty-batch mock datasets. Saves screenshots + metrics.
"""

from __future__ import annotations

import copy
import importlib.util
import json
import sys
from datetime import datetime, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / ".tmp" / "funnel-scroll-139"

spec = importlib.util.spec_from_file_location("ui_review_offline", ROOT / "tests" / "ui-review-offline.py")
ui = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ui)

from playwright.sync_api import sync_playwright  # noqa: E402


def iso_at(day_offset: int, hour: int, minute: int, second: int = 0) -> str:
    base = datetime.now() + timedelta(days=day_offset)
    d = base.replace(hour=hour, minute=minute, second=second, microsecond=0)
    return d.astimezone().isoformat(timespec="seconds")


def configure_state(state: dict, empty: bool) -> None:
    now = datetime.now().astimezone()
    today = now.strftime("%Y-%m-%d")
    if empty:
        state["jobs"] = []
        state["patrol_runs"] = []
        state["scrape_telemetry"] = {
            "planned_quota": 0,
            "today_ran": False,
            "today_scanned": 0,
            "today_patrol_scanned": 0,
            "today_quota_filled": False,
            "today_new_count": 0,
            "today_new_kept": 0,
            "today_new_filtered": 0,
            "total_jobs": 0,
            "total_kept": 0,
            "total_filtered": 0,
            "salary_ideal_count": 0,
            "by_day": [],
            "by_keyword": [],
        }
        state["funnel"] = {
            "total_jobs": 0, "eligible_jobs": 0, "direct_apply": 0,
            "delivered": 0, "replied": 0, "interviews": 0, "drafts": 0,
            "by_platform": [],
        }
        return

    # 14 days and 18 keywords to force real internal overflow in both lists.
    keywords = [
        {"keyword": f"模拟关键词{i:02d}", "total": 6 + (i % 5), "kept": 4 + (i % 4), "filtered": 2}
        for i in range(1, 19)
    ]
    by_day = []
    for offset in range(14):
        d = (now - timedelta(days=offset)).strftime("%Y-%m-%d")
        day_keywords = [copy.deepcopy(k) for k in keywords[offset % 3:] + keywords[:offset % 3]]
        by_day.append({
            "run_date": d,
            "new_count": 18 + offset,
            "kept_count": 12 + offset,
            "filtered_count": 6,
            "keyword_count": len(day_keywords),
            "keywords_preview": [k["keyword"] for k in day_keywords[:3]],
            "keywords": day_keywords,
        })
    state["scrape_telemetry"] = {
        "planned_quota": 200,
        "today_ran": True,
        "today_scanned": 231,
        "today_patrol_scanned": 231,
        "today_quota_filled": True,
        "today_new_count": 128,
        "today_new_kept": 74,
        "today_new_filtered": 54,
        "total_jobs": 3416,
        "total_kept": 2006,
        "total_filtered": 1410,
        "salary_ideal_count": 740,
        "by_day": by_day,
        "by_keyword": keywords,
    }
    state["funnel"] = {
        "total_jobs": 3416, "eligible_jobs": 2006, "direct_apply": 418,
        "delivered": 413, "replied": 98, "interviews": 3, "drafts": 0,
        "by_platform": [
            {"platform": "boss", "delivered": 300, "replied": 80, "interviews": 3, "drafts": 0, "unread": 0, "reply_rate": 27},
            {"platform": "zhaopin", "delivered": 80, "replied": 12, "interviews": 0, "drafts": 0, "unread": 0, "reply_rate": 15},
            {"platform": "job51", "delivered": 33, "replied": 6, "interviews": 0, "drafts": 0, "unread": 0, "reply_rate": 18},
        ],
    }
    latest_start = (now - timedelta(minutes=3)).replace(microsecond=0).isoformat(timespec="seconds")
    latest_end = (now - timedelta(minutes=1)).replace(microsecond=0).isoformat(timespec="seconds")
    long_summary = (
        "上限 30 · 采集返回 2 · 过滤 1 · 保留 1 · 新增 0 · 更新已有 1 · 实际招呼 0 · "
        "零发送原因：本轮没有新插入岗位，跳过首招呼 · 实际浏览 23 · 跳过 已存 22 / 预筛 0 · "
        "提前停止原因：关键词「测试」连续命中 15 个已知岗位（阈值 15，浏览 23 张）"
    )
    runs = [{
        "id": 229,
        "run_date": today,
        "mode": "SINGLE",
        "profiles": ["Profile 1"],
        "keywords": ["测试"],
        "planned_quota": 30,
        "scanned_count": 2,
        "new_count": 0,
        "kept_count": 1,
        "filtered_count": 1,
        "status": "OK",
        "summary": long_summary,
        "details": [{
            "keyword": "测试", "kept": 1, "filtered": 1,
            "new_count": 0, "updated_count": 1,
            "early_stopped": True, "early_stop_scanned": 23,
            "early_stop_known_streak": 15, "early_stop_threshold": 15,
        }],
        "started_at": latest_start,
        "finished_at": latest_end,
    }]
    for offset in range(1, 5):
        runs.append({
            "id": 228 - offset,
            "run_date": (now - timedelta(days=offset % 2)).strftime("%Y-%m-%d"),
            "mode": "PATROL",
            "profiles": ["Profile 1"],
            "keywords": ["测试开发", "自动化测试", "AI测试"],
            "planned_quota": 60,
            "scanned_count": 24,
            "new_count": 5,
            "kept_count": 4,
            "filtered_count": 1,
            "status": "OK",
            "summary": "巡检 3 词 · 扫描 24 · 精选 4 · 过滤 1 · 新增 5 · 更新 19",
            "details": [
                {"keyword": "测试开发", "kept": 2},
                {"keyword": "自动化测试", "kept": 1},
                {"keyword": "AI测试", "kept": 1},
            ],
            "started_at": iso_at(-offset, 9 + offset, 5),
            "finished_at": iso_at(-offset, 9 + offset, 12),
        })
    # Also place a run on the oldest date so clicking the last date remains non-empty.
    oldest = now - timedelta(days=13)
    runs.append({
        "id": 220,
        "run_date": oldest.strftime("%Y-%m-%d"),
        "mode": "SINGLE",
        "profiles": ["Profile 1"],
        "keywords": ["测试"],
        "planned_quota": 30,
        "scanned_count": 2,
        "new_count": 0,
        "kept_count": 1,
        "filtered_count": 1,
        "status": "OK",
        "summary": long_summary,
        "details": [{
            "keyword": "测试", "kept": 1, "filtered": 1,
            "new_count": 0, "updated_count": 1,
            "early_stopped": True, "early_stop_scanned": 23,
            "early_stop_known_streak": 15, "early_stop_threshold": 15,
        }],
        "started_at": oldest.replace(hour=11, minute=17, second=0, microsecond=0).isoformat(timespec="seconds"),
        "finished_at": oldest.replace(hour=11, minute=18, second=0, microsecond=0).isoformat(timespec="seconds"),
    })
    state["patrol_runs"] = runs

    jobs = copy.deepcopy(state.get("jobs") or [])
    if jobs:
        # Put several rows inside the latest run window so the detail list is populated.
        base = now - timedelta(minutes=2)
        for i, job in enumerate(jobs[:5]):
            job["created_at"] = (base + timedelta(seconds=i * 5)).isoformat(timespec="seconds")
        state["jobs"] = jobs


def evaluate_metrics(page) -> dict:
    return page.evaluate(
        """() => {
          const view = document.getElementById('view-funnel');
          const panel = document.getElementById('funnel-panel-drill');
          const split = document.querySelector('.telemetry-split');
          const dayList = document.getElementById('telemetry-day-list');
          const kwWrap = document.querySelector('.telemetry-table-wrap');
          const lastDay = dayList ? dayList.querySelector('.day-item:last-child') : null;
          const rows = [...document.querySelectorAll('#keyword-stats-table tbody tr')];
          const lastRow = rows.length ? rows[rows.length - 1] : null;
          const rect = (el) => el ? el.getBoundingClientRect() : null;
          const inside = (el, parent) => {
            if (!el || !parent) return false;
            const a = rect(el), b = rect(parent);
            return a.top >= b.top - 1 && a.bottom <= b.bottom + 1 && a.height > 0;
          };
          const vr = rect(view), pr = rect(panel), sr = rect(split);
          return {
            viewport: { w: innerWidth, h: innerHeight },
            viewScrollTop: view ? view.scrollTop : -1,
            viewScrollHeight: view ? view.scrollHeight : -1,
            viewClientHeight: view ? view.clientHeight : -1,
            viewRect: vr, panelRect: pr, splitRect: sr,
            panelBottomWithinView: Boolean(pr && vr && pr.bottom <= vr.bottom + 1),
            panelBottomWithinViewport: Boolean(pr && pr.bottom <= innerHeight + 1),
            splitBottomWithinViewport: Boolean(sr && sr.bottom <= innerHeight + 1),
            dayList: dayList ? {
              scrollTop: dayList.scrollTop, scrollHeight: dayList.scrollHeight, clientHeight: dayList.clientHeight,
              count: dayList.querySelectorAll('.day-item').length,
              lastVisible: inside(lastDay, dayList), lastText: lastDay ? lastDay.innerText.slice(0, 80) : '',
            } : null,
            kwTable: kwWrap ? {
              scrollTop: kwWrap.scrollTop, scrollHeight: kwWrap.scrollHeight, clientHeight: kwWrap.clientHeight,
              rowCount: rows.length, lastVisible: inside(lastRow, kwWrap),
              lastText: lastRow ? lastRow.innerText.slice(0, 80) : '',
              emptyText: kwWrap.innerText.slice(0, 120),
            } : null,
            detailTitle: (document.getElementById('telemetry-detail-title')?.textContent || ''),
            prRootText: (document.getElementById('patrol-review-root')?.innerText || '').slice(0, 240),
          };
        }"""
    )


def run_case(pw, browser, width: int, height: int, empty: bool) -> dict:
    tag = f"{width}x{height}-{'empty' if empty else 'nonempty'}"
    router = ui.OfflineRouter()
    configure_state(router.state, empty)
    context = browser.new_context(
        viewport={"width": width, "height": height},
        device_scale_factor=1,
        locale="zh-CN",
        color_scheme="dark",
    )
    context.add_init_script("try { localStorage.setItem('offerrouter:theme', 'black-gold'); } catch (e) {}")
    page = context.new_page()
    errors: list[str] = []
    page.on("pageerror", lambda exc: errors.append(f"pageerror: {exc}"))
    page.on("console", lambda msg: errors.append(f"console.{msg.type}: {msg.text}") if msg.type == "error" else None)
    page.route("**/*", router.handle)
    failures: list[str] = []

    page.goto(f"{ui.ORIGIN}/", wait_until="domcontentloaded", timeout=15000)
    page.wait_for_function("() => !!document.querySelector('.nav-item') && document.body.innerText.length > 80", timeout=10000)
    page.locator('.nav-item[data-view="funnel"]').click()
    page.wait_for_selector("#view-funnel:not([hidden])", timeout=5000)
    page.wait_for_timeout(450)

    # Scroll the page pane to its bottom — this is what was clipped before #139 fix.
    page.eval_on_selector("#view-funnel", "el => { el.scrollTop = el.scrollHeight; }")
    page.wait_for_timeout(180)

    if not empty:
        # Click the last date item, then verify real scroll to its last row.
        day_count = page.locator("#telemetry-day-list .day-item").count()
        if day_count <= 0:
            failures.append("非空场景未渲染巡检日期列表")
        else:
            page.locator("#telemetry-day-list .day-item").last.click()
            page.wait_for_timeout(250)
        page.eval_on_selector("#telemetry-day-list", "el => { el.scrollTop = el.scrollHeight; }")
        page.eval_on_selector(".telemetry-table-wrap", "el => { el.scrollTop = el.scrollHeight; }")
        page.wait_for_timeout(180)
        metrics = evaluate_metrics(page)
        if not metrics["panelBottomWithinView"]:
            failures.append("底部巡检日期/关键词面板仍被父容器裁切")
        if not metrics["panelBottomWithinViewport"]:
            failures.append("滚动到页面底部后，底部面板仍超出视口")
        if not metrics["dayList"] or metrics["dayList"]["count"] < 10:
            failures.append("巡检日期列表数据不足，无法验证末行滚动")
        elif not metrics["dayList"]["lastVisible"]:
            failures.append("巡检日期列表无法滚动到末行")
        if not metrics["kwTable"] or metrics["kwTable"]["rowCount"] < 10:
            failures.append("当日搜索关键词表格数据不足，无法验证末行滚动")
        elif not metrics["kwTable"]["lastVisible"]:
            failures.append("当日搜索关键词列表无法滚动到末行")
        if "模拟关键词" not in (metrics["kwTable"] or {}).get("lastText", ""):
            failures.append("关键词表格末行未显示模拟关键词")
        oldest_date = (datetime.now() - timedelta(days=13)).strftime("%Y-%m-%d")
        if oldest_date not in metrics["detailTitle"] or "共 18 词" not in metrics["detailTitle"]:
            failures.append(f"详情标题未切到所选最后日期：{metrics['detailTitle']!r}")
        # Check batch summary/early-stop content and non-blank keyword render.
        body = page.locator("#patrol-review-root").inner_text()
        if "提前停止原因：关键词「测试」" not in body:
            failures.append("巡检记录摘要未保留提前停止原因/关键词")
        if "关键词「」" in body:
            failures.append("巡检记录摘要存在空白关键词")
    else:
        page.wait_for_timeout(150)
        metrics = evaluate_metrics(page)
        if not metrics["panelBottomWithinView"]:
            failures.append("空批次场景底部面板仍被裁切")
        if not metrics["panelBottomWithinViewport"]:
            failures.append("空批次场景滚动到底后底部面板不在视口内")
        body = page.locator("#view-funnel").inner_text()
        if "当前日期暂无巡检批次" not in body and "暂无按日抓取记录" not in body:
            failures.append("空批次场景未展示空态提示")
        if not metrics["kwTable"] or "暂无关键词记录" not in (metrics["kwTable"].get("emptyText") or ""):
            failures.append("空批次关键词表格未展示空态")
        if not metrics["dayList"] or metrics["dayList"]["count"] < 1:
            failures.append("空批次巡检日期列表未保留可滚动容器")

    # Scroll to the very bottom again for a stable evidence screenshot.
    page.eval_on_selector("#view-funnel", "el => { el.scrollTop = el.scrollHeight; }")
    if page.locator("#patrol-review-root .pr-job-list").count():
        page.eval_on_selector("#patrol-review-root .pr-job-list", "el => { el.scrollTop = el.scrollHeight; }")
    page.wait_for_timeout(150)
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    screenshot = OUT_DIR / f"funnel-scroll-{tag}.png"
    page.screenshot(path=str(screenshot), animations="disabled")
    if not screenshot.is_file() or screenshot.stat().st_size <= 0:
        failures.append("截图未生成")
    if errors:
        failures.append(f"浏览器错误: {errors[:3]}")
    if router.external_requests:
        failures.append(f"发生外部请求: {router.external_requests[:3]}")
    if router.mutating_api_calls:
        failures.append(f"发生写 API 调用: {router.mutating_api_calls[:3]}")
    result = {
        "tag": tag, "empty": empty,
        "screenshot": str(screenshot.relative_to(ROOT)).replace("\\", "/"),
        "failures": failures, "metrics": metrics,
        "external_requests": router.external_requests,
        "mutating_api_calls": router.mutating_api_calls,
    }
    context.close()
    return result


def main() -> int:
    failures: list[str] = []
    results: list[dict] = []
    with sync_playwright() as pw:
        browser = ui.launch_browser(pw)
        try:
            for width, height in ((1519, 960), (1366, 768)):
                for empty in (False, True):
                    res = run_case(pw, browser, width, height, empty)
                    results.append(res)
                    failures.extend(f"[{res['tag']}] {item}" for item in res["failures"])
        finally:
            browser.close()
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    evidence = OUT_DIR / "result.json"
    evidence.write_text(json.dumps({"passed": not failures, "failures": failures, "results": results}, ensure_ascii=False, indent=2), encoding="utf-8")
    for res in results:
        m = res["metrics"]
        print(f"{res['tag']}: {'PASS' if not res['failures'] else 'FAIL'} | scroll {m['viewScrollTop']}/{m['viewScrollHeight']} | "
              f"dates={m['dayList']['count'] if m['dayList'] else 0} lastVisible={m['dayList']['lastVisible'] if m['dayList'] else None} | "
              f"kwRows={m['kwTable']['rowCount'] if m['kwTable'] else 0} lastVisible={m['kwTable']['lastVisible'] if m['kwTable'] else None} | "
              f"shot={res['screenshot']}")
    if failures:
        print("\nFAILURES:")
        for item in failures:
            print(" -", item)
    print(f"\nEVIDENCE: {evidence.relative_to(ROOT)}")
    print("RESULT:", "PASS" if not failures else "FAIL")
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
