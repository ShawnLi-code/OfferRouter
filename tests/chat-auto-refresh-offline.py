#!/usr/bin/env python3
"""Offline simulation for 沟通跟进页 BOSS 近实时增量刷新.

No real server, network, credentials, production DB, browser site, message send
or model call is used. All /api requests are fulfilled from an in-memory router.
"""
from __future__ import annotations

import json
import os
import posixpath
import sys
import time
import traceback
from datetime import datetime, timedelta, timezone
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
PUBLIC_DIR = (ROOT / "public").resolve()
HOST = "qa.local"
ORIGIN = f"http://{HOST}"
MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
}


def chrome_exe():
    p = Path("F:/AppCache/ms-playwright/chromium-1228/chrome-win64/chrome.exe")
    return str(p) if p.is_file() else None


def iso_at(minute=0):
    return "2026-12-24T10:%02d:00+08:00" % minute


def make_job(job_id, company, title, messages, unread=0, stage="CHATTING"):
    return {
        "id": job_id,
        "external_id": f"mock-{job_id}",
        "job_title": title,
        "company_name": company,
        "normalized_company": company,
        "city": "深圳",
        "salary_range": "20-25K",
        "recruiter_name": "HR",
        "recruiter_title": "招聘经理",
        "job_url": f"https://example.invalid/jobs/{job_id}",
        "source_profile_id": "Profile 1",
        "assigned_profile_id": "Profile 1",
        "platform": "boss",
        "status": "REPLIED",
        "filter_status": "PASS",
        "filter_reason": "",
        "matched_query": "测试",
        "match_score": 88,
        "risk_score": 12,
        "zone": "GREEN",
        "is_favorite": False,
        "blacklisted": False,
        "company_history": [],
        "notes": "",
        "chat_messages": messages,
        "boss_unread_count": unread,
        "boss_stage": stage,
        "platform_stage": "",
        "tailored_resume": {},
        "external_meta": {},
        "welfare_tags": [],
        "created_at": iso_at(1),
        "updated_at": iso_at(1),
        "last_synced_at": iso_at(1),
        "intel_json": {},
        "intel": {},
    }


def base_messages():
    ms = [
        {"sender": "ME", "time": "10:00", "text": "您好，我是候选人，想了解这个岗位。", "kind": "text"},
        {"sender": "HR", "time": "10:01", "text": "方便发一份简历吗？", "kind": "text"},
    ]
    for i in range(2, 12):
        ms.append({"sender": "ME" if i % 2 == 0 else "HR", "time": f"10:{i:02d}", "text": f"历史对话 {i}", "kind": "text"})
    ms.append({"sender": "HR", "time": "10:20", "text": "【初始】请确认面试时间", "kind": "text"})
    return ms


class Router:
    def __init__(self, *, enabled=True, active_hours="00:00-23:59", active_lock=None,
                 list_mode="ok", selected_mode="ok", delay_list=0.0):
        self.enabled = enabled
        self.active_hours = active_hours
        self.active_lock = active_lock
        self.list_mode = list_mode
        self.selected_mode = selected_mode
        self.delay_list = delay_list
        self.state = self._build_state(base_messages())
        self.calls = []
        self.list_count = 0
        self.selected_count = 0
        self.list_failures = 0
        self.external_requests = []
        self.unknown_requests = []
        self.advice_calls = []

    def _build_state(self, messages, last_sync=""):
        settings = {
            "ui_locale": "zh-CN",
            "search_city": "101280100",
            "watchlist_keywords": '["测试"]',
            "auto_ai_enrich_on_scrape": "false",
            "scrape_max_jobs": "5",
            "onboarding_completed": "true",
            "auto_check_update": "false",
            "daily_check_enabled": "false",
            "daily_check_time": "09:30",
            "home_address": "",
            "home_city": "",
            "quick_customer": "false",
            "quick_salary": "auto",
            "quick_score_min": "80",
            "target_salary_min_k": "0",
            "target_salary_max_k": "0",
            "expected_cities": "[]",
            "filter_exp_mode": "all",
            "filter_min_salary_k": "0",
            "llm_model": "offline-no-model",
            "llm_base_url": "https://llm.example.invalid/v1",
            "llm_api_key": "",
            "user_quick_greetings": "[]",
            "deliver_auto_send": "true",
            "deliver_send_image": "true",
            "reply_sync_enabled": "true" if self.enabled else "false",
            "reply_sync_interval_min": "15",
            "reply_sync_mode": "incremental",
            "reply_sync_active_hours": self.active_hours,
            "last_reply_sync_at": last_sync,
            "filter_exclude_intern": "true",
            "filter_exclude_off_domain": "true",
            "filter_exclude_remote": "false",
            "job_profile_preset": "general",
            "company_risk_mode": "balanced",
        }
        jobs = [
            make_job(105, "虚构科技", "测试工程师", messages, unread=1),
            make_job(106, "示例数据", "自动化测试", [
                {"sender": "ME", "time": "09:00", "text": "您好", "kind": "text"},
                {"sender": "HR", "time": "09:05", "text": "收到", "kind": "text"},
            ], unread=0, stage="CHATTING"),
        ]
        return {
            "version": "1.2.4-offline",
            "settings": settings,
            "llmConfigured": False,
            "defaultFollowupPrompt": "",
            "tracks": [{"track_key": "A", "profile_id": "Profile 1", "profile_name": "默认账号",
                        "daily_limit": 150, "today_delivered": 0, "breaker_active": False}],
            "platform_quotas": {},
            "browser_concurrency": 2,
            "resumes": [],
            "resume_image": {"exists": False},
            "jobs": jobs,
            "blacklist": [],
            "funnel": {},
            "patrol_runs": [],
            "scrape_telemetry": None,
            "logs": [],
            "platform_defs": [{"platform": "boss", "label": "Boss直聘", "short_label": "Boss"}],
            "platforms_status": [],
            "unnotified_events": [],
            "recentEvents": [],
            "activeLock": self.active_lock,
            "patrolRunning": False,
            "defaultWatchlist": ["测试"],
            "profile_presets": [],
            "city_options": [{"code": "101280100", "name": "深圳"}],
            "llm_presets": [],
            "risk_modes": [],
            "exp_modes": [],
            "smart_tags": [],
            "ui_locale": "zh-CN",
            "system_locale": "zh-CN",
            "resolved_locale": "zh-CN",
            "os_info": {"platform": "win32", "arch": "x64"},
        }

    def _json(self, route, payload, status=200):
        route.fulfill(status=status, content_type="application/json; charset=utf-8",
                      body=json.dumps(payload, ensure_ascii=False), headers={"Access-Control-Allow-Origin": "*"})

    def _messages_from_state(self):
        job = next(j for j in self.state["jobs"] if j["id"] == 105)
        return list(job.get("chat_messages") or [])

    def _set_messages(self, messages):
        for j in self.state["jobs"]:
            if j["id"] == 105:
                j["chat_messages"] = messages

    def handle(self, route, request):
        url = request.url
        if not url.startswith(ORIGIN + "/"):
            if url.startswith(ORIGIN):
                pass
            else:
                self.external_requests.append(url)
                return route.abort()
        parsed = url[len(ORIGIN):]
        path = parsed.split("?", 1)[0]
        method = request.method
        if path.startswith("/api/"):
            self._api(route, request, path, method)
        else:
            self._static(route, path)

    def _api(self, route, request, path, method):
        if path == "/api/events":
            route.fulfill(status=204, body="")
            return
        if path == "/api/state" and method == "GET":
            self._json(route, self.state)
            return
        if path == "/api/ego/profiles":
            self._json(route, {"profiles": [{"id": "Profile 1", "name": "默认账号", "isDefault": True}]})
            return
        if path == "/api/update/check":
            self._json(route, {"has_update": False, "current_version": self.state["version"]})
            return
        if path == "/api/deliveries/sync-boss" and method == "POST":
            body = json.loads(request.post_data or "{}")
            self.calls.append(("sync-boss", body, time.monotonic()))
            if self.delay_list:
                time.sleep(self.delay_list)
            self.list_count += 1
            if self.list_mode == "verify":
                payload = {"status": "VERIFICATION_REQUIRED", "taskSpaceId": 7,
                           "message": "离线模拟：需要人工安全验证", "chats": []}
                self._json(route, payload, status=202)
                return
            if self.list_mode == "fail":
                self.list_failures += 1
                if self.list_failures == 1:
                    self._json(route, {"error": "离线模拟同步失败"}, status=500)
                    return
            msgs = self._messages_from_state()
            if not any("【列表增量】" in str(m.get("text", "")) for m in msgs):
                msgs.append({"sender": "HR", "time": "10:21", "text": "【列表增量】新消息", "kind": "text"})
                self._set_messages(msgs)
            payload = {"ok": True, "status": "OK", "mode": body.get("mode", "incremental"),
                       "fetchedCount": 1, "syncedCount": 1, "updatedCount": 1, "newEventsCount": 1,
                       "state": self.state}
            self._json(route, payload)
            return
        if path.startswith("/api/jobs/") and path.endswith("/chat/sync") and method == "POST":
            job_id = int(path.split("/")[3])
            body = json.loads(request.post_data or "{}")
            self.calls.append((f"chat-sync:{job_id}", body, time.monotonic()))
            self.selected_count += 1
            if self.selected_mode == "verify":
                self._json(route, {"status": "VERIFICATION_REQUIRED", "taskSpaceId": 8,
                                   "message": "离线模拟：会话需要人工安全验证"}, status=202)
                return
            if self.selected_mode == "fail":
                self._json(route, {"error": "离线模拟会话同步失败"}, status=500)
                return
            msgs = self._messages_from_state() if job_id == 105 else []
            if job_id == 105 and not any("【会话新动态】" in str(m.get("text", "")) for m in msgs):
                msgs.append({"sender": "HR", "time": "10:22", "text": "【会话新动态】请明天到场面谈", "kind": "text"})
                self._set_messages(msgs)
            payload = {"ok": True, "contextComplete": True, "chatStatus": "OK", "message": "",
                       "messages": msgs, "canSendImage": False, "advice": None, "state": self.state}
            self._json(route, payload)
            return
        if path.startswith("/api/jobs/") and path.endswith("/chat/suggest"):
            self.advice_calls.append(path)
            self._json(route, {"error": "不应生成 AI 建议"}, status=500)
            return
        if path.startswith("/api/jobs/") and method == "GET":
            jid = path.rsplit("/", 1)[-1]
            job = next((j for j in self.state["jobs"] if str(j["id"]) == jid), None)
            self._json(route, job or {"error": "not found"}, status=200 if job else 404)
            return
        self.unknown_requests.append((method, path))
        self._json(route, {"ok": True})

    def _static(self, route, path):
        rel = path.lstrip("/") or "index.html"
        safe = posixpath.normpath("/" + rel).lstrip("/")
        candidate = (PUBLIC_DIR / safe).resolve()
        if not str(candidate).startswith(str(PUBLIC_DIR)) or not candidate.is_file():
            route.fulfill(status=404, body="not found")
            return
        route.fulfill(status=200, content_type=MIME.get(candidate.suffix.lower(), "application/octet-stream"),
                      body=candidate.read_bytes())

    def resets(self):
        self.calls.clear()
        self.list_count = 0
        self.selected_count = 0
        self.advice_calls.clear()


def launch(pw):
    exe = chrome_exe()
    args = ["--disable-background-networking", "--no-first-run"]
    if exe:
        return pw.chromium.launch(headless=True, executable_path=exe, args=args)
    return pw.chromium.launch(headless=True, args=args)


def wait_until(pred, timeout=6.0):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if pred():
            return True
        time.sleep(0.03)
    return pred()


def run_flow_preserve(browser):
    print("== Flow 1: 打开补齐/增量刷新/保护草稿选择滚动/不生成AI/无重复并发 ==")
    router = Router(enabled=True, active_hours="00:00-23:59", delay_list=0.25)
    context = browser.new_context(viewport={"width": 1440, "height": 900})
    page = context.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.route("**/*", router.handle)
    page.goto(ORIGIN + "/index.html", wait_until="domcontentloaded")
    page.wait_for_function("() => document.querySelector('#chat-review-shell') !== null")
    page.click('button[data-view="deliveries"]')
    page.wait_for_selector("#cr-thread-inner .cr-msg-row")
    # 打开后立即写草稿并滚动到非底部位置，随后模拟增量返回
    page.fill("#cr-reply-input", "我的草稿：先发简历，别动我")
    page.evaluate("""() => {
      const s = document.getElementById('cr-thread-scroll');
      s.scrollTop = 24;
      window.__crScrollBefore = s.scrollTop;
    }""")
    assert wait_until(lambda: router.list_count == 1 and router.selected_count == 1, 6), router.calls
    page.wait_for_timeout(350)
    state = page.evaluate("""() => ({
      draft: document.getElementById('cr-reply-input').value,
      selected: document.querySelector('.cr-conv-row[aria-selected="true"]')?.dataset.crSelect,
      text: document.getElementById('cr-thread-inner')?.innerText || '',
      scrollTop: document.getElementById('cr-thread-scroll')?.scrollTop,
      scrollBefore: window.__crScrollBefore,
      listSync: document.querySelector('#chat-review-shell') ? true : false,
    })""")
    assert state["draft"] == "我的草稿：先发简历，别动我", state
    assert state["selected"] == "105", state
    assert "【会话新动态】" in state["text"] and "【列表增量】" in state["text"], state["text"][-200:]
    assert abs((state["scrollTop"] or 0) - state["scrollBefore"]) <= 2, state
    assert router.list_count == 1 and router.selected_count == 1, router.calls
    list_body = next(c[1] for c in router.calls if c[0] == "sync-boss")
    chat_body = next(c[1] for c in router.calls if c[0] == "chat-sync:105")
    assert list_body.get("mode") == "incremental", list_body
    assert chat_body.get("skipAdvice") is True, chat_body
    assert not router.advice_calls, router.advice_calls
    assert not router.unknown_requests, router.unknown_requests
    assert not router.external_requests, router.external_requests
    assert not errors, errors
    print("   PASS: list+selected called once, drafts/selection/scroll preserved, skipAdvice=true, no AI call")
    context.close()


def pump(page):
    try:
        page.evaluate("() => 1")
    except Exception:
        pass


def wait_pump(page, pred, timeout=5.0):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if pred():
            return True
        pump(page)
        time.sleep(0.03)
    pump(page)
    return pred()


def run_flow_timer_backoff(browser):
    print("== Flow 2: 60-90s 定时、失败退避、验证退避、空闲/隐藏门控 ==")
    local_tz = datetime.now().astimezone().tzinfo
    fake_time = datetime(2026, 12, 24, 12, 0, 0, tzinfo=local_tz)
    # 2a timer + failure backoff
    router = Router(enabled=True, active_hours="00:00-23:59", list_mode="fail")
    context = browser.new_context(viewport={"width": 1440, "height": 900})
    page = context.new_page()
    page.clock.install(time=fake_time)
    page.route("**/*", router.handle)
    page.goto(ORIGIN + "/index.html", wait_until="domcontentloaded")
    page.evaluate("""() => {
      window.__stLog = [];
      const orig = window.setTimeout;
      window.setTimeout = function(fn, d, ...args) {
        const info = { d, at: Date.now() };
        window.__stLog.push(info);
        return orig.call(this, function() { info.fired = Date.now(); fn.apply(this, arguments); }, d, ...args);
      };
    }""")
    page.clock.run_for(50)
    page.click('button[data-view="deliveries"]')
    page.clock.run_for(10)
    assert wait_pump(page, lambda: router.list_count == 1, 4), router.calls
    assert wait_pump(page, lambda: any(t.get("d", 0) >= 100000 for t in page.evaluate("() => window.__stLog")), 4), "失败退避定时器未设置"
    # 首次失败 -> 退避至少 120s，不能按 60-90s 重试
    page.clock.run_for(100_000)
    pump(page)
    assert router.list_count == 1, f"失败后 100s 内不应重试: {router.calls}"
    # 退避到期后允许下一次（失败一次成功）
    page.clock.run_for(25_000)
    pump(page)
    assert wait_pump(page, lambda: router.list_count == 2, 4), router.calls
    assert wait_pump(page, lambda: router.selected_count == 1, 4), router.calls
    assert wait_pump(page, lambda: len(page.evaluate("() => window.__stLog")) >= 3, 4), page.evaluate("() => window.__stLog")
    time.sleep(0.15)
    pump(page)
    # 成功后下一轮在 60-90s 之间；59s 内不触发
    count_after_success = router.list_count
    page.clock.run_for(59_000)
    pump(page)
    assert router.list_count == count_after_success, "60s 前不应触发下一轮"
    # 推进到 90s 内必须触发
    fired = False
    for _ in range(4):
        page.clock.run_for(10_000)
        pump(page)
        if wait_pump(page, lambda: router.list_count > count_after_success, 0.4):
            fired = True
            break
    assert fired, f"60-90s 窗口内未触发下一轮: {router.calls} timers={page.evaluate('() => window.__stLog')}"
    context.close()

    # 2b verification backoff
    router = Router(enabled=True, active_hours="00:00-23:59", list_mode="verify")
    context = browser.new_context(viewport={"width": 1440, "height": 900})
    page = context.new_page()
    page.clock.install(time=fake_time)
    page.route("**/*", router.handle)
    page.goto(ORIGIN + "/index.html", wait_until="domcontentloaded")
    page.clock.run_for(50)
    page.click('button[data-view="deliveries"]')
    page.clock.run_for(10)
    assert wait_pump(page, lambda: router.list_count == 1, 4), router.calls
    time.sleep(0.15)
    pump(page)
    assert router.selected_count == 0, "列表验证后不应继续请求会话"
    page.clock.run_for(300_000)
    pump(page)
    assert router.list_count == 1, "验证后应长退避，不应在 5 分钟内重试"
    banner_visible = page.evaluate("() => !document.getElementById('verify-banner').hidden")
    assert banner_visible, "验证提示未显示"
    context.close()

    # 2c disabled / outside hours / busy gating
    for name, kwargs in [
        ("disabled", dict(enabled=False, active_hours="00:00-23:59")),
        ("outside-hours", dict(enabled=True, active_hours="14:00-15:00")),
        ("busy", dict(enabled=True, active_hours="00:00-23:59", active_lock={"busy": True, "label": "离线模拟任务"})),
    ]:
        router = Router(**kwargs)
        context = browser.new_context(viewport={"width": 1440, "height": 900})
        page = context.new_page()
        page.clock.install(time=fake_time)
        page.route("**/*", router.handle)
        page.goto(ORIGIN + "/index.html", wait_until="domcontentloaded")
        page.clock.run_for(50)
        page.click('button[data-view="deliveries"]')
        page.clock.run_for(10)
        pump(page)
        time.sleep(0.1)
        assert router.list_count == 0, f"{name} 不应发起同步: {router.calls}"
        page.clock.run_for(120_000)
        pump(page)
        time.sleep(0.1)
        assert router.list_count == 0, f"{name} 等待后仍不应同步: {router.calls}"
        if name == "busy":
            # 空闲后刷新状态并重新进入页面按需补齐
            router.active_lock = None
            router.state["activeLock"] = None
            router.resets()
            page.click('button[data-view="jobs"]')
            pump(page)
            page.click('#btn-refresh-jobs')
            time.sleep(0.1)
            pump(page)
            page.click('button[data-view="deliveries"]')
            page.clock.run_for(10)
            assert wait_pump(page, lambda: router.list_count == 1, 4), router.calls
        context.close()

    # 2d hidden page gating + visible catch-up
    router = Router(enabled=True, active_hours="00:00-23:59")
    context = browser.new_context(viewport={"width": 1440, "height": 900})
    page = context.new_page()
    page.clock.install(time=fake_time)
    page.route("**/*", router.handle)
    page.goto(ORIGIN + "/index.html", wait_until="domcontentloaded")
    page.clock.run_for(50)
    page.evaluate("""() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    }""")
    page.click('button[data-view="deliveries"]')
    page.clock.run_for(10)
    pump(page)
    time.sleep(0.1)
    assert router.list_count == 0, "隐藏页面不应发起同步"
    page.clock.run_for(120_000)
    pump(page)
    time.sleep(0.1)
    assert router.list_count == 0, "隐藏页面等待后仍不应同步"
    page.evaluate("""() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    }""")
    page.clock.run_for(10)
    assert wait_pump(page, lambda: router.list_count == 1, 4), "重新可见后应按需补齐"
    context.close()
    print("   PASS: interval in 60-90s, failure/verification backoff, gating works")


def main():
    failures = []
    with sync_playwright() as pw:
        browser = launch(pw)
        try:
            for fn in (run_flow_preserve, run_flow_timer_backoff):
                try:
                    fn(browser)
                except Exception:
                    failures.append(fn.__name__)
                    traceback.print_exc()
        finally:
            browser.close()
    if failures:
        print("FAILED: " + ", ".join(failures))
        return 1
    print("ALL OFFLINE CHECKS PASSED")
    return 0


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    raise SystemExit(main())
