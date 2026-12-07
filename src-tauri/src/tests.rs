use serde_json::json;
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;

use crate::api::{dispatch, AppState, NoopEventSink};
use crate::commute::{calculate_bike_plus_metro_metrics, CommuteInput};
use crate::db::Database;
use crate::matcher::{
    evaluate_job_eligibility, fact_guard_check, is_voice_outbound_job, match_resume_to_job,
    parse_experience_years, parse_salary_range_k, pick_greeting_by_template_style,
    select_top_batch_job_ids,
};
use crate::platform_sync::{
    classify_recruit_email, normalize_boss_chat_item, normalize_job51_item,
    normalize_nowcoder_item, normalize_platform, normalize_zhaopin_item, reconcile_platform_items,
    should_advance_status,
};
use crate::profiles::{
    contains_ascii_token_boundary, find_boss_city_by_code, find_boss_city_by_name,
    get_job_profile_preset, matches_smart_tag, parse_keyword_list, parse_smart_tags,
    serialize_profile_presets, SmartTag,
};
use crate::reply_advisor::build_fallback_replies;
use crate::scoring::{
    analyze_search_snippets, detect_scam_or_bait, evaluate_job_risk, has_unnegated_keyword,
    parse_scale_range, should_trigger_web_search,
};
use crate::updater::{compare_semver, select_release_asset_for_platform};

fn make_temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "offerrouter_test_{}_{}_{}",
        name,
        std::process::id(),
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn test_profiles_presets_and_city_lookups() {
    let presets = serialize_profile_presets();
    assert!(presets.len() >= 8);
    let gen = get_job_profile_preset("general");
    assert_eq!(gen.key, "general");
    let backend = get_job_profile_preset("backend");
    assert!(!backend.taxonomy.is_empty());
    let qa = get_job_profile_preset("qa_ai");
    assert!(!qa.default_smart_tags.is_empty());

    assert_eq!(find_boss_city_by_code("101280600").unwrap().name, "深圳");
    assert_eq!(find_boss_city_by_name("深圳市").unwrap().code, "101280600");
    assert!(find_boss_city_by_name("火星市").is_none());
}

#[test]
fn test_profiles_smart_tags_and_ascii_boundary() {
    let tags = parse_smart_tags("🎙️ 语音/外呼: asr, tts, 外呼");
    assert_eq!(tags.len(), 1);
    let tag = &tags[0];
    assert!(matches_smart_tag("AI测试工程师", "负责 ASR 与 TTS 模型评测", "", tag));
    assert!(!matches_smart_tag("后端开发", "使用 fasts 服务框架", "", tag));

    let kws = parse_keyword_list(r#"["Rust后端", "Go开发", "Go开发"]"#);
    assert_eq!(kws, vec!["Rust后端", "Go开发"]);

    assert!(contains_ascii_token_boundary("familiar with go and rust", "go"));
    assert!(!contains_ascii_token_boundary("mongodb and django stack", "go"));

    let manual = SmartTag {
        id: "t1".into(),
        label: "Test".into(),
        keywords: vec!["playwright".into()],
    };
    assert!(matches_smart_tag("QA", "Playwright e2e", "", &manual));
}

#[test]
fn test_commute_bike_plus_metro_metrics() {
    let near = calculate_bike_plus_metro_metrics(&CommuteInput {
        distance_m: 3200.0,
        total_sec: 1500.0,
        walk_distance_m: 1400.0,
        walk_sec: 1000.0,
        price_fen: 200.0,
        straight_line_m: 2600.0,
        lines: vec!["3号线".into()],
    });
    assert_eq!(near["status"], "DONE");
    assert_eq!(near["prefer_direct_bike"], true);

    let extreme = calculate_bike_plus_metro_metrics(&CommuteInput {
        straight_line_m: 95_000.0,
        ..Default::default()
    });
    assert_eq!(extreme["tier"], "EXTREME");
}

#[test]
fn test_scoring_scale_scam_and_negation() {
    let s1 = parse_scale_range("10000人以上");
    assert_eq!(s1.min, 10000);
    let s2 = parse_scale_range("100-499人");
    assert_eq!(s2.min, 100);
    assert_eq!(s2.max, 499);

    let hits = has_unnegated_keyword("绝非外包团队，自研产品", &["外包"]);
    assert!(hits.is_empty());
    let positive = has_unnegated_keyword("华为外包驻场项目", &["外包", "驻场"]);
    assert_eq!(positive, vec!["外包", "驻场"]);

    let (is_scam, reasons) = detect_scam_or_bait(&json!({
        "job_title": "零基础转行测试",
        "jd_text": "先交费参加岗前实训，产教融合推荐就业"
    }));
    assert!(is_scam);
    assert!(!reasons.is_empty());
}

#[test]
fn test_scoring_risk_modes_and_blacklist() {
    let job = json!({
        "company_name": "腾讯科技",
        "job_title": "后端开发工程师",
        "scale": "10000人以上",
        "financing": "已上市",
        "industry": "互联网",
        "jd_text": "核心业务后端自研",
        "recruiter_title": "研发总监"
    });
    let balanced = evaluate_job_risk(&job, None, None, "balanced");
    assert_eq!(balanced["zone"], "GREEN");

    let small_startup = json!({
        "company_name": "某某初创软件",
        "job_title": "开发工程师",
        "scale": "0-20人",
        "financing": "未融资",
        "jd_text": "全栈开发"
    });
    let big_tech_small = evaluate_job_risk(&small_startup, None, None, "big_tech");
    assert!(big_tech_small["risk_score"].as_i64().unwrap() > balanced["risk_score"].as_i64().unwrap());

    let out_job = json!({
        "company_name": "软通动力",
        "job_title": "Java外包工程师",
        "scale": "10000人以上",
        "jd_text": "华为驻场外包"
    });
    let strict_out = evaluate_job_risk(&out_job, None, None, "strict_bgcheck");
    assert_eq!(strict_out["zone"], "RED");

    let bl = evaluate_job_risk(&job, None, Some(&json!({ "reason": "恶意拖欠工资" })), "balanced");
    assert_eq!(bl["zone"], "SKIP");
    assert_eq!(bl["risk_score"], 100);

    let (need_ws_small, _) = should_trigger_web_search(&small_startup);
    assert!(!need_ws_small);
    let (need_ws_large, _) = should_trigger_web_search(&job);
    assert!(need_ws_large);

    let analyzed = analyze_search_snippets(
        "示例科技",
        &json!({
            "query": "示例科技",
            "creditItems": [{ "title": "爱企查-示例科技有限公司", "snippet": "成立2019年 注册资本1000万 实缴1000万", "url": "https://aiqicha.baidu.com" }],
            "bgItems": [{ "title": "示例科技入职背调经验", "snippet": "示例科技全程委托太和鼎信背调并查个税", "url": "" }],
            "repItems": [{ "title": "示例科技口碑", "snippet": "示例科技双休不加班团队氛围好", "url": "" }]
        }),
    );
    assert_eq!(analyzed["hit_background_check"], true);
}

#[test]
fn test_matcher_salary_exp_voice_and_eligibility() {
    let sal = parse_salary_range_k("15-25K·14薪");
    assert_eq!(sal.min, Some(15.0));
    assert_eq!(sal.max, Some(25.0));

    let exp = parse_experience_years("1-3年", "");
    assert_eq!(exp.min, 1);
    assert_eq!(exp.max, 3);

    assert!(is_voice_outbound_job(&json!({
        "job_title": "语音机器人测试工程师",
        "jd_text": "负责 AI 外呼与 ASR/TTS 评测"
    })));
    assert!(!is_voice_outbound_job(&json!({
        "job_title": "后端开发工程师",
        "jd_text": "负责支付订单系统"
    })));

    let mut settings = HashMap::new();
    settings.insert("job_profile_preset".into(), "backend".into());
    settings.insert("expected_cities".into(), r#"["深圳"]"#.into());
    settings.insert("filter_exclude_remote".into(), "true".into());
    settings.insert("filter_min_salary_k".into(), "12".into());

    let pass_job = json!({
        "job_title": "Go 服务端工程师",
        "company_name": "深圳某科技",
        "city": "深圳",
        "salary_range": "18-28K",
        "experience_req": "1-3年",
        "jd_text": "负责 Go 微服务与 Redis/MySQL 架构开发"
    });
    let elig_ok = evaluate_job_eligibility(&pass_job, &settings, None);
    assert_eq!(elig_ok["eligible"], true);

    let fail_remote = json!({
        "job_title": "Go 服务端工程师",
        "company_name": "北京某科技",
        "city": "北京",
        "salary_range": "18-28K",
        "jd_text": "负责 Go 开发"
    });
    let elig_remote = evaluate_job_eligibility(&fail_remote, &settings, None);
    assert_eq!(elig_remote["eligible"], false);

    let resume = json!({
        "years_label": "3年",
        "skills": ["Go", "Redis", "MySQL", "Docker"],
        "summary": "专注 Go 高并发微服务后端开发",
        "experiences": [],
        "projects": []
    });
    let matched = match_resume_to_job(&pass_job, &resume, &settings);
    assert!(matched["match_score"].as_i64().unwrap_or(0) >= 60);

    let guard = fact_guard_check(&resume, &matched["tailored_resume"]);
    assert_eq!(guard["passed"], true);

    let greet = pick_greeting_by_template_style(&matched, "highlight");
    assert!(!greet.is_empty());

    let picked = select_top_batch_job_ids(
        &[json!({
            "id": 101,
            "zone": "GREEN",
            "status": "NEW",
            "filter_status": "PASS",
            "apply_advice": "DIRECT_APPLY",
            "match_score": 88
        })],
        5,
        "Profile 1",
    );
    assert_eq!(picked, vec![101]);
}

#[test]
fn test_reply_advisor_rules() {
    let job = json!({ "job_title": "AI测试工程师", "company_name": "星云科技", "jd_text": "负责自动化与大模型评测" });
    let resume = json!({ "years_label": "2年", "skills": ["Python", "Playwright", "RAG"], "summary": "负责自动化与大模型评测", "experiences": [], "projects": [] });

    let r0 = build_fallback_replies(&job, &resume, &[], "");
    assert_eq!(r0["intent"], "NO_REPLY_YET");

    let r_exp = build_fallback_replies(&job, &resume, &[json!({ "sender": "HR", "text": "我们需要至少5年经验" })], "");
    assert_eq!(r_exp["intent"], "EXP_GAP");

    let r_res = build_fallback_replies(&job, &resume, &[json!({ "sender": "HR", "text": "方便发一份简历吗" })], "");
    assert_eq!(r_res["intent"], "ASK_RESUME");

    let r_int = build_fallback_replies(&job, &resume, &[json!({ "sender": "HR", "text": "明天下午2点方便约个视频面试吗" })], "");
    assert_eq!(r_int["intent"], "INTERVIEW_INVITE");

    let r_tech = build_fallback_replies(&job, &resume, &[json!({ "sender": "HR", "text": "你们有用过 Playwright 做自动化吗" })], "");
    assert_eq!(r_tech["intent"], "TECH_QUESTION");
}

#[test]
fn test_updater_semver_and_assets() {
    assert_eq!(compare_semver("1.2.0", "1.0.0"), 1);
    assert_eq!(compare_semver("v1.0.0", "1.0.0"), 0);
    assert_eq!(compare_semver("0.9.5", "1.0.0"), -1);

    let assets = vec![
        json!({ "name": "OfferRouter_1.0.0_x64-setup.exe", "browser_download_url": "https://github.com/ShawnLi-code/OfferRouter/releases/download/v1.0.0/OfferRouter_1.0.0_x64-setup.exe" }),
        json!({ "name": "OfferRouter-portable-x64.exe", "browser_download_url": "https://github.com/ShawnLi-code/OfferRouter/releases/download/v1.0.0/OfferRouter-portable-x64.exe" }),
        json!({ "name": "OfferRouter_1.0.0_aarch64.dmg", "browser_download_url": "https://github.com/ShawnLi-code/OfferRouter/releases/download/v1.0.0/OfferRouter_1.0.0_aarch64.dmg" }),
        json!({ "name": "OfferRouter_1.0.0_x64.dmg", "browser_download_url": "https://github.com/ShawnLi-code/OfferRouter/releases/download/v1.0.0/OfferRouter_1.0.0_x64.dmg" }),
        json!({ "name": "OfferRouter_1.0.0_amd64.AppImage", "browser_download_url": "https://github.com/ShawnLi-code/OfferRouter/releases/download/v1.0.0/OfferRouter_1.0.0_amd64.AppImage" }),
    ];
    assert!(select_release_asset_for_platform(&assets, "windows").unwrap()["name"].as_str().unwrap().ends_with("-setup.exe"));
    assert_eq!(
        crate::updater::select_release_asset_for_platform_and_arch(&assets, "windows", "x86_64", true).unwrap()["name"],
        "OfferRouter-portable-x64.exe"
    );
    assert_eq!(
        crate::updater::select_release_asset_for_platform_and_arch(&assets, "macos", "aarch64", false).unwrap()["name"],
        "OfferRouter_1.0.0_aarch64.dmg"
    );
    assert_eq!(
        crate::updater::select_release_asset_for_platform_and_arch(&assets, "macos", "x86_64", false).unwrap()["name"],
        "OfferRouter_1.0.0_x64.dmg"
    );
    assert!(select_release_asset_for_platform(&assets, "linux").unwrap()["name"].as_str().unwrap().ends_with(".AppImage"));

    // Install mode detection (portable vs NSIS installer)
    let tmp = make_temp_dir("install_mode");
    let portable_exe = tmp.join("OfferRouter.exe");
    assert_eq!(crate::updater::detect_install_mode_for_exe(&portable_exe, "windows"), "portable");
    fs::write(tmp.join("uninstall.exe"), b"fake").unwrap();
    assert_eq!(crate::updater::detect_install_mode_for_exe(&portable_exe, "windows"), "installer");
    assert_eq!(
        crate::updater::detect_install_mode_for_exe(std::path::Path::new(r"C:\Program Files\OfferRouter\OfferRouter.exe"), "windows"),
        "installer"
    );
    let _ = fs::remove_dir_all(&tmp);

    // Redirect tag parser & manifest parser (rate-limit-proof paths)
    assert_eq!(
        crate::updater::parse_redirect_location_tag("https://github.com/ShawnLi-code/OfferRouter/releases/tag/v1.0.4").as_deref(),
        Some("v1.0.4")
    );
    assert!(crate::updater::parse_redirect_location_tag("https://github.com/ShawnLi-code/OfferRouter/releases").is_none());

    let manifest = json!({
        "tag": "v9.9.9",
        "html_url": "https://github.com/ShawnLi-code/OfferRouter/releases/tag/v9.9.9",
        "body": "Test release notes",
        "assets": assets
    });
    let parsed = crate::updater::parse_manifest_release_payload(
        &manifest,
        "ShawnLi-code/OfferRouter",
        "1.0.5",
        "site-manifest",
        "portable",
    )
    .unwrap();
    assert_eq!(parsed["has_update"], true);
    assert_eq!(parsed["latest_version"], "9.9.9");
    assert_eq!(parsed["source"], "site-manifest");
    assert_eq!(parsed["install_mode"], "portable");

    // Download host whitelist & portable self-replace script sanity
    assert!(crate::updater::validate_update_download_url(
        "https://github.com/ShawnLi-code/OfferRouter/releases/download/v1.0.4/OfferRouter-portable-x64.exe"
    ).is_ok());
    assert!(crate::updater::validate_update_download_url(
        "https://release-assets.githubusercontent.com/github-production-release-asset/123"
    ).is_ok());
    assert!(crate::updater::validate_update_download_url("http://github.com/a/b").is_err());
    assert!(crate::updater::validate_update_download_url("https://evil.example.com/a.exe").is_err());

    let ps1 = crate::updater::build_portable_replace_ps1();
    assert!(ps1.contains("$ParentPid"));
    assert!(ps1.contains("-LiteralPath"));
    assert!(ps1.contains("Start-Process"));
    assert!(ps1.contains("$staged"));
    assert!(ps1.contains("$backupCreated"));
    assert!(ps1.contains("Copy-Item -LiteralPath $backup -Destination $TargetExe -Force"));
    assert!(
        !ps1.contains("Copy-Item -LiteralPath $TargetExe -Destination $backup -Force -ErrorAction SilentlyContinue"),
        "backup must NOT ignore errors silently"
    );

    // FIPS 180-4 SHA-256 test vectors (P3-4)
    assert_eq!(
        crate::updater::sha256_hex(b""),
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
    assert_eq!(
        crate::updater::sha256_hex(b"abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
}

#[cfg(target_os = "windows")]
#[test]
fn test_portable_replace_ps1_source_locked_no_brick() {
    use std::fs::OpenOptions;
    use std::os::windows::fs::OpenOptionsExt;

    let tmp = make_temp_dir("ps1_srclock_nobrick");
    let target = tmp.join("OfferRouter.exe");
    let source = tmp.join("OfferRouter-new.exe");
    let bak = tmp.join("OfferRouter.exe.bak");
    let ps1 = tmp.join("apply.ps1");

    fs::write(&target, b"MZ_OLD_VERSION_CONTENT").unwrap();
    fs::write(&source, b"MZ_NEW_VERSION_CONTENT").unwrap();
    let mut bytes = vec![0xEF, 0xBB, 0xBF];
    bytes.extend_from_slice(crate::updater::build_portable_replace_ps1().as_bytes());
    fs::write(&ps1, &bytes).unwrap();

    // Hold an exclusive lock (share_mode = 0) on $SourceExe to simulate AV scanner lock
    let _source_lock = OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(&source)
        .unwrap();

    let status = std::process::Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            &ps1.to_string_lossy(),
            "-ParentPid",
            "999999",
            "-SourceExe",
            &source.to_string_lossy(),
            "-TargetExe",
            &target.to_string_lossy(),
        ])
        .status()
        .unwrap();

    assert!(!status.success(), "script should exit non-zero when source is locked");
    assert!(target.exists(), "target exe MUST remain intact (no brick!)");
    assert_eq!(fs::read(&target).unwrap(), b"MZ_OLD_VERSION_CONTENT");
    assert!(bak.exists(), ".bak should have been written");
    assert_eq!(fs::read(&bak).unwrap(), b"MZ_OLD_VERSION_CONTENT");
    assert!(!tmp.join("OfferRouter.exe.new").exists(), "staged .new file must be cleaned up");

    drop(_source_lock);
    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn test_platform_sync_normalization_and_reconcile() {
    assert_eq!(normalize_platform("email_163"), "email163");
    assert_eq!(normalize_platform("智联招聘"), "zhaopin");
    assert!(should_advance_status("DELIVERED", "INTERVIEW"));
    assert!(!should_advance_status("INTERVIEW", "REPLIED"));

    let boss_item = normalize_boss_chat_item(&json!({
        "company_name": "测试公司A",
        "job_title": "AI测试工程师",
        "boss_stage": "INTERVIEW",
        "hr_replied": true,
        "unread_count": 1,
        "last_msg": "周三下午两点面试"
    }));
    assert_eq!(boss_item["mapped_status"], "INTERVIEW");

    let zp_item = normalize_zhaopin_item(&json!({
        "company_name": "智联公司B",
        "job_title": "前端开发",
        "last_msg": "安排视频面试",
        "hr_replied": true
    }));
    assert_eq!(zp_item["mapped_status"], "INTERVIEW");

    // My own last message must never be attributed to HR.
    let zp_mine = normalize_zhaopin_item(&json!({
        "company_name": "智联公司B",
        "job_title": "前端开发",
        "last_msg": "您好，我已同意发送最新简历",
        "unread_count": 0,
        "last_sender": "ME"
    }));
    assert_eq!(zp_mine["last_sender"], "ME");
    assert_eq!(zp_mine["hr_replied"], false);
    assert_eq!(zp_mine["mapped_status"], "DELIVERED");

    // Unread messages are definitively from the other side.
    let zp_unread = normalize_zhaopin_item(&json!({
        "company_name": "智联公司B",
        "job_title": "前端开发",
        "last_msg": "方便发个附件简历吗？",
        "unread_count": 2,
        "last_sender": "HR"
    }));
    assert_eq!(zp_unread["last_sender"], "HR");
    assert_eq!(zp_unread["mapped_status"], "REPLIED");

    // Unknown sender must stay unknown rather than defaulting to HR.
    let zp_unknown = normalize_zhaopin_item(&json!({
        "company_name": "智联公司B",
        "job_title": "前端开发",
        "last_msg": "在吗",
        "unread_count": 0
    }));
    assert_eq!(zp_unknown["last_sender"], "UNKNOWN");
    assert_eq!(zp_unknown["hr_replied"], false);

    let j51_item = normalize_job51_item(&json!({
        "company_name": "无忧公司C",
        "job_title": "Java工程师",
        "stage_text": "已查看"
    }));
    assert_eq!(j51_item["mapped_status"], "DELIVERED");

    let nc_item = normalize_nowcoder_item(&json!({
        "company_name": "牛客公司D",
        "job_title": "后端工程师",
        "stage_text": "流程结束"
    }));
    assert_eq!(nc_item["mapped_status"], "REJECTED");

    let mail = classify_recruit_email(&json!({
        "sender": "hr@example.com",
        "subject": "面试邀请：Golang后端工程师",
        "snippet": "请确认周四面试时间",
        "unread": true
    }))
    .unwrap();
    assert_eq!(mail["platform"], "email163");
    assert_eq!(mail["mapped_status"], "INTERVIEW");

    let tmp = make_temp_dir("reconcile");
    let db = Database::open_in_dir(&tmp).unwrap();
    let rec1 = reconcile_platform_items(&db, "zhaopin", &[zp_item.clone()], "Profile 1");
    assert_eq!(rec1["syncedCount"], 1);
    let rec2 = reconcile_platform_items(&db, "zhaopin", &[zp_item], "Profile 1");
    assert_eq!(rec2["newEvents"].as_array().unwrap().len(), 0);
    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn test_only_hr_sender_emits_new_reply_and_sender_is_preserved() {
    let tmp = make_temp_dir("sender_events");
    let db = Database::open_in_dir(&tmp).unwrap();

    // SYSTEM / UNKNOWN / ME must not raise NEW_REPLY; only a real HR message may.
    for sender in ["SYSTEM", "UNKNOWN", "ME"] {
        let item = json!({
            "platform": "zhaopin",
            "external_id": format!("zhaopin:evt-{sender}"),
            "company_name": format!("公司{sender}"),
            "job_title": "测试工程师",
            "last_msg": "已发送附件简历",
            "unread_count": 0,
            "last_sender": sender,
            "mapped_status": "DELIVERED"
        });
        let rec = reconcile_platform_items(&db, "zhaopin", &[item], "Profile 1");
        let evts = rec["newEvents"].as_array().unwrap();
        assert!(
            !evts.iter().any(|e| e["event_type"] == "NEW_REPLY"),
            "sender {sender} must not emit NEW_REPLY"
        );
        // The stored message keeps the real sender instead of collapsing to HR.
        let job = db
            .pick_best_matched_job_for_chat(&format!("公司{sender}"), "测试工程师")
            .expect("job should exist");
        let msgs = job["chat_messages"].as_array().unwrap();
        assert_eq!(msgs.last().unwrap()["sender"], sender, "sender must be preserved");
    }

    let hr_item = json!({
        "platform": "zhaopin",
        "external_id": "zhaopin:evt-HR",
        "company_name": "公司HR",
        "job_title": "测试工程师",
        "last_msg": "方便发个附件简历吗？",
        "unread_count": 0,
        "last_sender": "HR",
        "mapped_status": "REPLIED"
    });
    let rec = reconcile_platform_items(&db, "zhaopin", &[hr_item], "Profile 1");
    let evts = rec["newEvents"].as_array().unwrap();
    assert!(
        evts.iter().any(|e| e["event_type"] == "NEW_REPLY"),
        "a real HR message must emit NEW_REPLY"
    );

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn test_sync_status_breaker_classification() {
    // Only real auth/verification failures may trip the daily breaker.
    assert_eq!(crate::platform_sync::classify_sync_status("AUTH_EXPIRED"), "BREAKER");
    assert_eq!(crate::platform_sync::classify_sync_status("VERIFICATION_REQUIRED"), "BREAKER");
    // A page that is still loading or a busy browser must never trip it.
    assert_eq!(crate::platform_sync::classify_sync_status("NOT_READY"), "SKIP");
    assert_eq!(crate::platform_sync::classify_sync_status("OK"), "OK");
    assert_eq!(crate::platform_sync::classify_sync_status("ERROR"), "ERROR");
    assert_eq!(crate::platform_sync::classify_sync_status("whatever"), "ERROR");
}

#[test]
fn test_api_dispatch_full_integration_on_temp_db() {
    let tmp = make_temp_dir("api_integ");
    let db = Arc::new(Database::open_in_dir(&tmp).unwrap());
    let state = Arc::new(AppState::new(db, Arc::new(NoopEventSink)));

    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let health = dispatch(state.clone(), "GET", "/api/health", "").await;
        assert_eq!(health.status, 200);
        assert_eq!(health.body["ok"], true);
        assert_eq!(health.body["runtime"], "rust-tauri-native");

        let init = dispatch(state.clone(), "GET", "/api/state", "").await;
        assert_eq!(init.status, 200);
        assert!(init.body["activeLock"].is_null());
        assert!(init.body["defaultFollowupPrompt"].as_str().unwrap_or("").len() > 20);
        assert_eq!(init.body["settings"]["job_profile_preset"], "general");
        assert_eq!(init.body["settings"]["onboarding_completed"], "false");
        let plats = init.body["platform_defs"].as_array().unwrap();
        assert!(plats.iter().any(|p| p["platform"] == "email163"));

        // Verify normalized parsed resume contract
        let parsed_res = crate::ego::normalize_parsed_resume(
            &json!({
                "candidateName": "测试候选人",
                "yearsLabel": "3年经验",
                "summaryText": "擅长接口测试与自动化",
                "eduText": "教育经历\n某理工大学\n2018-2022\n软件工程\n本科",
                "workItems": [{ "company": "星辰公司", "role": "测试工程师", "period": "2022-至今", "content": "负责自动化与大模型评测" }],
                "projectItems": [{ "name": "智能质检平台", "role": "核心测试", "period": "2023-2024", "content": "搭建回归套件" }]
            }),
            "A",
            "qa_ai",
            "",
        );
        assert_eq!(parsed_res["experiences"][0]["content"], "负责自动化与大模型评测");
        assert_eq!(parsed_res["projects"][0]["content"], "搭建回归套件");
        assert_eq!(parsed_res["education"][0]["degree"], "本科");

        // Save API key & verify masking
        let set_res = dispatch(
            state.clone(),
            "POST",
            "/api/settings",
            r#"{"llm_api_key":"mock_secret_key_12345","home_address":"某测试园区"}"#,
        )
        .await;
        assert_eq!(set_res.status, 200);
        assert_eq!(set_res.body["state"]["settings"]["llm_api_key"], "******");
        assert_eq!(set_res.body["state"]["settings"]["has_llm_key"], true);

        // Apply preset & import jobs
        let preset_res = dispatch(
            state.clone(),
            "POST",
            "/api/profile/apply-preset",
            &json!({
                "job_profile_preset": "qa_ai",
                "company_risk_mode": "balanced",
                "watchlist_keywords": ["AI测试", "语音测试"],
                "expected_cities": ["深圳"],
                "filter_min_salary_k": 10,
                "resume_summary": "擅长 Playwright 自动化与大模型 RAG/语音评测",
                "resume_skills": ["Python", "Playwright", "RAG", "ASR"]
            })
            .to_string(),
        )
        .await;
        assert_eq!(preset_res.status, 200);

        let imp = dispatch(
            state.clone(),
            "POST",
            "/api/jobs/import",
            &json!({
                "runWebSearch": false,
                "jobs": [
                    {
                        "external_id": "it-1",
                        "job_title": "AI语音测试工程师",
                        "company_name": "深智科技",
                        "city": "深圳",
                        "salary_range": "15-22K",
                        "scale": "500-999人",
                        "financing": "B轮",
                        "jd_text": "负责 AI 外呼与 ASR/TTS 语音交互测试，熟悉 Python/Playwright。"
                    },
                    {
                        "external_id": "it-2",
                        "job_title": "房产中介销售",
                        "company_name": "顺风地产",
                        "city": "深圳",
                        "salary_range": "5-8K",
                        "jd_text": "负责门店获客销售"
                    }
                ]
            })
            .to_string(),
        )
        .await;
        assert_eq!(imp.status, 200);
        let jobs = imp.body["jobs"].as_array().unwrap();
        let j1_id = jobs[0]["id"].as_i64().unwrap();
        let j2_id = jobs[1]["id"].as_i64().unwrap();
        assert_eq!(jobs[0]["filter_status"], "PASS");
        assert_eq!(jobs[1]["filter_status"], "FILTERED");

        // GET /api/jobs/:id must return flat job object with match dimensions, greeting_templates, intel, company_history, blacklisted
        let detail = dispatch(state.clone(), "GET", &format!("/api/jobs/{j1_id}"), "").await;
        assert_eq!(detail.status, 200);
        assert_eq!(detail.body["id"], j1_id);
        assert!(detail.body["match"]["dimensions"].is_object());
        assert!(detail.body["match"]["greeting_templates"].as_array().map(|a| !a.is_empty()).unwrap_or(false));
        assert!(detail.body.get("company_history").and_then(|v| v.as_array()).is_some());

        // POST /api/tasks/cancel must return object { aborted: { aborted, abortedLabel, count } }
        let cancel_res = dispatch(state.clone(), "POST", "/api/tasks/cancel", "{}").await;
        assert_eq!(cancel_res.status, 200);
        assert!(cancel_res.body["aborted"].is_object());
        assert!(cancel_res.body["aborted"].get("abortedLabel").is_some());

        // PATCH status DELIVRED writes MANUAL_SYNC delivery log
        let patch_deliv = dispatch(state.clone(), "PATCH", &format!("/api/jobs/{j1_id}"), r#"{"status":"DELIVERED","lightweight":true}"#).await;
        assert_eq!(patch_deliv.status, 200);

        // Batch favorite & override filter
        let fav = dispatch(
            state.clone(),
            "POST",
            "/api/jobs/batch-favorite",
            &json!({ "jobIds": [j1_id], "is_favorite": true }).to_string(),
        )
        .await;
        assert_eq!(fav.status, 200);
        assert_eq!(fav.body["updated"], 1);

        let ov = dispatch(
            state.clone(),
            "POST",
            &format!("/api/jobs/{j2_id}/override-filter"),
            r#"{"filter_status":"PASS"}"#,
        )
        .await;
        assert_eq!(ov.status, 200);
        assert_eq!(ov.body["job"]["filter_status"], "PASS");

        // Blacklist blocks deliver
        let bl_res = dispatch(
            state.clone(),
            "POST",
            "/api/blacklist",
            r#"{"company_name":"深智科技","reason":"测试避坑"}"#,
        )
        .await;
        assert_eq!(bl_res.status, 200);

        let detail2 = dispatch(state.clone(), "GET", &format!("/api/jobs/{j1_id}"), "").await;
        assert_eq!(detail2.status, 200);
        assert!(detail2.body["blacklisted"].is_object());

        let deliv_blocked = dispatch(state.clone(), "POST", &format!("/api/jobs/{j1_id}/deliver"), "{}").await;
        assert_eq!(deliv_blocked.status, 403);

        // Chat suggest works offline
        let suggest = dispatch(
            state.clone(),
            "POST",
            &format!("/api/jobs/{j1_id}/chat/suggest"),
            r#"{"customHint":"方便发一份简历吗？"}"#,
        )
        .await;
        assert_eq!(suggest.status, 200);
        assert_eq!(suggest.body["advice"]["intent"], "ASK_RESUME");

        // Purge filtered after re-filtering
        let ov2 = dispatch(
            state.clone(),
            "POST",
            &format!("/api/jobs/{j2_id}/override-filter"),
            r#"{"filter_status":"FILTERED"}"#,
        )
        .await;
        assert_eq!(ov2.status, 200);
        let purge = dispatch(state.clone(), "POST", "/api/jobs/purge-filtered", "{}").await;
        assert_eq!(purge.status, 200);
        assert_eq!(purge.body["removed"], 1);

        let exp = dispatch(state.clone(), "GET", "/api/export", "").await;
        assert_eq!(exp.status, 200);
        assert_eq!(exp.body["jobs"].as_array().unwrap().len(), 1);
    });

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn test_headless_self_test_entrypoint() {
    crate::run_self_test().expect("headless self-test should succeed");
}

#[test]
fn test_migration_preserves_manual_track_reads_meta_json_and_contacted_all() {
    let tmp = make_temp_dir("compat_regressions");
    let resume_dir = tmp.join("resume-assets");
    fs::create_dir_all(&resume_dir).unwrap();
    fs::write(resume_dir.join("resume-image.png"), b"\x89PNG\r\n\x1a\nfake").unwrap();
    fs::write(resume_dir.join("resume-source.pdf"), b"%PDF-1.4 fake").unwrap();
    fs::write(
        resume_dir.join("meta.json"),
        r#"{"source_name":"sample_resume.pdf","image_file":"resume-image.png","bytes":12,"width":1588,"height":2246,"updated_at":"2026-12-03T09:53:54.671Z"}"#,
    )
    .unwrap();

    // First open initializes schema & migrations
    {
        let db = Database::open_in_dir(&tmp).unwrap();
        let meta = db.get_resume_image_meta();
        assert_eq!(meta["exists"], true);
        assert_eq!(meta["source_name"], "sample_resume.pdf");
        assert_eq!(meta["filename"], "sample_resume.pdf");
        assert_eq!(meta["width"], 1588);
        assert_eq!(meta["height"], 2246);
        assert_eq!(meta["has_pdf"], true);
        assert_eq!(meta["updated_at"], "2026-12-03T09:53:54.671Z");

        // Insert a job with manual_track = NULL and status = DELIVERED
        let (job_id, _is_new) = db
            .upsert_job(&json!({
                "external_id": "compat-job-1",
                "job_title": "Rust 工程师",
                "company_name": "示例科技",
                "recommended_track": "常规直投",
                "status": "DELIVERED",
            }))
            .unwrap();
        let saved = db.get_job_by_id(job_id).unwrap();
        assert!(saved["manual_track"].is_null());

        // Simulate legacy preset drift and re-run open_in_dir
        let _ = db.set_setting("job_profile_preset", "qa_ai");
        let _ = db.set_setting("job_profile_key", "general");
        let _ = db.set_setting("single_account_migration_v1", "");
    }

    // Re-open DB: manual_track must remain NULL and job_profile_key must align with job_profile_preset
    let db2 = Database::open_in_dir(&tmp).unwrap();
    assert_eq!(db2.get_setting("job_profile_key").as_deref(), Some("qa_ai"));
    let all = db2.get_jobs(&crate::db::JobFilter {
        status: "CONTACTED_ALL".to_string(),
        ..Default::default()
    });
    assert_eq!(all.len(), 1, "CONTACTED_ALL must include DELIVERED jobs");
    assert!(
        all[0]["manual_track"].is_null(),
        "migrate_single_account_v1 must not overwrite NULL manual_track with recommended_track"
    );

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn test_repo_migration_preflight_setup_guide_and_open_url_validation() {
    let tmp = make_temp_dir("repo_rename_and_onboarding");
    {
        let db = Database::open_in_dir(&tmp).unwrap();
        assert_eq!(
            db.get_setting("github_repo").as_deref(),
            Some("ShawnLi-code/OfferRouter")
        );
        // Simulate legacy repo slug persisted in an existing user's SQLite DB
        let _ = db.set_setting("github_repo", "ShawnLi-code/boss-ai-router");
    }

    // Re-open DB and confirm seed_defaults auto-migrates legacy github_repo
    let db2 = Arc::new(Database::open_in_dir(&tmp).unwrap());
    assert_eq!(
        db2.get_setting("github_repo").as_deref(),
        Some("ShawnLi-code/OfferRouter"),
        "legacy github_repo must auto-migrate to ShawnLi-code/OfferRouter"
    );

    // Validate safe HTTPS helper directly
    assert_eq!(
        crate::api::validate_safe_https_url("https://lite.ego.app/").unwrap(),
        "https://lite.ego.app/"
    );
    assert!(crate::api::validate_safe_https_url("http://lite.ego.app/").is_err());

    let state = Arc::new(AppState::new(db2, Arc::new(NoopEventSink)));
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let pf = dispatch(state.clone(), "GET", "/api/preflight", "").await;
        assert_eq!(pf.status, 200);
        assert_eq!(pf.body["ego"]["setup_guide"]["official_url"], "https://lite.ego.app/");
        assert_eq!(pf.body["ego"]["setup_guide"]["offline_ready"], true);
        assert_eq!(pf.body["ego"]["setup_guide"]["upgrade_cmd"], "ego-browser upgrade");
        assert!(!pf.body["os"]["platform"].as_str().unwrap_or("").is_empty());

        for bad_url in [
            "",
            "http://example.com",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "https://lite.ego.app/\nfoo",
        ] {
            let res = dispatch(
                state.clone(),
                "POST",
                "/api/system/open-url",
                &json!({ "url": bad_url }).to_string(),
            )
            .await;
            assert_eq!(
                res.status, 400,
                "POST /api/system/open-url must reject unsafe url: {bad_url:?}"
            );
        }
    });

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn test_fit_window_size_never_overflows_the_monitor() {
    // Work area of a 1920x1080 display at 125% scaling with a taskbar: 1229x653 logical.
    // The old fixed 1440x920 pushed the sidebar footer off-screen.
    let (w, h) = crate::fit_window_size(1229.0, 653.0);
    assert!(h + 48.0 <= 653.0, "outer height must fit inside the work area, got inner {h}");
    assert!(w + 16.0 <= 1229.0, "outer width must fit inside the work area, got inner {w}");
    assert!(w >= 960.0 && h >= 560.0, "must respect the minimum usable size");

    // Large work areas keep the designed size.
    assert_eq!(crate::fit_window_size(2560.0, 1440.0), (1440.0, 920.0));
    // Small work areas shrink instead of overflowing.
    let (w2, h2) = crate::fit_window_size(1024.0, 600.0);
    assert!(w2 + 16.0 <= 1024.0 && h2 + 48.0 <= 600.0);
}
