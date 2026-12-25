#!/usr/bin/env python3
"""Offline acceptance / visual-review check for the three core OfferRouter pages.

This script never starts the app server, never opens a real network connection,
never touches the production database and never sends any message / patrol /
model request.  Playwright intercepts every request:

* static files are served straight from ./public;
* /api/state and /api/jobs/:id are answered from an in-memory, entirely fictional
  mock dataset (jobs + JD, a patrol batch covering multiple jobs, and multi-turn
  two-sided conversations);
* every other host is aborted and reported.

It switches through the three pages (发现岗位 / 巡检记录 / 沟通跟进), verifies that
representative data actually rendered, and writes three screenshots to the
project temp directory (./.tmp/ui-review):

    discover.png   发现岗位（岗位列表 + 岗位/JD 详情）
    patrol.png     巡检记录（巡检批次 / 关键词产出）
    chat.png       沟通跟进（沟通台账；多轮双方消息另行校验）

Usage:
    python tests/ui-review-offline.py
"""

from __future__ import annotations

import json
import os
import posixpath
import re
import sys
import traceback
from datetime import datetime, timedelta
from pathlib import Path
from urllib.parse import unquote, urlsplit

from playwright.sync_api import Error as PlaywrightError
from playwright.sync_api import TimeoutError as PlaywrightTimeoutError
from playwright.sync_api import sync_playwright

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(__file__).resolve().parent.parent
PUBLIC_DIR = (ROOT / "public").resolve()
OUT_DIR = ROOT / ".tmp" / "ui-review"
HOST = "qa.local"
ORIGIN = f"http://{HOST}"
VIEWPORT = {"width": 1440, "height": 900}
CHROME_PATH = Path("F:/AppCache/ms-playwright/chromium-1228/chrome-win64/chrome.exe")
MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
}

# ---------------------------------------------------------------------------
# Fictional mock data (no real company / person / contact details)
# ---------------------------------------------------------------------------

KEYWORDS = [
    "软件测试工程师",
    "测试开发工程师",
    "自动化测试工程师",
    "AI应用测试工程师",
]

CHAT_JOB_ID = 105
CHAT_COMPANY = "星河云创科技有限公司"
CHAT_TITLE = "测试开发工程师（质量平台）"
CHAT_MESSAGES = [
    {"sender": "HR", "time": "09:50", "text": "您好，看了您的项目经历，想确认一下您是否做过接口自动化和 AI 评测？"},
    {"sender": "ME", "time": "09:55", "text": "您好，有的。我做过 Python + pytest 接口自动化，也搭建过 RAG 问答评测集和 badcase 归因流程。"},
    {"sender": "HR", "time": "10:02", "text": "方便发一份最新简历吗？我们业务负责人想先看一下。"},
    {"sender": "ME", "time": "10:05", "text": "可以的，稍后整理一份最新简历发您。"},
    {"sender": "HR", "time": "10:12", "text": "收到，麻烦重点标注一下自动化框架和 AI 评测相关项目。另外想确认一下您期望的薪资范围？"},
    {"sender": "ME", "time": "10:15", "text": "我的期望是 22K 左右，具体也看岗位职责和整体福利。"},
    {"sender": "HR", "time": "10:20", "text": "好的，这个区间在我们预算内。请问您目前是在广州吗？后续面试可以安排线上。"},
]

INTERVIEW_COMPANY = "云帆数字科技有限公司"
INTERVIEW_TITLE = "接口自动化测试工程师"
INTERVIEW_MESSAGES = [
    {"sender": "HR", "time": "11:00", "text": "您好，简历我们看过了，和岗位比较匹配。"},
    {"sender": "ME", "time": "11:05", "text": "谢谢您，方便了解一下团队目前的业务方向吗？"},
    {"sender": "HR", "time": "11:12", "text": "我们主要负责支付风控接口的质量保障，想约您明天下午线上面试，方便吗？"},
    {"sender": "ME", "time": "11:15", "text": "明天下午三点可以，感谢安排。"},
    {"sender": "HR", "time": "11:18", "text": "好的，面试邀请已发送，请查收。"},
]

DRAFT_COMPANY = "晨星信息技术有限公司"
DRAFT_TITLE = "测试工程师（初级/校招）"


def _date_at(day_offset: int = 0) -> str:
    return (datetime.now() + timedelta(days=day_offset)).strftime("%Y-%m-%d")


def _iso_at(day_offset: int, hour: int, minute: int) -> str:
    return f"{_date_at(day_offset)}T{hour:02d}:{minute:02d}:00"


def _advice_for(text: str, *, score: int, reason: str, matched: list[str], gaps: list[str], jd_kw: list[str]) -> dict:
    advice = "DIRECT_APPLY" if score >= 88 else "REVISE_FIRST"
    return {
        "apply_advice": advice,
        "advice_label": "推荐沟通" if advice == "DIRECT_APPLY" else "匹配良好",
        "score_scope": "analysis",
        "salary_fit": {"highlighted": True, "rank": 2, "label": "符合期望薪资"},
        "matched_keywords": matched,
        "ai_enriched": True,
        "rule_score": max(60, score - 4),
        "ai_score": score,
        "ai_verdict": "推荐沟通" if advice == "DIRECT_APPLY" else "匹配良好",
        "ai_match_reason": reason,
        "matched_points": matched,
        "gap_points": gaps,
        "ai_hits": matched,
        "ai_concerns": gaps,
        "eligibility": {"eligible": True, "exp_badge": "3-5年"},
        "ai_interview_questions": [
            f"请结合项目说明你在「{matched[0] if matched else '接口自动化'}」中的具体职责与产出。",
            "如果接口回归耗时较长，你会如何拆分优先级并定位不稳定用例？",
        ],
        "ai_probe_questions": ["是否独立搭建过 CI 回归流水线？", "是否做过大模型评测或 badcase 归因？"],
        "ai_model": "offline-review-model",
        "ai_elapsed_ms": 1200,
        "ai_updated_at": _iso_at(0, 9, 46),
        "ai_greeting_generated": True,
        "ai_greeting_model": "offline-review-model",
        "ai_greeting_updated_at": _iso_at(0, 9, 47),
        "ai_greeting_fact_guard": {"passed": True, "notes": []},
        "ai_rubric": {
            "core_responsibility": 35,
            "core_responsibility_max": 40,
            "skill_match": 31,
            "skill_match_max": 35,
            "business_seniority": 21,
            "business_seniority_max": 25,
        },
        "analysis_assessment": {
            "score": score,
            "rubric": {"core_responsibility": 35, "skill_match": 31, "business_seniority": 21},
            "deductions": [],
        },
        "all_assessment": {
            "score": max(70, score - 2),
            "rubric": {"core_responsibility": 34, "skill_match": 30, "business_seniority": 21},
            "deductions": [],
        },
        "text": text,
        "jd_kw": jd_kw,
    }


def _make_job(
    job_id: int,
    *,
    title: str,
    company: str,
    city: str,
    salary: str,
    score: int,
    platform: str = "boss",
    status: str = "NEW",
    filter_status: str = "PASS",
    matched_query: str = "",
    jd_text: str,
    jd_body: str | None = None,
    welfare: list[str] | None = None,
    created_minute: int = 41,
    is_favorite: bool = False,
    chat_messages: list[dict] | None = None,
    boss_stage: str = "",
    boss_unread_count: int = 0,
    platform_stage: str = "",
    image_delivery: str = "NONE",
    filter_reason: str = "",
    scale: str = "100-499人",
    experience_req: str = "3-5年",
    education_req: str = "本科",
    recruiter: str = "林招聘 · 招聘经理",
) -> dict:
    created_at = _iso_at(0, 9, created_minute)
    updated_at = _iso_at(0, 11, 20)
    matched = {
        101: ["Python", "pytest", "Playwright", "接口自动化", "RAG 评测"],
        102: ["Python", "接口自动化", "MySQL", "回归测试"],
        103: ["Python", "大模型评测", "RAG", "数据分析"],
        104: ["功能测试", "用例设计"],
        105: ["Python", "pytest", "Playwright", "质量平台"],
        106: ["Python", "接口自动化", "CI/CD"],
        107: ["功能测试", "测试用例"],
    }.get(job_id, ["软件测试"])
    gaps = ["性能压测经验可进一步补充"] if job_id != 104 else ["薪资低于期望"]
    advice = _advice_for(title, score=score, reason=f"模拟匹配摘要：{title} 的核心职责与候选人的自动化测试经历较契合。", matched=matched, gaps=gaps, jd_kw=matched)
    greeting = f"您好，我是陈屿，4 年软件测试经验，熟悉 Python / pytest 与 Playwright。看到贵司在招「{title}」，我的项目经历与岗位要求比较契合，想进一步了解团队业务方向，期待您的回复。"
    zone = "GREEN" if filter_status == "PASS" else "YELLOW"
    return {
        "id": job_id,
        "external_id": f"mock-job-{job_id}",
        "job_title": title,
        "company_name": company,
        "normalized_company": company,
        "scale": scale,
        "financing": "未融资" if job_id != 103 else "B轮",
        "industry": "企业软件与数据服务",
        "city": city,
        "area_district": "天河区" if city == "广州" else "南山区",
        "work_address": f"{city}市模拟大道 88 号 A 座",
        "recruiter_title": "招聘经理",
        "recruiter_name": recruiter,
        "recruiter_active": "本周活跃",
        "salary_range": salary,
        "experience_req": experience_req,
        "education_req": education_req,
        "jd_text": jd_text,
        "jd_body": jd_body if jd_body is not None else jd_text,
        "company_intro": f"{company}（虚构示例）主营企业软件与数据服务，团队规模约 {scale}。",
        "job_url": f"https://example.invalid/jobs/{job_id}",
        "source_profile_id": "Profile 1",
        "assigned_profile_id": "Profile 1",
        "parsed": {},
        "risk_score": 12 if zone == "GREEN" else 35,
        "zone": zone,
        "recommended_track": "常规直投",
        "manual_track": None,
        "evidence": [],
        "intel_summary": "模拟企业资料：公开信息未见明显风险。",
        "match_score": score,
        "match": advice,
        "tailored_resume": {"image_delivery": image_delivery},
        "matched_query": matched_query,
        "apply_advice": advice["apply_advice"],
        "filter_status": filter_status,
        "filter_reason": filter_reason,
        "customer_brand": "",
        "commute": {
            "status": "DONE",
            "effective_min": 28,
            "mode": "transit",
            "summary": "公交地铁 28 分",
            "tier_label": "通勤友好",
        },
        "custom_greeting": greeting,
        "status": status,
        "notes": "",
        "chat_messages": chat_messages or [],
        "boss_unread_count": boss_unread_count,
        "boss_stage": boss_stage,
        "is_favorite": is_favorite,
        "platform": platform,
        "platform_stage": platform_stage,
        "external_meta": {"welfare_tags": welfare or ["五险一金", "双休"]},
        "welfare_tags": welfare or ["五险一金", "双休"],
        "work_time_hint": "双休",
        "last_synced_at": updated_at,
        "created_at": created_at,
        "updated_at": updated_at,
        "intel_json": {},
        "intel": {
            "registered_name": company,
            "summary": "模拟企业资料：主营企业软件与数据服务，公开信息未见明显风险。",
            "risk": {"zone": zone},
            "credit": {"insured_count": 86, "established_year": 2018, "warnings": []},
            "reputation": {"negative_tags": [], "positive_tags": ["双休", "五险一金"]},
            "company_report": {
                "generated_by": "rule",
                "business": "企业软件与数据服务",
                "team_size": scale,
                "welfare": "五险一金、双休",
                "highlights": ["技术团队稳定", "模拟数据不含真实企业信息"],
                "red_flags": [],
                "sources": [],
            },
            "snippets": [],
        },
        "blacklisted": None,
        "company_history": [],
        "ai_enriched": True,
        "ai_verdict": advice["ai_verdict"],
        "ai_match_reason": advice["ai_match_reason"],
        "company_report_ready": False,
        "smart_tag_ids": [],
        "is_voice_outbound": False,
    }


def build_mock_state() -> dict:
    today = _date_at(0)
    yesterday = _date_at(-1)

    jobs = [
        _make_job(
            101,
            title="高级测试开发工程师（AI平台）",
            company="星海智联科技有限公司",
            city="广州",
            salary="24-32K·14薪",
            score=92,
            matched_query="测试开发工程师",
            is_favorite=True,
            welfare=["五险一金", "双休", "弹性工作"],
            jd_text=(
                "岗位职责：\n"
                "1. 负责 AI 平台接口自动化与回归体系建设，维护 pytest 测试套件；\n"
                "2. 搭建 CI 流水线并持续优化缺陷定位效率；\n"
                "3. 参与 RAG 问答评测集建设与 badcase 归因。\n"
                "任职要求：\n"
                "1. 本科及以上学历，3 年以上软件测试或测试开发经验；\n"
                "2. 熟悉 Python / pytest / Playwright，掌握 SQL 与 Linux 基础；\n"
                "3. 有接口自动化、性能测试或大模型评测经验优先。"
            ),
        ),
        _make_job(
            102,
            title="自动化测试工程师",
            company="云杉数据服务有限公司",
            city="广州",
            salary="18-24K",
            score=86,
            matched_query="自动化测试工程师",
            created_minute=42,
            welfare=["五险一金", "双休", "年度体检"],
            jd_text=(
                "岗位职责：\n"
                "1. 负责数据服务接口自动化测试与回归验证；\n"
                "2. 编写测试用例并跟踪缺陷闭环。\n"
                "任职要求：\n"
                "1. 熟悉 Python 与常见接口测试工具；\n"
                "2. 了解 MySQL 与 Linux 基础命令。"
            ),
        ),
        _make_job(
            103,
            title="AI应用测试工程师",
            company="极光互动网络科技有限公司",
            city="深圳",
            salary="20-28K",
            score=88,
            platform="zhaopin",
            matched_query="AI应用测试工程师",
            created_minute=43,
            scale="500-999人",
            welfare=["五险一金", "双休", "股票期权"],
            jd_text=(
                "岗位职责：\n"
                "1. 负责大模型应用评测集建设与自动化评测；\n"
                "2. 分析失败案例并输出评测报告。\n"
                "任职要求：\n"
                "1. 熟悉 Python、提示词工程与基础统计分析；\n"
                "2. 有 RAG 或 Agent 项目经验优先。"
            ),
        ),
        _make_job(
            104,
            title="软件测试工程师（功能方向）",
            company="青禾软件有限公司",
            city="广州",
            salary="12-18K",
            score=78,
            matched_query="软件测试工程师",
            created_minute=44,
            filter_status="FILTERED",
            filter_reason="薪资低于期望下限 18K",
            welfare=["五险一金"],
            jd_text=(
                "岗位职责：\n"
                "1. 负责业务系统功能测试与用例设计；\n"
                "2. 提交并跟踪缺陷。\n"
                "任职要求：\n"
                "1. 1 年以上功能测试经验；\n"
                "2. 工作细致，沟通顺畅。"
            ),
        ),
        _make_job(
            105,
            title=CHAT_TITLE,
            company=CHAT_COMPANY,
            city="广州",
            salary="22-30K",
            score=90,
            matched_query="测试开发工程师",
            status="REPLIED",
            created_minute=45,
            chat_messages=CHAT_MESSAGES,
            boss_stage="CHATTING",
            boss_unread_count=1,
            image_delivery="SENT",
            welfare=["五险一金", "双休", "弹性工作"],
            jd_text=(
                "岗位职责：\n"
                "1. 负责质量平台测试工具与接口自动化建设；\n"
                "2. 参与持续集成与测试环境治理。\n"
                "任职要求：\n"
                "1. 熟悉 Python / pytest / Playwright；\n"
                "2. 具备良好的沟通与问题定位能力。"
            ),
        ),
        _make_job(
            106,
            title=INTERVIEW_TITLE,
            company=INTERVIEW_COMPANY,
            city="广州",
            salary="20-26K",
            score=84,
            matched_query="自动化测试工程师",
            status="INTERVIEW",
            platform_stage="面试邀约",
            created_minute=46,
            chat_messages=INTERVIEW_MESSAGES,
            boss_stage="INTERVIEW",
            image_delivery="SENT",
            welfare=["五险一金", "双休"],
            jd_text=(
                "岗位职责：\n"
                "1. 负责支付风控相关接口自动化测试；\n"
                "2. 维护接口回归套件与质量看板。\n"
                "任职要求：\n"
                "1. 熟悉 Python 与接口测试框架；\n"
                "2. 了解 CI/CD 流程。"
            ),
        ),
        _make_job(
            107,
            title=DRAFT_TITLE,
            company=DRAFT_COMPANY,
            city="广州",
            salary="10-14K",
            score=72,
            platform="email163",
            status="DRAFT",
            matched_query="软件测试工程师",
            created_minute=47,
            experience_req="1-3年",
            welfare=["五险一金"],
            jd_text=(
                "岗位职责：\n"
                "1. 参与软件产品功能测试；\n"
                "2. 编写测试文档。\n"
                "任职要求：\n"
                "1. 计算机相关专业；\n"
                "2. 有测试实习经验优先。"
            ),
        ),
    ]

    logs = [
        {
            "id": 504,
            "job_id": 106,
            "company_name": INTERVIEW_COMPANY,
            "normalized_company": INTERVIEW_COMPANY,
            "track_key": "A",
            "profile_id": "Profile 1",
            "action": "PLATFORM_SYNC",
            "greeting_text": "",
            "status": "DELIVERED",
            "detail": "Boss 面试邀约已同步",
            "job_title": INTERVIEW_TITLE,
            "text_sent": True,
            "image_sent": True,
            "image_status": "SENT",
            "platform": "boss",
            "proof": {},
            "created_at": _iso_at(0, 11, 20),
        },
        {
            "id": 505,
            "job_id": 105,
            "company_name": CHAT_COMPANY,
            "normalized_company": CHAT_COMPANY,
            "track_key": "A",
            "profile_id": "Profile 1",
            "action": "FOLLOWUP_REPLY",
            "greeting_text": "我的期望是 22K 左右，具体也看岗位职责和整体福利。",
            "status": "DELIVERED",
            "detail": "已回复 HR：期望薪资 22K",
            "job_title": CHAT_TITLE,
            "text_sent": True,
            "image_sent": False,
            "image_status": "NONE",
            "platform": "boss",
            "proof": {},
            "created_at": _iso_at(0, 10, 15),
        },
        {
            "id": 503,
            "job_id": 107,
            "company_name": DRAFT_COMPANY,
            "normalized_company": DRAFT_COMPANY,
            "track_key": "A",
            "profile_id": "Profile 1",
            "action": "EMAIL_DRAFT_IMPORT",
            "greeting_text": "邮件主题：应聘测试工程师（初级/校招）—陈屿",
            "status": "DRAFT",
            "detail": "邮件草稿待发送",
            "job_title": DRAFT_TITLE,
            "text_sent": False,
            "image_sent": False,
            "image_status": "NONE",
            "platform": "email163",
            "proof": {},
            "created_at": _iso_at(0, 9, 54),
        },
        {
            "id": 501,
            "job_id": 105,
            "company_name": CHAT_COMPANY,
            "normalized_company": CHAT_COMPANY,
            "track_key": "A",
            "profile_id": "Profile 1",
            "action": "AUTO_SEND",
            "greeting_text": "您好，我是陈屿，4 年软件测试经验，看到贵司在招测试开发工程师。",
            "status": "DELIVERED",
            "detail": "Boss 打招呼已发送（文字+图片）",
            "job_title": CHAT_TITLE,
            "text_sent": True,
            "image_sent": True,
            "image_status": "SENT",
            "platform": "boss",
            "proof": {},
            "created_at": _iso_at(0, 9, 52),
        },
        {
            "id": 502,
            "job_id": 106,
            "company_name": INTERVIEW_COMPANY,
            "normalized_company": INTERVIEW_COMPANY,
            "track_key": "A",
            "profile_id": "Profile 1",
            "action": "AUTO_SEND",
            "greeting_text": "您好，我是陈屿，4 年软件测试经验，看到贵司在招接口自动化测试工程师。",
            "status": "DELIVERED",
            "detail": "Boss 打招呼已发送（文字+图片）",
            "job_title": INTERVIEW_TITLE,
            "text_sent": True,
            "image_sent": True,
            "image_status": "SENT",
            "platform": "boss",
            "proof": {},
            "created_at": _iso_at(0, 9, 53),
        },
    ]

    by_keyword = [
        {"keyword": "测试开发工程师", "total": 2, "kept": 2, "filtered": 0},
        {"keyword": "自动化测试工程师", "total": 2, "kept": 2, "filtered": 0},
        {"keyword": "AI应用测试工程师", "total": 1, "kept": 1, "filtered": 0},
        {"keyword": "软件测试工程师", "total": 2, "kept": 1, "filtered": 1},
    ]
    by_day = [
        {
            "run_date": today,
            "new_count": 7,
            "kept_count": 6,
            "filtered_count": 1,
            "keyword_count": 4,
            "keywords_preview": ["测试开发工程师", "自动化测试工程师", "AI应用测试工程师"],
            "keywords": by_keyword,
        }
    ]

    patrol_runs = [
        {
            "id": 301,
            "run_date": today,
            "mode": "PATROL",
            "profiles": ["Profile 1"],
            "keywords": KEYWORDS,
            "planned_quota": 20,
            "scanned_count": 18,
            "new_count": 7,
            "kept_count": 6,
            "filtered_count": 1,
            "status": "OK",
            "summary": "巡检 4 词 · 扫描 18 · 精选 6 · 过滤 1",
            "details": [
                {"keyword": "软件测试工程师", "kept": 1},
                {"keyword": "测试开发工程师", "kept": 2},
                {"keyword": "自动化测试工程师", "kept": 2},
                {"keyword": "AI应用测试工程师", "kept": 1},
            ],
            "started_at": _iso_at(0, 9, 40),
            "finished_at": _iso_at(0, 9, 52),
        },
        {
            "id": 302,
            "run_date": yesterday,
            "mode": "SINGLE",
            "profiles": ["Profile 1"],
            "keywords": ["测试开发工程师"],
            "planned_quota": 5,
            "scanned_count": 5,
            "new_count": 2,
            "kept_count": 2,
            "filtered_count": 0,
            "status": "OK",
            "summary": "单词快采 1 词 · 扫描 5 · 精选 2 · 过滤 0",
            "details": [{"keyword": "测试开发工程师", "kept": 2}],
            "started_at": _iso_at(-1, 15, 5),
            "finished_at": _iso_at(-1, 15, 8),
        },
    ]

    platforms_status = [
        {"platform": "boss", "status": "OK", "last_ok_at": _iso_at(0, 11, 30), "breaker_active": False},
        {"platform": "zhaopin", "status": "OK", "last_ok_at": _iso_at(0, 11, 10), "breaker_active": False},
        {"platform": "job51", "status": "PENDING", "last_ok_at": "", "breaker_active": False},
    ]

    settings = {
        "ui_locale": "zh-CN",
        "search_city": "101280100",
        "search_city_name": "广州",
        "watchlist_keywords": json.dumps(KEYWORDS, ensure_ascii=False),
        "auto_ai_enrich_on_scrape": "false",
        "min_hr_active": "week",
        "scrape_max_jobs": "5",
        "onboarding_completed": "true",
        "auto_check_update": "false",
        "daily_check_enabled": "false",
        "daily_check_time": "09:30",
        "home_address": "模拟路 1 号",
        "home_city": "广州",
        "quick_customer": "false",
        "quick_salary": "auto",
        "quick_score_min": "80",
        "target_salary_min_k": "18",
        "target_salary_max_k": "28",
        "expected_cities": json.dumps(["广州", "深圳"], ensure_ascii=False),
        "filter_exp_mode": "all",
        "filter_min_salary_k": "0",
        "last_daily_check_date": today,
        "llm_model": "offline-review-model",
        "llm_base_url": "https://llm.example.invalid/v1",
        "llm_api_key": "",
        "user_quick_greetings": json.dumps(
            ["您好，我可以先发一份简历供您参考。", "方便的话想了解一下团队目前的业务方向。"],
            ensure_ascii=False,
        ),
        "deliver_auto_send": "true",
        "deliver_send_image": "true",
        "reply_sync_enabled": "false",
        "reply_sync_interval_min": "15",
        "reply_sync_mode": "incremental",
        "reply_sync_active_hours": "09:00-21:30",
        "filter_exclude_intern": "true",
        "filter_exclude_off_domain": "true",
        "filter_exclude_remote": "false",
        "job_profile_preset": "general",
        "company_risk_mode": "balanced",
    }

    platform_defs = [
        {"platform": "boss", "label": "Boss直聘", "short_label": "Boss"},
        {"platform": "zhaopin", "label": "智联招聘", "short_label": "智联"},
        {"platform": "job51", "label": "前程无忧", "short_label": "51job"},
        {"platform": "nowcoder", "label": "牛客网", "short_label": "牛客"},
        {"platform": "liepin", "label": "猎聘", "short_label": "猎聘"},
        {"platform": "official", "label": "官网", "short_label": "官网"},
        {"platform": "email163", "label": "163邮箱", "short_label": "163邮箱"},
    ]

    by_platform = []
    for pdef in platform_defs:
        pk = pdef["platform"]
        sub = [j for j in jobs if j["platform"] == pk]
        delivered = sum(1 for j in sub if j["status"] in ("DELIVERED", "CONTACTED", "REPLIED", "INTERVIEW", "REJECTED"))
        replied = sum(1 for j in sub if j["status"] in ("REPLIED", "INTERVIEW"))
        interviews = sum(1 for j in sub if j["status"] == "INTERVIEW")
        drafts = sum(1 for j in sub if j["status"] == "DRAFT")
        unread = sum(1 for j in sub if j.get("boss_unread_count", 0) > 0)
        by_platform.append(
            {
                "platform": pk,
                "label": pdef["label"],
                "short_label": pdef["short_label"],
                "total": len(sub),
                "drafts": drafts,
                "prepared_or_sent": delivered + drafts,
                "delivered": delivered,
                "replied": replied,
                "interviews": interviews,
                "unread": unread,
                "reply_rate": round(replied / delivered * 100) if delivered else 0,
                "interview_rate": round(interviews / delivered * 100) if delivered else 0,
            }
        )

    funnel = {
        "A": {
            "total": len(jobs),
            "drafts": 1,
            "prepared_or_sent": 3,
            "delivered": 2,
            "replied": 2,
            "interviews": 1,
            "unread": 1,
            "reply_rate": 100,
            "interview_rate": 50,
        },
        "by_platform": by_platform,
        "eligible_jobs": 6,
        "filtered_out": 1,
        "direct_apply": 4,
        "revise_first": 3,
        "low_fit": 0,
        "delivered": 2,
        "replied": 2,
        "interviews": 1,
        "drafts": 1,
        "skipped": 0,
        "total_jobs": len(jobs),
        "kept_new": 3,
        "favorites": 1,
        "voice_count": 0,
        "city_counts": [{"city": "广州", "count": 5}, {"city": "深圳", "count": 1}],
        "scoped_city_total": 6,
    }

    scrape_telemetry = {
        "today_date": today,
        "planned_quota": 20,
        "max_per_keyword": 5,
        "keyword_count": 4,
        "profiles_count": 1,
        "today_ran": True,
        "today_scanned": 18,
        "today_patrol_scanned": 18,
        "today_quota_filled": False,
        "today_new_count": 7,
        "today_new_kept": 6,
        "today_new_filtered": 1,
        "total_jobs": 7,
        "total_kept": 6,
        "total_filtered": 1,
        "salary_ideal_count": 5,
        "by_day": by_day,
        "by_keyword": by_keyword,
    }

    return {
        "version": "1.2.4-offline-review",
        "settings": settings,
        "llmConfigured": True,
        "defaultFollowupPrompt": "",
        "tracks": [
            {
                "track_key": "A",
                "profile_id": "Profile 1",
                "profile_name": "主力账号",
                "daily_limit": 150,
                "today_delivered": 2,
                "breaker_active": False,
            }
        ],
        "platform_quotas": {
            "boss": {"used": 2, "limit": 150, "maxSafe": 150},
            "zhaopin": {"used": 0, "limit": 50, "maxSafe": 100},
            "job51": {"used": 0, "limit": 40, "maxSafe": 80},
            "nowcoder": {"used": 0, "limit": 30, "maxSafe": 60},
            "liepin": {"used": 0, "limit": 40, "maxSafe": 80},
            "official": {"used": 0, "limit": 0, "maxSafe": 0},
            "email163": {"used": 0, "limit": 0, "maxSafe": 0},
        },
        "browser_concurrency": 2,
        "resumes": [],
        "resume_image": {"exists": False},
        "jobs": jobs,
        "blacklist": [],
        "funnel": funnel,
        "patrol_runs": patrol_runs,
        "scrape_telemetry": scrape_telemetry,
        "logs": logs,
        "platform_defs": platform_defs,
        "platforms_status": platforms_status,
        "unnotified_events": [],
        "recentEvents": [],
        "activeLock": None,
        "patrolRunning": False,
        "defaultWatchlist": KEYWORDS,
        "profile_presets": [],
        "city_options": [
            {"code": "100010000", "name": "全国"},
            {"code": "101010100", "name": "北京"},
            {"code": "101020100", "name": "上海"},
            {"code": "101280100", "name": "广州"},
            {"code": "101280600", "name": "深圳"},
            {"code": "101210100", "name": "杭州"},
        ],
        "llm_presets": [],
        "risk_modes": [],
        "exp_modes": [],
        "smart_tags": [],
        "ui_locale": "zh-CN",
        "system_locale": "zh-CN",
        "resolved_locale": "zh-CN",
        "os_info": {"platform": "win32", "arch": "x64"},
    }


def mock_advice(job_id: int) -> dict:
    return {
        "advice": {
            "intent_label": "HR 想确认到岗城市与面试安排",
            "strategy_tip": "先回应 HR 关心的地点与时间，再补充可沟通的时段；不要虚构未提供的经历。",
            "templates": [
                {
                    "label": "礼貌确认",
                    "tag": "推荐",
                    "text": "好的，感谢您的安排。我目前在广州，明天下午三点线上沟通方便，期待进一步交流。",
                },
                {
                    "label": "补充薪资预期",
                    "tag": "备选",
                    "text": "谢谢您，薪资和地点我都可以接受，明天下午的时间也方便，期待面试。",
                },
            ],
            "used_llm": False,
            "based_on_hr_msg": "好的，这个区间在我们预算内。请问您目前是在广州吗？后续面试可以安排线上。",
            "generated_at": _iso_at(0, 11, 35),
            "job_id": job_id,
        }
    }


# ---------------------------------------------------------------------------
# Offline router
# ---------------------------------------------------------------------------


class OfflineRouter:
    """Routes qa.local to ./public + in-memory APIs; aborts everything else."""

    def __init__(self) -> None:
        self.state = build_mock_state()
        self.jobs_by_id = {str(j["id"]): j for j in self.state["jobs"]}
        self.requests: list[tuple[str, str]] = []
        self.external_requests: list[str] = []
        self.mutating_api_calls: list[str] = []
        self.suggestion_calls: list[str] = []
        self.blocked_paths: list[str] = []
        self.missing_static: list[str] = []
        self.api_errors: list[str] = []
        self.unknown_get_api: list[str] = []

    def handle(self, route, request) -> None:
        try:
            parsed = urlsplit(request.url)
            if parsed.scheme not in ("http", "https"):
                route.abort()
                return
            if parsed.hostname != HOST:
                self.external_requests.append(request.url)
                route.abort()
                return

            path = unquote(parsed.path or "/")
            method = request.method.upper()
            self.requests.append((method, path))

            if path.startswith("/api/"):
                self._handle_api(route, request, path, method)
            else:
                self._serve_static(route, path)
        except Exception as exc:  # keep routing failures visible in the report
            self.blocked_paths.append(f"{request.url}: {exc}")
            try:
                route.abort()
            except Exception:
                pass

    def _json(self, route, payload, status: int = 200) -> None:
        route.fulfill(
            status=status,
            headers={"Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store"},
            body=json.dumps(payload, ensure_ascii=False),
        )

    def _handle_api(self, route, request, path: str, method: str) -> None:
        if path == "/api/events":
            # 204 tells EventSource to stop reconnecting.
            route.fulfill(status=204, body="")
            return

        if path == "/api/state" and method == "GET":
            self._json(route, self.state)
            return

        if path == "/api/ego/profiles" and method == "GET":
            self._json(route, {"profiles": [{"id": "Profile 1", "name": "主力账号", "isDefault": True}]})
            return

        if path == "/api/update/check" and method == "GET":
            self._json(route, {"has_update": False, "current_version": self.state["version"]})
            return

        m_job = re.fullmatch(r"/api/jobs/(\d+)", path)
        if m_job and method == "GET":
            job = self.jobs_by_id.get(m_job.group(1))
            if job is None:
                self.api_errors.append(f"GET {path} -> 404")
                self._json(route, {"error": "not found"}, status=404)
            else:
                self._json(route, job)
            return

        m_suggest = re.fullmatch(r"/api/jobs/(\d+)/chat/suggest", path)
        if m_suggest and method == "POST":
            # Read-only mock suggestion: no model call, no message send, no DB write.
            self.suggestion_calls.append(path)
            self._json(route, mock_advice(int(m_suggest.group(1))))
            return

        if method not in ("GET", "HEAD"):
            self.mutating_api_calls.append(f"{method} {path}")
        elif path not in ("/api/preflight",):
            self.unknown_get_api.append(path)

        # Unknown API calls are answered locally with a harmless payload.
        self._json(route, {"ok": True})

    def _serve_static(self, route, path: str) -> None:
        rel = path.lstrip("/") or "index.html"
        safe_rel = posixpath.normpath("/" + rel).lstrip("/")
        candidate = (PUBLIC_DIR / safe_rel).resolve()
        try:
            candidate.relative_to(PUBLIC_DIR)
        except ValueError:
            route.fulfill(status=403, content_type="text/plain; charset=utf-8", body="Forbidden")
            return

        if candidate.is_dir():
            candidate = candidate / "index.html"
        if not candidate.is_file():
            self.missing_static.append(path)
            route.fulfill(status=404, content_type="text/plain; charset=utf-8", body="Not found")
            return

        content_type = MIME_TYPES.get(candidate.suffix.lower(), "application/octet-stream")
        route.fulfill(
            status=200,
            headers={"Content-Type": content_type, "Cache-Control": "no-store"},
            body=candidate.read_bytes(),
        )


# ---------------------------------------------------------------------------
# Page specs / Playwright helpers
# ---------------------------------------------------------------------------

PAGES = [
    {
        "key": "discover",
        "label": "发现岗位",
        "labels": ["发现岗位"],
        "nav_selectors": [
            '.nav-item[data-view="jobs"]',
            '.nav-item[data-nav="discover"]',
            '[data-view="discover"]',
            'a[href="#discover"]',
        ],
        "pane_tokens": ["jobs", "discover"],
    },
    {
        "key": "patrol",
        "label": "巡检记录",
        "labels": ["巡检记录"],
        "nav_selectors": [
            '.nav-item[data-view="funnel"]',
            '.nav-item[data-nav="patrol"]',
            '[data-view="patrol"]',
            'a[href="#patrol"]',
        ],
        "pane_tokens": ["funnel", "patrol"],
    },
    {
        "key": "chat",
        "label": "沟通跟进",
        "labels": ["沟通跟进"],
        "nav_selectors": [
            '.nav-item[data-view="deliveries"]',
            '.nav-item[data-nav="chat"]',
            '[data-view="chat"]',
            'a[href="#chat"]',
        ],
        "pane_tokens": ["deliveries", "chat", "comm"],
    },
]

VISIBLE_PANE_JS = r"""
() => {
  const panes = [...document.querySelectorAll('section.view-pane, section.view, [id^="view-"]')];
  const visible = panes.filter((el) => {
    if (el.hidden) return false;
    const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  });
  const el = visible.find((x) => x.id && x.id.startsWith('view-')) || visible[0];
  if (!el) return { id: '', heading: '', text: '', textLength: 0 };
  const headingEl = el.querySelector('h1, h2');
  const text = el.innerText || '';
  return {
    id: el.id || '',
    heading: (headingEl?.innerText || '').trim(),
    text,
    textLength: text.trim().length,
  };
}
"""


def find_chromium_executable() -> str | None:
    if CHROME_PATH.is_file():
        return str(CHROME_PATH)
    roots: list[Path] = []
    env_root = os.environ.get("PLAYWRIGHT_BROWSERS_PATH", "")
    if env_root and env_root != "0":
        roots.append(Path(env_root))
    local_app_data = os.environ.get("LOCALAPPDATA")
    if local_app_data:
        roots.append(Path(local_app_data) / "ms-playwright")
    roots.extend(
        [
            Path("F:/AppCache/ms-playwright"),
            Path.home() / "AppData" / "Local" / "ms-playwright",
            Path.home() / ".cache" / "ms-playwright",
            Path.home() / "Library" / "Caches" / "ms-playwright",
        ]
    )
    candidates: list[tuple[int, str]] = []
    rels = (
        "chrome-win64/chrome.exe",
        "chrome-win/chrome.exe",
        "chrome-linux64/chrome",
        "chrome-linux/chrome",
        "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    )
    seen: set[Path] = set()
    for root in roots:
        try:
            root = root.resolve()
        except OSError:
            continue
        if root in seen or not root.is_dir():
            continue
        seen.add(root)
        for folder in root.glob("chromium-*"):
            match = re.search(r"-(\d+)$", folder.name)
            revision = int(match.group(1)) if match else 0
            for rel in rels:
                exe = folder / rel
                if exe.is_file():
                    candidates.append((revision, str(exe)))
    if not candidates:
        return None
    candidates.sort(reverse=True)
    return candidates[0][1]


def launch_browser(pw):
    exe = find_chromium_executable()
    args = [
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-sync",
        "--no-first-run",
        "--disable-features=Translate,OptimizationHints,MediaRouter",
    ]
    if exe:
        return pw.chromium.launch(headless=True, executable_path=exe, args=args)
    return pw.chromium.launch(headless=True, args=args)


def check(failures: list[str], condition: bool, message: str) -> bool:
    if not condition:
        failures.append(message)
    return bool(condition)


def find_nav_locator(page, spec: dict):
    for sel in spec["nav_selectors"]:
        loc = page.locator(sel)
        try:
            count = loc.count()
        except PlaywrightError:
            count = 0
        for i in range(count):
            item = loc.nth(i)
            try:
                if item.is_visible():
                    return item
            except PlaywrightError:
                continue

    candidates = page.locator(
        "nav .nav-item, nav button, nav a, aside .nav-item, aside button, aside a, .sidebar-nav a, .sidebar-nav button"
    )
    try:
        count = candidates.count()
    except PlaywrightError:
        count = 0
    for i in range(count):
        item = candidates.nth(i)
        try:
            if not item.is_visible():
                continue
            txt = " ".join(item.inner_text().split())
            if any(lbl in txt for lbl in spec["labels"]):
                return item
        except PlaywrightError:
            continue
    return None


def get_visible_pane(page) -> dict:
    try:
        return page.evaluate(VISIBLE_PANE_JS) or {"id": "", "heading": "", "text": "", "textLength": 0}
    except PlaywrightError:
        return {"id": "", "heading": "", "text": "", "textLength": 0}


def pane_matches(info: dict, spec: dict) -> bool:
    pane_id = (info.get("id") or "").lower()
    heading = info.get("heading") or ""
    if any(tok in pane_id for tok in spec["pane_tokens"]):
        return True
    if any(lbl in heading for lbl in spec["labels"]):
        return True
    return False


def wait_for_target_pane(page, spec: dict, timeout_ms: int = 4000) -> dict:
    deadline = timeout_ms
    waited = 0
    info = get_visible_pane(page)
    while waited < deadline and not pane_matches(info, spec):
        page.wait_for_timeout(120)
        waited += 120
        info = get_visible_pane(page)
    return info


def wait_for_pane_text(page, tokens: list[str], timeout_ms: int = 5000) -> bool:
    try:
        page.wait_for_function(
            """(tokens) => {
              const panes = [...document.querySelectorAll('section.view-pane, section.view, [id^="view-"]')];
              const visible = panes.filter((el) => {
                if (el.hidden) return false;
                const s = getComputedStyle(el);
                if (s.display === 'none' || s.visibility === 'hidden') return false;
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              const el = visible.find((x) => x.id && x.id.startsWith('view-')) || visible[0];
              const text = el ? (el.innerText || '') : (document.body.innerText || '');
              return tokens.some((tok) => text.includes(tok));
            }""",
            arg=tokens,
            timeout=timeout_ms,
        )
        return True
    except PlaywrightTimeoutError:
        return False


def click_nav(page, spec: dict, failures: list[str]) -> bool:
    loc = find_nav_locator(page, spec)
    if loc is None:
        failures.append(f"找不到导航入口：{spec['label']}")
        return False
    try:
        loc.click(timeout=4000)
    except PlaywrightError as exc:
        failures.append(f"点击导航「{spec['label']}」失败：{exc}")
        return False
    page.wait_for_timeout(250)
    return True


def nav_is_active(page, spec: dict) -> bool:
    loc = find_nav_locator(page, spec)
    if loc is None:
        return False
    try:
        return bool(
            loc.evaluate(
                """(el) => el.getAttribute('aria-current') === 'page'
                  || el.getAttribute('aria-selected') === 'true'
                  || el.classList.contains('active')
                  || el.classList.contains('is-active')"""
            )
        )
    except PlaywrightError:
        return False


def visible_text(page) -> str:
    return get_visible_pane(page).get("text") or ""


def screenshot_page(page, key: str, failures: list[str]) -> str:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    shot = OUT_DIR / f"{key}.png"
    try:
        page.evaluate("() => { window.scrollTo(0, 0); document.querySelectorAll('.scroll-pane, .deliveries-feed, .job-list-pane').forEach(el => { if (el.scrollTop) el.scrollTop = 0; }); }")
    except PlaywrightError:
        pass
    page.wait_for_timeout(180)
    page.screenshot(path=str(shot), full_page=True, animations="disabled")
    check(failures, shot.is_file() and shot.stat().st_size > 0, f"截图未生成：{shot}")
    return str(shot.relative_to(ROOT)).replace("\\", "/")


# ---------------------------------------------------------------------------
# Main run
# ---------------------------------------------------------------------------


def run() -> int:
    if not (PUBLIC_DIR / "index.html").is_file() or not (PUBLIC_DIR / "app.js").is_file():
        print(f"找不到 public/index.html 或 public/app.js：{PUBLIC_DIR}", file=sys.stderr)
        return 2

    today = _date_at(0)
    today_dt = datetime.strptime(today, "%Y-%m-%d")
    today_forms = [
        today,
        today[5:],  # MM-DD
        f"{today_dt.month}月{today_dt.day}日",  # 12月23日
    ]

    failures: list[str] = []
    warnings: list[str] = []
    page_errors: list[str] = []
    console_errors: list[str] = []
    failed_responses: list[str] = []
    router = OfflineRouter()
    page_metrics: dict[str, dict] = {}
    screenshots: dict[str, str] = {}
    nav_checks: list[str] = []

    with sync_playwright() as pw:
        browser = launch_browser(pw)
        context = browser.new_context(
            viewport=VIEWPORT,
            device_scale_factor=1,
            locale="zh-CN",
            color_scheme="dark",
        )
        context.add_init_script("try { localStorage.setItem('offerrouter:theme', 'black-gold'); } catch (e) {}")
        page = context.new_page()
        page.on("pageerror", lambda exc: page_errors.append(f"pageerror: {exc}"))
        page.on(
            "console",
            lambda msg: console_errors.append(f"console.{msg.type}: {msg.text}") if msg.type == "error" else None,
        )
        page.on(
            "response",
            lambda res: failed_responses.append(f"{res.status} {res.url}")
            if res.status >= 400 and res.url.startswith(ORIGIN)
            else None,
        )
        page.route("**/*", router.handle)

        try:
            page.goto(f"{ORIGIN}/", wait_until="domcontentloaded", timeout=15000)
            try:
                page.wait_for_function(
                    "() => Boolean(document.querySelector('.nav-item')) && document.body.innerText.trim().length > 100",
                    timeout=10000,
                )
            except PlaywrightTimeoutError:
                failures.append("应用未在 10s 内完成基础渲染")
            page.wait_for_timeout(350)

            # ---- Page 1: 发现岗位 ------------------------------------------------
            spec = PAGES[0]
            if click_nav(page, spec, failures):
                info = wait_for_target_pane(page, spec)
                check(failures, pane_matches(info, spec), f"切换到「{spec['label']}」后目标页未显示（当前 pane={info.get('id')!r}）")
                check(failures, nav_is_active(page, spec), f"「{spec['label']}」导航未处于选中态")
                nav_checks.append(f"→ {spec['label']}")

                # Wait for list + inspector (JD) to finish async load.
                wait_for_pane_text(page, ["高级测试开发工程师", "星海智联科技有限公司"], timeout_ms=5000)
                wait_for_pane_text(page, ["AI 平台接口自动化与回归体系"], timeout_ms=4000)
                text = visible_text(page)
                if "AI 平台接口自动化与回归体系" not in text:
                    # Fallback for redesigned list/card UI: click the representative job explicitly.
                    row = page.locator('[data-select-job="101"]')
                    try:
                        if row.count() > 0 and row.first.is_visible():
                            row.first.click(timeout=3000)
                            page.wait_for_timeout(500)
                    except PlaywrightError:
                        pass
                    if "AI 平台接口自动化与回归体系" not in visible_text(page):
                        job_card = page.locator("text=星海智联科技有限公司").first
                        try:
                            if job_card.is_visible():
                                job_card.click(timeout=3000)
                                page.wait_for_timeout(500)
                        except PlaywrightError:
                            pass
                    text = visible_text(page)

                list_tokens = ["高级测试开发工程师", "云杉数据服务有限公司", "极光互动网络科技有限公司"]
                list_found = [tok for tok in list_tokens if tok in text]
                jd_tokens = ["岗位职责", "AI 平台接口自动化与回归体系", "Python / pytest / Playwright"]
                jd_found = [tok for tok in jd_tokens if tok in text]
                job_rows = 0
                for sel in (".job-row", "[data-select-job]", ".job-card", "[data-job-id]"):
                    try:
                        job_rows = max(job_rows, page.locator(sel).count())
                    except PlaywrightError:
                        pass
                page_metrics["discover"] = {
                    "pane": info.get("id") or "",
                    "heading": info.get("heading") or "",
                    "text_length": len(text),
                    "list_found": list_found,
                    "jd_found": jd_found,
                    "job_rows": job_rows,
                }
                check(failures, len(list_found) == len(list_tokens), f"发现岗位列表数据未完整渲染：命中 {list_found}/{list_tokens}")
                check(failures, len(jd_found) == len(jd_tokens), f"发现岗位 JD 未完整渲染：命中 {jd_found}/{jd_tokens}")
                screenshots["discover"] = screenshot_page(page, "discover", failures)

            # ---- Page 2: 巡检记录 ------------------------------------------------
            spec = PAGES[1]
            if click_nav(page, spec, failures):
                info = wait_for_target_pane(page, spec)
                check(failures, pane_matches(info, spec), f"切换到「{spec['label']}」后目标页未显示（当前 pane={info.get('id')!r}）")
                check(failures, nav_is_active(page, spec), f"「{spec['label']}」导航未处于选中态")
                nav_checks.append(f"→ {spec['label']}")

                wait_for_pane_text(page, today_forms + ["测试开发工程师"], timeout_ms=5000)
                text = visible_text(page)
                date_found = [form for form in today_forms if form in text]
                kw_found = [kw for kw in KEYWORDS if kw in text]
                run_evidence = bool(
                    re.search(r"扫\s*\d+\s*/\s*\d+", text)
                    or re.search(r"\d+\s*/\s*\d+", text)
                    or any(m in text for m in ("每日巡检", "巡检批次", "巡检完成", "批次", "扫描岗位"))
                )
                batch_job_markers = [
                    "星海智联科技有限公司",
                    "云杉数据服务有限公司",
                    "极光互动网络科技有限公司",
                    "青禾软件有限公司",
                    "星河云创科技有限公司",
                    "云帆数字科技有限公司",
                    "晨星信息技术有限公司",
                ]
                batch_jobs_visible = [m for m in batch_job_markers if m in text]
                page_metrics["patrol"] = {
                    "pane": info.get("id") or "",
                    "heading": info.get("heading") or "",
                    "text_length": len(text),
                    "date_found": date_found,
                    "keywords_found": kw_found,
                    "run_evidence": run_evidence,
                    "batch_jobs_visible": batch_jobs_visible,
                }
                check(failures, bool(date_found), f"巡检记录未渲染巡检日期（期望 {today_forms[0]} / {today_forms[2]} 等）")
                check(failures, len(kw_found) >= 2, f"巡检记录关键词渲染不足：命中 {kw_found}")
                check(failures, run_evidence, "巡检记录未渲染批次/扫描进度信息")
                if batch_jobs_visible:
                    check(
                        failures,
                        len(batch_jobs_visible) >= 2,
                        f"巡检批次岗位明细渲染不足：命中 {batch_jobs_visible}",
                    )
                screenshots["patrol"] = screenshot_page(page, "patrol", failures)

            # ---- Page 3: 沟通跟进 ------------------------------------------------
            spec = PAGES[2]
            if click_nav(page, spec, failures):
                info = wait_for_target_pane(page, spec)
                check(failures, pane_matches(info, spec), f"切换到「{spec['label']}」后目标页未显示（当前 pane={info.get('id')!r}）")
                check(failures, nav_is_active(page, spec), f"「{spec['label']}」导航未处于选中态")
                nav_checks.append(f"→ {spec['label']}")

                wait_for_pane_text(page, ["星河云创", "云帆数字"], timeout_ms=5000)
                text = visible_text(page)
                company_tokens = ["星河云创", "云帆数字"]
                companies_found = [tok for tok in company_tokens if tok in text]
                last_msg_tokens = ["这个区间在我们预算内", "面试邀请已发送"]
                last_msgs_found = [tok for tok in last_msg_tokens if tok in text]
                chat_metrics = {
                    "pane": info.get("id") or "",
                    "heading": info.get("heading") or "",
                    "text_length": len(text),
                    "companies_found": companies_found,
                    "last_msgs_found": last_msgs_found,
                    "inline_thread": False,
                    "modal_thread": False,
                    "hr_tokens": [],
                    "me_tokens": [],
                    "hr_bubbles": 0,
                    "me_bubbles": 0,
                    "suggestion_calls": 0,
                }
                check(failures, len(companies_found) == len(company_tokens), f"沟通跟进公司数据未完整渲染：命中 {companies_found}/{company_tokens}")
                check(failures, len(last_msgs_found) == len(last_msg_tokens), f"沟通跟进最新消息摘要未渲染：命中 {last_msgs_found}/{last_msg_tokens}")

                # Multi-turn two-sided conversation: current baseline opens the follow-up modal;
                # a redesigned chat page may render the thread inline directly.
                hr_tokens = ["接口自动化和 AI 评测", "期望的薪资范围", "后续面试可以安排线上"]
                me_tokens = ["RAG 问答评测集", "22K 左右", "稍后整理一份最新简历"]
                thread_text = text
                inline_hr = [tok for tok in hr_tokens if tok in text]
                inline_me = [tok for tok in me_tokens if tok in text]
                modal_open = False

                if len(inline_hr) < 2 or len(inline_me) < 2:
                    trigger = page.locator(f'[data-deliv-followup="{CHAT_JOB_ID}"]')
                    try:
                        clicked = False
                        if trigger.count() > 0 and trigger.first.is_visible():
                            trigger.first.click(timeout=3000)
                            clicked = True
                        else:
                            # Redesigned list: click the conversation row/card for this company/job.
                            for sel in (
                                f'[data-conv-id="{CHAT_JOB_ID}"]',
                                f'[data-conversation-id="{CHAT_JOB_ID}"]',
                                f'[data-job-id="{CHAT_JOB_ID}"]',
                                f"text={CHAT_COMPANY}",
                                f"text={CHAT_TITLE}",
                            ):
                                row = page.locator(sel).first
                                try:
                                    if row.is_visible():
                                        row.click(timeout=3000)
                                        clicked = True
                                        break
                                except PlaywrightError:
                                    continue
                        if clicked:
                            page.wait_for_timeout(250)
                            try:
                                page.wait_for_function(
                                    """() => {
                                      const d = document.querySelector('#followup-modal');
                                      if (d && d.open) return true;
                                      return /RAG 问答评测集/.test(document.body.innerText || '');
                                    }""",
                                    timeout=4000,
                                )
                            except PlaywrightTimeoutError:
                                pass
                            modal_open = bool(
                                page.evaluate("() => Boolean(document.querySelector('#followup-modal')?.open)")
                            )
                            if modal_open:
                                try:
                                    page.wait_for_function(
                                        "() => /RAG 问答评测集/.test(document.querySelector('#followup-modal')?.innerText || '')",
                                        timeout=4000,
                                    )
                                except PlaywrightTimeoutError:
                                    pass
                                thread_text = page.evaluate(
                                    "() => document.querySelector('#followup-modal')?.innerText || ''"
                                )
                                # Let the mock suggest response render its templates.
                                try:
                                    page.wait_for_function(
                                        "() => /礼貌确认/.test(document.querySelector('#followup-modal')?.innerText || '')",
                                        timeout=3000,
                                    )
                                except PlaywrightTimeoutError:
                                    pass
                    except PlaywrightError as exc:
                        chat_metrics["thread_error"] = str(exc)

                hr_found = [tok for tok in hr_tokens if tok in thread_text]
                me_found = [tok for tok in me_tokens if tok in thread_text]
                bubble_counts = {"hr": 0, "me": 0}
                if modal_open:
                    try:
                        bubble_counts = page.evaluate(
                            """() => {
                              const count = (rowSel, bubbleSel) => Math.max(
                                document.querySelectorAll(`#followup-modal ${rowSel}`).length,
                                document.querySelectorAll(`#followup-modal ${bubbleSel}`).length,
                              );
                              return {
                                hr: count('.chat-msg-row.is-hr', '.chat-bubble-hr'),
                                me: count('.chat-msg-row.is-me', '.chat-bubble-me'),
                              };
                            }"""
                        )
                    except PlaywrightError:
                        pass
                chat_metrics.update(
                    {
                        "inline_thread": len(inline_hr) >= 2 and len(inline_me) >= 2,
                        "modal_thread": modal_open,
                        "hr_tokens": hr_found,
                        "me_tokens": me_found,
                        "hr_bubbles": int(bubble_counts.get("hr", 0)),
                        "me_bubbles": int(bubble_counts.get("me", 0)),
                        "suggestion_calls": len(router.suggestion_calls),
                    }
                )
                check(failures, len(hr_found) >= 2, f"多轮沟通 HR 侧消息未渲染：命中 {hr_found}/{hr_tokens}")
                check(failures, len(me_found) >= 2, f"多轮沟通我方消息未渲染：命中 {me_found}/{me_tokens}")
                if modal_open and (bubble_counts.get("hr", 0) or bubble_counts.get("me", 0)):
                    check(failures, bubble_counts.get("hr", 0) >= 2, f"多轮沟通 HR 气泡不足：{bubble_counts.get('hr')}")
                    check(failures, bubble_counts.get("me", 0) >= 2, f"多轮沟通我方气泡不足：{bubble_counts.get('me')}")
                    check(
                        failures,
                        len(router.suggestion_calls) >= 1,
                        "打开连续沟通后未调用本地 mock 回复建议接口",
                    )

                if modal_open:
                    try:
                        page.evaluate("() => { const d = document.querySelector('#followup-modal'); if (d && d.open) d.close(); }")
                        page.wait_for_timeout(180)
                    except PlaywrightError:
                        pass

                page_metrics["chat"] = chat_metrics
                screenshots["chat"] = screenshot_page(page, "chat", failures)

            # ---- Round-trip switching back to 发现岗位 ---------------------------
            spec = PAGES[0]
            if click_nav(page, spec, failures):
                info = wait_for_target_pane(page, spec)
                check(failures, pane_matches(info, spec), f"返回「{spec['label']}」失败（当前 pane={info.get('id')!r}）")
                nav_checks.append(f"↩ {spec['label']}")

        except Exception as exc:  # noqa: BLE001
            failures.append(f"执行异常：{type(exc).__name__}: {exc}")
            print(traceback.format_exc(limit=6), file=sys.stderr)
            try:
                err_shot = OUT_DIR / "error.png"
                OUT_DIR.mkdir(parents=True, exist_ok=True)
                page.screenshot(path=str(err_shot), full_page=True)
            except Exception:
                pass
        finally:
            # Offline / no-mutation guarantees are checked regardless of UI outcome.
            check(failures, not router.external_requests, f"出现外部请求（已拦截）：{router.external_requests[:5]}")
            check(failures, not router.mutating_api_calls, f"出现写操作 API 调用（已拦截，不应发生）：{router.mutating_api_calls[:5]}")
            check(failures, not router.blocked_paths, f"路由异常：{router.blocked_paths[:3]}")
            check(failures, not router.api_errors, f"模拟 API 返回错误：{router.api_errors[:5]}")
            context.close()
        browser.close()

    # Classify console/resource errors: missing stylesheets are reported as warnings;
    # JS errors and other failed responses remain failures.
    missing_non_css = [p for p in router.missing_static if Path(p).suffix.lower() != ".css"]
    missing_css = [p for p in router.missing_static if Path(p).suffix.lower() == ".css"]
    if missing_css:
        warnings.append(f"缺失静态样式文件（404）：{', '.join(missing_css)}")
    if missing_non_css:
        failures.append(f"缺失静态资源（404）：{', '.join(missing_non_css)}")

    non_resource_console = [e for e in console_errors if "Failed to load resource" not in e]
    resource_console = [e for e in console_errors if "Failed to load resource" in e]
    if non_resource_console:
        failures.append(f"页面控制台报错：{non_resource_console[:5]}")
    if resource_console and not (missing_css or missing_non_css):
        failures.append(f"页面资源加载报错：{resource_console[:5]}")
    elif resource_console and missing_non_css:
        failures.append(f"页面资源加载报错：{resource_console[:5]}")
    elif resource_console and missing_css:
        warnings.append(f"页面资源 404 控制台提示 {len(resource_console)} 条（对应缺失 CSS）")
    if page_errors:
        failures.append(f"页面未捕获异常：{page_errors[:5]}")

    # Report
    print("\n=== OfferRouter 离线三页验收（无服务 / 无外网 / 无写库 / 无发送） ===")
    print(f"视口: {VIEWPORT['width']}x{VIEWPORT['height']}  主题: 黑金  数据: 全虚构内存 Mock")
    for spec in PAGES:
        key = spec["key"]
        m = page_metrics.get(key)
        print(f"\n[{spec['label']}]")
        if not m:
            print("  ✗ 未采集到页面数据（页面未成功切换或渲染）")
            continue
        print(f"  页面: pane={m.get('pane') or '?'}  heading={m.get('heading') or '-'}  文本长度={m.get('text_length', 0)}")
        if key == "discover":
            print(f"  岗位列表: 命中 {len(m['list_found'])}/3 {m['list_found']}  行数={m.get('job_rows', 0)}")
            print(f"  岗位/JD: 命中 {len(m['jd_found'])}/3 {m['jd_found']}")
        elif key == "patrol":
            print(f"  巡检日期: {m['date_found'] or '未命中'}  关键词: {len(m['keywords_found'])}/4 {m['keywords_found']}")
            print(f"  批次/扫描信息: {'已渲染' if m['run_evidence'] else '未渲染'}")
            print(
                "  批次岗位明细: "
                + (
                    f"命中 {len(m['batch_jobs_visible'])} 个 {m['batch_jobs_visible']}"
                    if m["batch_jobs_visible"]
                    else "当前页面未逐岗展示（Mock 批次含 7 个岗位，等待改版页面呈现）"
                )
            )
        elif key == "chat":
            print(f"  沟通公司: 命中 {len(m['companies_found'])}/2 {m['companies_found']}  最新摘要: 命中 {len(m['last_msgs_found'])}/2 {m['last_msgs_found']}")
            mode = "页内会话" if m.get("inline_thread") else ("连续沟通弹窗" if m.get("modal_thread") else "未展开")
            print(
                f"  多轮双方消息({mode}): HR 命中 {len(m['hr_tokens'])}/3 {m['hr_tokens']}  "
                f"我方命中 {len(m['me_tokens'])}/3 {m['me_tokens']}  气泡 HR={m.get('hr_bubbles')} / 我={m.get('me_bubbles')}"
            )
            print(f"  mock 回复建议调用: {m.get('suggestion_calls', 0)} 次")
        shot = screenshots.get(key)
        print(f"  截图: {shot or '未生成'}")

    print("\n切换序列: " + " ".join(nav_checks))
    print(f"API 请求: {', '.join(sorted({f'{m} {p}' for m, p in router.requests if p.startswith('/api/')})) or '无'}")
    print(f"外部请求: {router.external_requests[:5] if router.external_requests else '无'}")
    print(f"写操作拦截: {router.mutating_api_calls[:5] if router.mutating_api_calls else '无'}")
    print(f"页面异常: {page_errors[:5] if page_errors else '无'}")
    print(f"控制台错误: {console_errors[:5] if console_errors else '无'}")
    if failed_responses:
        print(f"HTTP 错误响应: {failed_responses[:5]}")
    if router.unknown_get_api:
        print(f"未建模的 GET API（已本地兜底）: {sorted(set(router.unknown_get_api))}")
    for warning in warnings:
        print(f"⚠ {warning}")
    if failures:
        print(f"\n失败项（{len(failures)}）:")
        for item in failures:
            print(f"  ✗ {item}")
    print(f"\n结果: {'PASS' if not failures else 'FAIL'}  截图目录: {OUT_DIR.relative_to(ROOT)}")
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(run())
