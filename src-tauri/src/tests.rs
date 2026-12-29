use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;

use crate::api::{dispatch, AppState, NoopEventSink};
use crate::commute::{calculate_commute_metrics, CommuteInput};
use crate::db::{is_timestamp_fresh, Database};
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
    company_risk_modes, contains_ascii_token_boundary, find_boss_city_by_code,
    find_boss_city_by_name, get_job_profile_preset, llm_provider_presets, matches_smart_tag,
    normalize_company_risk_mode, normalize_quick_greetings, parse_keyword_list, parse_smart_tags,
    serialize_profile_presets, SmartTag,
};
use crate::reply_advisor::{build_fallback_replies, generate_contextual_replies};
use crate::scoring::{
    analyze_credit_details, analyze_search_snippets, build_raw_company_report,
    detect_scam_or_bait, evaluate_job_risk, has_unnegated_keyword, parse_scale_range,
    should_trigger_web_search,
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

fn read_http_request(stream: &mut std::net::TcpStream) -> String {
    use std::io::Read;
    stream
        .set_read_timeout(Some(std::time::Duration::from_secs(3)))
        .ok();
    let mut data = Vec::new();
    let mut expected_len: Option<usize> = None;
    let mut buf = [0u8; 8192];
    loop {
        let read = stream.read(&mut buf).unwrap_or(0);
        if read == 0 {
            break;
        }
        data.extend_from_slice(&buf[..read]);
        if expected_len.is_none() {
            if let Some(header_end) = data.windows(4).position(|w| w == b"\r\n\r\n") {
                let headers = String::from_utf8_lossy(&data[..header_end]);
                let content_len = headers.lines().find_map(|line| {
                    let lower = line.to_ascii_lowercase();
                    lower
                        .strip_prefix("content-length:")
                        .and_then(|v| v.trim().parse::<usize>().ok())
                });
                expected_len = Some(header_end + 4 + content_len.unwrap_or(0));
            }
        }
        if expected_len.map(|len| data.len() >= len).unwrap_or(false) || data.len() > 2_000_000 {
            break;
        }
    }
    String::from_utf8_lossy(&data).to_string()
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
    assert!(qa.default_smart_tags.is_empty());
    for preset in &presets {
        assert_eq!(preset["defaultSmartTags"], json!([]));
    }

    let modes = company_risk_modes();
    assert_eq!(modes.as_array().unwrap().len(), 2);
    assert_eq!(modes[0]["label"], "通用企业背调（推荐）");
    assert_eq!(modes[1]["key"], "big_tech");
    assert_eq!(normalize_company_risk_mode("strict_bgcheck"), "balanced");
    assert_eq!(normalize_company_risk_mode(" STRICT_BGCHECK "), "balanced");
    assert_eq!(normalize_company_risk_mode("big_tech"), "big_tech");

    let providers = llm_provider_presets();
    let provider_arr = providers.as_array().unwrap();
    assert!(provider_arr.iter().all(|p| {
        let label = p["label"].as_str().unwrap_or("");
        !label.contains('(') && !label.contains('（')
    }));
    let provider_labels: Vec<&str> = provider_arr
        .iter()
        .filter_map(|p| p["label"].as_str())
        .collect();
    for expected in [
        "DeepSeek 官方",
        "硅基流动 SiliconFlow",
        "智谱清言 BigModel",
        "阿里云百炼 DashScope",
        "Moonshot Kimi",
        "OpenAI",
        "Ollama 本地模型",
        "Command Code GOAT",
        "自定义 OpenAI 兼容接口",
    ] {
        assert!(
            provider_labels.contains(&expected),
            "missing provider label {expected}"
        );
    }
    let goat = provider_arr
        .iter()
        .find(|p| p["key"] == "commandcode")
        .expect("Command Code GOAT must remain available");
    assert_eq!(goat["base_url"], "https://api.commandcode.ai/provider/v1");
    assert_eq!(goat["model"], "deepseek/deepseek-v4.1-flash");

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
fn test_commute_three_modes_and_extreme_distance() {
    let input = CommuteInput {
        distance_m: 14_200.0,
        total_sec: 2520.0,
        walk_distance_m: 480.0,
        walk_sec: 420.0,
        price_fen: 500.0,
        straight_line_m: 11_800.0,
        lines: vec!["3号线".into(), "5号线".into()],
    };
    let transit = calculate_commute_metrics(&input, "transit");
    assert_eq!(transit["status"], "DONE");
    assert_eq!(transit["mode"], "transit");
    assert_eq!(transit["prefer_direct_bike"], false);
    assert_eq!(transit["effective_min"], 42);
    assert!(transit["summary"].as_str().unwrap().starts_with("地铁/公交约 42 分钟"));
    assert!(!transit["summary"].as_str().unwrap().contains("单车"));
    assert!(transit["summary"].as_str().unwrap().contains("3号线→5号线"));
    assert!(transit["summary"].as_str().unwrap().contains("步行 480 m"));
    assert!(transit["summary"].as_str().unwrap().contains("¥5"));
    assert_eq!(transit["price_yuan"], 5);
    assert_eq!(transit["walk_distance_m"], 480.0);

    let bike = calculate_commute_metrics(
        &CommuteInput {
            straight_line_m: 3_750.0,
            ..Default::default()
        },
        "bike",
    );
    assert_eq!(bike["mode"], "bike");
    assert!(bike["summary"].as_str().unwrap().starts_with("骑行约"));
    assert!(bike["effective_min"].as_i64().unwrap() >= 4);

    let drive = calculate_commute_metrics(
        &CommuteInput {
            distance_m: 16_500.0,
            total_sec: 1680.0,
            straight_line_m: 12_000.0,
            ..Default::default()
        },
        "drive",
    );
    assert_eq!(drive["mode"], "drive");
    assert_eq!(drive["effective_min"], 28);
    assert!(drive["summary"].as_str().unwrap().starts_with("驾车约 28 分钟"));

    let extreme = calculate_commute_metrics(
        &CommuteInput {
            straight_line_m: 95_000.0,
            ..Default::default()
        },
        "transit",
    );
    assert_eq!(extreme["tier"], "EXTREME");

    let fallback = calculate_commute_metrics(&input, "plane");
    assert_eq!(fallback["mode"], "transit");
}

#[test]
fn test_company_report_raw_llm_rubric_and_greeting_guard() {
    let job = json!({
        "job_title": "自动化测试工程师",
        "company_name": "星云科技",
        "financing": "B轮",
        "scale": "100-499人",
        "company_intro": "专注企业协同与智能客服软件",
        "jd_text": "负责 Python 自动化与接口测试，周末双休，五险一金全额，有餐补。",
        "welfare_tags": ["双休", "五险一金"],
        "work_time_hint": "9:30-18:30 双休"
    });
    let intel = json!({
        "credit": { "insured_count": 42, "warnings": ["实缴偏低"] },
        "reputation": { "negative_tags": ["欠薪/拖欠工资"] },
        "snippets": [
            { "title": "主营业务", "snippet": "企业协同软件", "url": "https://example.com/biz", "kind": "business" },
            { "title": "员工福利", "snippet": "双休餐补", "url": "https://example.com/welfare", "kind": "welfare" }
        ]
    });
    let report = build_raw_company_report(&job, Some(&intel));
    assert_eq!(report["generated_by"], "raw");
    assert_eq!(report["business"], "专注企业协同与智能客服软件");
    assert!(report["team_size"].as_str().unwrap().contains("参保 42 人"));
    assert!(report["work_schedule"].as_str().unwrap().contains("双休"));
    assert!(report["welfare"].as_str().unwrap().contains("双休"));
    assert!(report["red_flags"]
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v.as_str().unwrap_or("").contains("欠薪")));
    assert_eq!(report["sources"].as_array().unwrap().len(), 2);

    let no_evidence = build_raw_company_report(&json!({ "company_name": "空壳信息公司" }), None);
    assert_eq!(
        no_evidence["business"],
        "需配置 AI 模型提炼，可查看下方原始摘要或点击外链查询"
    );
    assert_eq!(
        no_evidence["work_schedule"],
        "需配置 AI 模型提炼，可查看下方原始摘要或点击外链查询"
    );
    assert_eq!(no_evidence["sources"], json!([]));

    let credit = analyze_credit_details(&[json!({
        "title": "爱企查-星云科技有限公司",
        "snippet": "成立于2019年，注册资本1000万人民币，实缴资本800万人民币，参保人数42人，天眼查评分 88"
    })]);
    assert_eq!(credit["established_year"], "2019");
    assert_eq!(credit["registered_capital"], "1000万人民币");
    assert_eq!(credit["paid_capital"], "800万人民币");
    assert_eq!(credit["insured_count"], 42);
    assert_eq!(credit["third_party_score"], 88);
    assert_eq!(credit["shell_risk"], false);

    let resume = json!({
        "candidate_name": "候选人",
        "years_label": "3年",
        "skills": ["Python", "Playwright"],
        "summary": "负责企业协同软件的自动化与接口测试",
        "experiences": [{ "company": "星云科技", "period": "2022-至今" }],
        "projects": [],
        "education": [],
        "raw_text": "星云科技 3年 Python Playwright"
    });
    let base = json!({
        "rubric": { "core_responsibility": 32, "skill_match": 25, "business_seniority": 15 },
        "match_score": 99,
        "match_verdict": "值得沟通",
        "match_reason": "职责与自动化测试经历高度对应",
        "matched_points": ["接口自动化"],
        "gap_points": ["团队规模待确认"],
        "greeting": "你好，我想应聘自动化测试工程师，在星云科技做Python自动化测试3年，期待进一步交流。",
        "probe_questions": ["团队目前几位测试？", "双休和加班情况如何？", "接口自动化占比多少？"],
        "company_report": {
            "generated_by": "llm",
            "business": "",
            "profitability": "B轮融资",
            "team_size": "100-499人",
            "work_schedule": "双休",
            "welfare": "五险一金全额",
            "highlights": ["双休"],
            "red_flags": [],
            "sources": [{ "title": "官网", "url": "https://example.com/biz", "kind": "business" }],
            "updated_at": "2026-01-01T00:00:00Z"
        }
    });
    let parsed = crate::llm::parse_enrichment_content(&base.to_string(), &resume, "mock-model")
        .expect("valid enrichment payload");
    assert_eq!(parsed["match_score"], 72);
    let mut question = base.clone();
    question["greeting"] = json!("你好，我想应聘自动化测试工程师，在星云科技做Python自动化测试3年，方便了解下团队目前的业务方向吗？");
    let rejected = crate::llm::parse_enrichment_content(&question.to_string(), &resume, "mock-model").unwrap();
    assert_eq!(rejected["greeting_fact_guard"]["passed"], false);
    assert_eq!(rejected["greeting"], "");
    assert_eq!(parsed["greeting_fact_guard"]["passed"], true);
    assert!(!parsed["greeting"].as_str().unwrap().is_empty());
    assert_eq!(parsed["company_report"]["business"], "未知（未查到公开披露）");
    assert_eq!(parsed["company_report"]["generated_by"], "llm");

    let normalized_missing = crate::scoring::normalize_company_report(
        Some(&json!({
            "business": "企业协同软件",
            "profitability": "",
            "team_size": "参保 12 人",
            "sources": [
                { "title": "非法协议", "url": "javascript:alert(1)", "kind": "business" },
                { "title": "相对地址", "url": "/relative", "kind": "business" },
                { "title": "合法外链", "url": "https://example.com/report", "kind": "welfare" }
            ]
        })),
        "llm",
    );
    assert_eq!(normalized_missing["work_schedule"], "未知");
    assert_eq!(normalized_missing["welfare"], "未知");
    assert_eq!(normalized_missing["profitability"], "未知（未查到公开披露）");
    let normalized_sources = normalized_missing["sources"].as_array().unwrap();
    assert_eq!(normalized_sources.len(), 1);
    assert_eq!(normalized_sources[0]["url"], "https://example.com/report");

    let mut fabricated = base;
    fabricated["greeting"] = json!("我在字节跳动有限公司做Rust开发5年经验，想聊聊。");
    let guarded = crate::llm::parse_enrichment_content(&fabricated.to_string(), &resume, "mock")
        .expect("rubric remains valid");
    assert_eq!(guarded["greeting"], "");
    assert_eq!(guarded["greeting_fact_guard"]["passed"], false);
    assert!(guarded["greeting_fact_guard"]["issues"]
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v.as_str().unwrap_or("").contains("年限") || v.as_str().unwrap_or("").contains("公司")));
}

#[test]
fn test_fetch_models_url_parser_and_api_fallback_route() {
    assert_eq!(
        crate::llm::build_models_url("https://api.example.com/v1/chat/completions"),
        "https://api.example.com/v1/models"
    );
    let models = crate::llm::parse_models_response(
        r#"{"data":[{"id":"z-model"},{"id":"a-model"},{"id":"z-model"}]}"#,
    )
    .unwrap();
    assert_eq!(models, vec!["a-model", "z-model"]);

    use std::io::{Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut buf = [0u8; 4096];
        let read = stream.read(&mut buf).unwrap_or(0);
        let request = String::from_utf8_lossy(&buf[..read]).to_string();
        let body = r#"{"data":[{"id":"b-model"},{"id":"a-model"}]}"#;
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        stream.write_all(response.as_bytes()).unwrap();
        request
    });

    let tmp = make_temp_dir("fetch_models_api");
    let db = Arc::new(Database::open_in_dir(&tmp).unwrap());
    db.set_setting(
        "llm_base_url",
        &format!("http://{addr}/v1/chat/completions"),
    )
    .unwrap();
    db.set_setting("llm_api_key", "db-secret").unwrap();
    let state = Arc::new(AppState::new(db, Arc::new(NoopEventSink)));
    let rt = tokio::runtime::Runtime::new().unwrap();
    let result = rt.block_on(dispatch(
        state,
        "POST",
        "/api/settings/fetch-models",
        &json!({ "base_url": "", "api_key": "******" }).to_string(),
    ));
    let request = server.join().unwrap();
    assert!(request.starts_with("GET /v1/models "), "{request}");
    assert!(
        request.to_lowercase().contains("authorization: bearer db-secret"),
        "{request}"
    );
    assert_eq!(result.status, 200, "{:?}", result.body);
    assert_eq!(result.body["models"], json!(["a-model", "b-model"]));

    let empty_tmp = make_temp_dir("fetch_models_missing_key");
    let empty_db = Arc::new(Database::open_in_dir(&empty_tmp).unwrap());
    let empty_state = Arc::new(AppState::new(empty_db, Arc::new(NoopEventSink)));
    let missing = rt.block_on(dispatch(
        empty_state,
        "POST",
        "/api/settings/fetch-models",
        "{}",
    ));
    assert_eq!(missing.status, 400);
    assert!(missing.body["error"]
        .as_str()
        .unwrap_or("")
        .contains("API Key"));

    let _ = fs::remove_dir_all(&tmp);
    let _ = fs::remove_dir_all(&empty_tmp);
}

#[test]
fn test_quick_greetings_scheduler_and_freshness_helpers() {
    let normalized = normalize_quick_greetings(&json!([
        "第一条",
        "第二条",
        "第二条",
        "第三条",
        "第四条"
    ]));
    let values: Vec<String> = serde_json::from_str(&normalized).unwrap();
    assert_eq!(values, vec!["第一条", "第二条", "第三条"]);

    let nine = chrono::NaiveTime::from_hms_opt(9, 0, 0).unwrap();
    let late = chrono::NaiveTime::from_hms_opt(22, 0, 0).unwrap();
    assert!(crate::is_within_reply_active_hours("09:00-21:30", nine));
    assert!(!crate::is_within_reply_active_hours("09:00-21:30", late));
    assert!(crate::is_within_reply_active_hours("22:00-06:00", late));
    assert_eq!(crate::reply_sync_interval_minutes("1"), 2);
    assert_eq!(crate::reply_sync_interval_minutes("15"), 15);

    let now = chrono::Utc::now();
    let mut settings = HashMap::new();
    settings.insert("reply_sync_interval_min".to_string(), "10".to_string());
    settings.insert(
        "last_reply_sync_at".to_string(),
        (now - chrono::Duration::minutes(9)).to_rfc3339(),
    );
    assert!(!crate::reply_sync_due(&settings, now, 1.0));
    settings.insert(
        "last_reply_sync_at".to_string(),
        (now - chrono::Duration::minutes(11)).to_rfc3339(),
    );
    assert!(crate::reply_sync_due(&settings, now, 1.0));

    let fresh = (chrono::Utc::now() - chrono::Duration::days(1)).to_rfc3339();
    let stale = (chrono::Utc::now() - chrono::Duration::days(8)).to_rfc3339();
    assert!(is_timestamp_fresh(&fresh, 7 * 24 * 60 * 60));
    assert!(!is_timestamp_fresh(&stale, 7 * 24 * 60 * 60));
}

#[test]
fn test_db_strict_bgcheck_migration_and_company_report_cache() {
    let tmp = make_temp_dir("db_company_report_cache");
    let normalized = crate::db::normalize_company_name("星云科技有限公司");
    {
        let db = Database::open_in_dir(&tmp).unwrap();
        db.set_setting("company_risk_mode", "strict_bgcheck").unwrap();
        let report = json!({
            "generated_by": "raw",
            "business": "企业协同软件",
            "profitability": "B轮融资",
            "team_size": "100-499人",
            "work_schedule": "双休",
            "welfare": "五险一金",
            "highlights": ["双休"],
            "red_flags": [],
            "sources": [{ "title": "Boss", "url": "https://www.zhipin.com", "kind": "business" }],
            "updated_at": "2026-12-07T00:00:00Z"
        });
        let (id, is_new) = db
            .upsert_job(&json!({
                "external_id": "cache-job-1",
                "job_title": "测试工程师",
                "company_name": "星云科技有限公司",
                "welfare_tags": ["双休", "餐补"],
                "work_time_hint": "9:30-18:30",
                "intel_json": { "company_report": report }
            }))
            .unwrap();
        assert!(is_new);
        let saved = db.get_job_by_id(id).unwrap();
        assert_eq!(saved["welfare_tags"], json!(["双休", "餐补"]));
        assert_eq!(saved["work_time_hint"], "9:30-18:30");
        assert_eq!(
            saved["intel_json"]["company_report"]["business"],
            "企业协同软件"
        );
        assert_eq!(
            saved["external_meta"]["welfare_tags"],
            json!(["双休", "餐补"])
        );
    }

    let db = Database::open_in_dir(&tmp).unwrap();
    assert_eq!(
        db.get_setting("company_risk_mode").as_deref(),
        Some("balanced"),
        "legacy strict_bgcheck must migrate to balanced"
    );

    let fresh_at = (chrono::Utc::now() - chrono::Duration::days(6)).to_rfc3339();
    db.upsert_company_intel(&json!({
        "company_name": "星云科技有限公司",
        "normalized_company": normalized,
        "search_status": "OK",
        "snippets": [{ "title": "业务", "snippet": "企业协同", "url": "https://example.com/biz" }],
        "company_report": {
            "generated_by": "llm",
            "business": "企业协同软件",
            "profitability": "B轮",
            "team_size": "100-499人",
            "work_schedule": "双休",
            "welfare": "五险一金",
            "highlights": [],
            "red_flags": [],
            "sources": [],
            "updated_at": "2026-12-07T00:00:00Z"
        },
        "searched_at": fresh_at
    }))
    .unwrap();
    let cached = db
        .get_fresh_company_report(&normalized, 7 * 24 * 60 * 60)
        .expect("6-day-old report must be reusable");
    assert_eq!(cached["generated_by"], "llm");
    assert_eq!(cached["business"], "企业协同软件");

    let stale_at = (chrono::Utc::now() - chrono::Duration::days(8)).to_rfc3339();
    db.upsert_company_intel(&json!({
        "company_name": "星云科技有限公司",
        "normalized_company": normalized,
        "search_status": "OK",
        "company_report": {
            "generated_by": "llm",
            "business": "企业协同软件",
            "profitability": "B轮",
            "team_size": "100-499人",
            "work_schedule": "双休",
            "welfare": "五险一金",
            "highlights": [],
            "red_flags": [],
            "sources": [],
            "updated_at": "2026-12-07T00:00:00Z"
        },
        "searched_at": stale_at
    }))
    .unwrap();
    assert!(
        db.get_fresh_company_report(&normalized, 7 * 24 * 60 * 60)
            .is_none(),
        "8-day-old report must be treated as stale"
    );
    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn test_settings_contract_and_ai_enrich_requires_llm() {
    let tmp = make_temp_dir("settings_ai_enrich_contract");
    let db = Arc::new(Database::open_in_dir(&tmp).unwrap());
    let state = Arc::new(AppState::new(db, Arc::new(NoopEventSink)));
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let init = dispatch(state.clone(), "GET", "/api/state", "").await;
        assert_eq!(init.status, 200);
        assert_eq!(init.body["settings"]["user_quick_greetings"], "[]");
        assert_eq!(init.body["settings"]["commute_mode"], "transit");
        assert_eq!(init.body["settings"]["reply_sync_enabled"], "false");
        assert_eq!(init.body["settings"]["reply_sync_interval_min"], "5");
        assert_eq!(init.body["settings"]["reply_sync_mode"], "incremental");
        assert_eq!(init.body["settings"]["reply_sync_active_hours"], "09:00-21:30");
        assert_eq!(init.body["settings"]["auto_ai_enrich_on_scrape"], "false");

        let saved = dispatch(
            state.clone(),
            "POST",
            "/api/settings",
            &json!({
                "user_quick_greetings": ["常用语一", "常用语二", "常用语三", "第四条"],
                "commute_mode": "drive",
                "reply_sync_interval_min": "1",
                "reply_sync_mode": "full",
                "company_risk_mode": "strict_bgcheck",
                "auto_ai_enrich_on_scrape": "selective"
            })
            .to_string(),
        )
        .await;
        assert_eq!(saved.status, 200);
        assert_eq!(saved.body["state"]["settings"]["auto_ai_enrich_on_scrape"], "selective");
        let quick = saved.body["state"]["settings"]["user_quick_greetings"]
            .as_str()
            .unwrap();
        let quick_arr: Vec<String> = serde_json::from_str(quick).unwrap();
        assert_eq!(quick_arr, vec!["常用语一", "常用语二", "常用语三"]);
        assert_eq!(saved.body["state"]["settings"]["commute_mode"], "drive");
        assert_eq!(
            saved.body["state"]["settings"]["reply_sync_interval_min"],
            "2"
        );
        assert_eq!(saved.body["state"]["settings"]["reply_sync_mode"], "full");
        assert_eq!(
            saved.body["state"]["settings"]["company_risk_mode"],
            "balanced"
        );

        let imp = dispatch(
            state.clone(),
            "POST",
            "/api/jobs/import",
            &json!({
                "runWebSearch": false,
                "jobs": [{
                    "external_id": "no-llm-1",
                    "job_title": "自动化测试工程师",
                    "company_name": "星云科技有限公司",
                    "city": "深圳",
                    "salary_range": "15-22K",
                    "company_intro": "专注企业协同与智能客服软件",
                    "jd_text": "负责 Python 自动化与接口测试，周末双休，五险一金全额。",
                    "welfare_tags": ["双休", "五险一金"],
                    "work_time_hint": "9:30-18:30 双休"
                }]
            })
            .to_string(),
        )
        .await;
        assert_eq!(imp.status, 200);
        let job = &imp.body["jobs"][0];
        let job_id = job["id"].as_i64().unwrap();
        assert_eq!(job["welfare_tags"], json!(["双休", "五险一金"]));
        assert_eq!(job["work_time_hint"], "9:30-18:30 双休");
        assert_eq!(job["match"]["greeting_templates"], json!([]));
        assert_eq!(job["custom_greeting"], "");

        let state_payload = dispatch(state.clone(), "GET", "/api/state", "").await;
        let slim = state_payload.body["jobs"]
            .as_array()
            .unwrap()
            .iter()
            .find(|j| j["id"] == job_id)
            .unwrap();
        assert_eq!(slim["welfare_tags"], json!(["双休", "五险一金"]));
        assert_eq!(slim["ai_enriched"], false);
        assert_eq!(slim["company_report_ready"], true);

        let detail = dispatch(state.clone(), "GET", &format!("/api/jobs/{job_id}"), "").await;
        assert_eq!(detail.status, 200);
        assert_eq!(
            detail.body["intel"]["company_report"]["generated_by"],
            "raw"
        );
        assert_eq!(
            detail.body["intel"]["company_report"]["business"],
            "专注企业协同与智能客服软件"
        );
        assert_eq!(
            detail.body["intel"]["company_report"]["work_schedule"],
            "9:30-18:30 双休"
        );

        let enrich = dispatch(
            state.clone(),
            "POST",
            &format!("/api/jobs/{job_id}/ai-enrich"),
            "{}",
        )
        .await;
        assert_eq!(enrich.status, 400);
        assert_eq!(
            enrich.body,
            json!({
                "ok": false,
                "requires_llm": true,
                "error": "请先在设置中配置 AI 模型"
            })
        );

        let suggest = dispatch(
            state.clone(),
            "POST",
            &format!("/api/jobs/{job_id}/chat/suggest"),
            &json!({ "messages": [{ "sender": "HR", "text": "方便发一份简历吗" }] }).to_string(),
        )
        .await;
        assert_eq!(suggest.status, 200);
        assert_eq!(
            suggest.body["advice"],
            json!({
                "used_llm": false,
                "requires_llm": true,
                "intent_label": "未配置 AI 模型",
                "strategy_tip": "配置 AI 模型后可结合对话记录实时生成高情商回复；未配置时可直接手写或选用个人常用语。",
                "templates": []
            })
        );
    });
    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn test_ai_enrich_happy_path_with_mock_llm() {
    let tmp = make_temp_dir("ai_enrich_happy_path");
    let db = Arc::new(Database::open_in_dir(&tmp).unwrap());
    db.set_setting("auto_ai_enrich_on_scrape", "false").unwrap();

    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let enrichment = json!({
        "rubric": { "core_responsibility": 35, "skill_match": 30, "business_seniority": 17 },
        "match_score": 1,
        "match_verdict": "强烈推荐",
        "match_reason": "职责与自动化测试经历高度匹配",
        "matched_points": ["接口自动化", "Python"],
        "gap_points": ["团队规模待确认"],
        "greeting": "你好，我有3年 Python 与 Playwright 自动化测试经验，想了解下团队目前的测试体系和业务方向。",
        "probe_questions": ["团队目前几位测试？", "双休和加班情况如何？", "接口自动化占比多少？"],
        "company_report": {
            "generated_by": "llm",
            "business": "企业协同软件",
            "profitability": "未知（未查到公开披露）",
            "team_size": "100-499人",
            "work_schedule": "双休",
            "welfare": "五险一金",
            "highlights": ["双休"],
            "red_flags": [],
            "sources": [{ "title": "模型杜撰链接", "url": "https://hallucinated.example.com", "kind": "business" }],
            "updated_at": "2026-01-01T00:00:00Z"
        }
    });
    let server = std::thread::spawn(move || {
        use std::io::Write;
        let (mut stream, _) = listener.accept().unwrap();
        let request = read_http_request(&mut stream);
        let content = enrichment.to_string();
        let body = json!({
            "choices": [{ "message": { "role": "assistant", "content": content } }]
        })
        .to_string();
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        stream.write_all(response.as_bytes()).unwrap();
        request
    });

    db.set_setting("llm_base_url", &format!("http://{addr}/v1"))
        .unwrap();
    db.set_setting("llm_model", "mock-model").unwrap();
    db.set_setting("llm_api_key", "mock-key").unwrap();
    db.upsert_resume(
        "A",
        &json!({
            "candidate_name": "测试候选人",
            "years_label": "3年",
            "summary": "负责企业协同软件的自动化与接口测试",
            "skills": ["Python", "Playwright"],
            "experiences": [{
                "company": "星云科技有限公司",
                "role": "测试工程师",
                "period": "2022-至今",
                "content": "负责 Python 接口自动化与回归测试"
            }],
            "projects": [],
            "education": [],
            "raw_text": "星云科技有限公司 3年 Python Playwright 接口自动化"
        }),
    )
    .unwrap();

    let state = Arc::new(AppState::new(db, Arc::new(NoopEventSink)));
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let imp = dispatch(
            state.clone(),
            "POST",
            "/api/jobs/import",
            &json!({
                "runWebSearch": false,
                "jobs": [{
                    "external_id": "ai-happy-1",
                    "job_title": "自动化测试工程师",
                    "company_name": "星云科技有限公司",
                    "city": "深圳",
                    "salary_range": "15-22K",
                    "scale": "100-499人",
                    "financing": "B轮",
                    "company_intro": "专注企业协同与智能客服软件",
                    "jd_text": "负责 Python 自动化与接口测试，周末双休，五险一金全额。",
                    "welfare_tags": ["双休", "五险一金"],
                    "work_time_hint": "9:30-18:30 双休"
                }]
            })
            .to_string(),
        )
        .await;
        assert_eq!(imp.status, 200);
        let job_id = imp.body["jobs"][0]["id"].as_i64().unwrap();

        let enriched = dispatch(
            state.clone(),
            "POST",
            &format!("/api/jobs/{job_id}/ai-enrich"),
            &json!({ "runWebSearch": false, "forceIntelRefresh": false }).to_string(),
        )
        .await;
        assert_eq!(enriched.status, 200, "{:?}", enriched.body);
        let job = &enriched.body["job"];
        assert_eq!(job["match_score"], 82);
        assert_eq!(job["match"]["all_assessment"]["score"],82);
        assert_eq!(job["match"]["score_scope"],"all");
        assert_eq!(job["match"]["ai_enriched"], true);
        assert_eq!(job["match"]["ai_verdict"], "强烈推荐");
        assert_eq!(
            job["match"]["ai_match_reason"],
            "职责与自动化测试经历高度匹配"
        );
        assert_eq!(job["match"]["matched_points"], json!(["接口自动化", "Python"]));
        assert_eq!(job["match"]["gap_points"], json!(["团队规模待确认"]));
        assert_eq!(
            job["match"]["ai_rubric"]["core_responsibility_max"],
            40
        );
        assert_eq!(job["match"]["ai_rubric"]["skill_match_max"], 35);
        assert_eq!(
            job["match"]["ai_rubric"]["business_seniority_max"],
            25
        );
        assert!(!job["custom_greeting"].as_str().unwrap().is_empty());
        assert_eq!(
            job["intel_json"]["company_report"]["generated_by"],
            "llm"
        );
        assert_eq!(
            job["intel_json"]["company_report"]["business"],
            "企业协同软件"
        );
        assert_eq!(
            job["intel_json"]["company_report"]["sources"],
            json!([]),
            "LLM-generated URLs absent from searched intel must be rejected"
        );

        let detail = dispatch(state.clone(), "GET", &format!("/api/jobs/{job_id}"), "").await;
        assert_eq!(detail.status, 200);
        assert_eq!(detail.body["match"]["ai_enriched"], true);
        assert_eq!(detail.body["match_score"], 82);
        assert_eq!(
            detail.body["intel"]["company_report"]["generated_by"],
            "llm"
        );

        let state_payload = dispatch(state.clone(), "GET", "/api/state", "").await;
        let slim = state_payload.body["jobs"]
            .as_array()
            .unwrap()
            .iter()
            .find(|j| j["id"] == job_id)
            .unwrap();
        assert_eq!(slim["ai_enriched"], true);
        assert_eq!(slim["ai_verdict"], "强烈推荐");
        assert_eq!(
            slim["ai_match_reason"],
            "职责与自动化测试经历高度匹配"
        );
        assert_eq!(slim["company_report_ready"], true);
    });
    let request = server.join().unwrap();
    assert!(request.contains("\"model\":\"mock-model\""), "{request}");
    assert!(request.contains("ratings") && request.contains("duties") && request.contains("deduction_reasons"));
    let _ = fs::remove_dir_all(&tmp);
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
    let balanced_out = evaluate_job_risk(&out_job, None, None, "balanced");
    let legacy_out = evaluate_job_risk(&out_job, None, None, "strict_bgcheck");
    assert_eq!(legacy_out["zone"], balanced_out["zone"]);
    assert_eq!(legacy_out["risk_score"], balanced_out["risk_score"]);
    assert!(balanced_out["evidence"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e.as_str().unwrap_or("").contains("真实打工人负面槽点")));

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
            "creditItems": [{ "title": "爱企查-示例科技有限公司", "snippet": "成立2019年 注册资本1000万 实缴1000万 参保人数 42人", "url": "https://aiqicha.baidu.com" }],
            "bizItems": [{ "title": "示例科技主营业务", "snippet": "示例科技主营企业协同软件，2023年营收增长并完成B轮融资", "url": "https://example.com/business" }],
            "bgItems": [],
            "repItems": [
                { "title": "示例科技口碑", "snippet": "示例科技双休，五险一金全额，有餐补和年终奖", "url": "https://example.com/welfare" },
                { "title": "示例科技劳动争议", "snippet": "有员工反馈单休强制加班并存在欠薪", "url": "https://example.com/reputation" }
            ]
        }),
    );
    assert_eq!(analyzed["hit_background_check"], false);
    assert!(analyzed["reputation"]["positive_tags"]
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v == "双休"));
    assert!(analyzed["reputation"]["negative_tags"]
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v.as_str().unwrap_or("").contains("欠薪")));
    assert_eq!(analyzed["credit"]["insured_count"], 42);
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
    assert!(greet.is_empty());
    assert_eq!(matched["custom_greeting"], "");
    assert_eq!(matched["greeting_templates"], json!([]));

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

    let settings = HashMap::new();
    let rt = tokio::runtime::Runtime::new().unwrap();
    let advice = rt.block_on(generate_contextual_replies(
        &job,
        &resume,
        &[],
        &settings,
        "",
    ));
    assert_eq!(
        advice,
        json!({
            "used_llm": false,
            "requires_llm": true,
            "intent_label": "未配置 AI 模型",
            "strategy_tip": "配置 AI 模型后可结合对话记录实时生成高情商回复；未配置时可直接手写或选用个人常用语。",
            "templates": []
        })
    );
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
        "assets": assets.iter().map(|asset| gh_asset(&asset["name"].as_str().unwrap().replace("1.0.0", "9.9.9"))).collect::<Vec<_>>()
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

fn gh_asset(name: &str) -> Value {
    json!({
        "name": name,
        "size": 12345,
        "sha256": "a".repeat(64),
        "url": format!("https://github.com/ShawnLi-code/OfferRouter/releases/download/v9.9.9/{name}"),
        "browser_download_url": format!("https://github.com/ShawnLi-code/OfferRouter/releases/download/v9.9.9/{name}"),
    })
}

#[test]
fn test_updater_incremental_manifest_platform_groups() {
    let win_assets = vec![
        gh_asset("OfferRouter_9.9.9_x64-setup.exe"),
        gh_asset("OfferRouter_9.9.9_x64_en-US.msi"),
        gh_asset("OfferRouter-portable-x64.exe"),
        gh_asset("OfferRouter-AI-x86_64-pc-windows-msvc.tar.gz"),
    ];
    let linux_assets = vec![
        gh_asset("OfferRouter_9.9.9_amd64.AppImage"),
        gh_asset("OfferRouter_9.9.9_amd64.deb"),
        gh_asset("offerrouter-linux-x64"),
        gh_asset("OfferRouter-AI-x86_64-unknown-linux-gnu.tar.gz"),
    ];
    let mac_arm_assets = vec![
        gh_asset("OfferRouter_9.9.9_aarch64.dmg"),
        gh_asset("OfferRouter-AI-aarch64-apple-darwin.tar.gz"),
    ];
    let mac_intel_assets = vec![
        gh_asset("OfferRouter_9.9.9_x64.dmg"),
        gh_asset("OfferRouter-AI-x86_64-apple-darwin.tar.gz"),
    ];

    let manifest = |assets: Vec<Value>| {
        json!({
            "tag": "v9.9.9",
            "version": "9.9.9",
            "name": "OfferRouter v9.9.9",
            "html_url": "https://github.com/ShawnLi-code/OfferRouter/releases/tag/v9.9.9",
            "published_at": "2026-12-23T00:00:00Z",
            "body": "Incremental release notes",
            "assets": assets,
        })
    };

    // Windows group published first: Windows can update, other platforms must stay quiet.
    let win_manifest = manifest(win_assets.clone());
    let win = crate::updater::parse_manifest_release_payload_for_platform(
        &win_manifest,
        "ShawnLi-code/OfferRouter",
        "1.2.6",
        "release-manifest",
        "installer",
        "windows",
        "x86_64",
    )
    .unwrap();
    assert_eq!(win["has_update"], true);
    assert_eq!(win["platform_asset_ready"], true);
    assert_eq!(win["waiting_for_platform"], false);
    assert_eq!(win["source"], "release-manifest");
    assert_eq!(win["asset"]["name"], "OfferRouter_9.9.9_x64-setup.exe");
    assert_eq!(win["asset"]["sha256"], "a".repeat(64));

    let win_portable = crate::updater::parse_manifest_release_payload_for_platform(
        &win_manifest,
        "ShawnLi-code/OfferRouter",
        "1.2.6",
        "release-manifest",
        "portable",
        "windows",
        "x86_64",
    )
    .unwrap();
    assert_eq!(win_portable["has_update"], true);
    assert_eq!(win_portable["asset"]["name"], "OfferRouter-portable-x64.exe");

    for (os, arch) in [("linux", "x86_64"), ("macos", "aarch64"), ("macos", "x86_64")] {
        let waiting = crate::updater::parse_manifest_release_payload_for_platform(
            &win_manifest,
            "ShawnLi-code/OfferRouter",
            "1.2.6",
            "release-manifest",
            if os == "macos" { "dmg" } else { "linux" },
            os,
            arch,
        )
        .unwrap();
        assert_eq!(waiting["has_update"], false, "must not advertise update for {os}/{arch}");
        assert_eq!(waiting["asset"], Value::Null);
        assert_eq!(waiting["platform_asset_ready"], false);
        assert_eq!(waiting["waiting_for_platform"], true);
    }

    // macOS arm64 and Intel dmg groups are independent: never cross-install the other arch.
    let arm_manifest = manifest(mac_arm_assets.clone());
    let arm = crate::updater::parse_manifest_release_payload_for_platform(
        &arm_manifest,
        "ShawnLi-code/OfferRouter",
        "1.2.6",
        "release-manifest",
        "dmg",
        "macos",
        "aarch64",
    )
    .unwrap();
    assert_eq!(arm["has_update"], true);
    assert_eq!(arm["asset"]["name"], "OfferRouter_9.9.9_aarch64.dmg");
    let intel_waiting = crate::updater::parse_manifest_release_payload_for_platform(
        &arm_manifest,
        "ShawnLi-code/OfferRouter",
        "1.2.6",
        "release-manifest",
        "dmg",
        "macos",
        "x86_64",
    )
    .unwrap();
    assert_eq!(intel_waiting["has_update"], false);
    assert_eq!(intel_waiting["asset"], Value::Null);
    assert_eq!(intel_waiting["waiting_for_platform"], true);
    assert!(crate::updater::select_release_asset_for_platform_and_arch(
        &mac_arm_assets,
        "macos",
        "x86_64",
        false
    )
    .is_none());

    let intel_manifest = manifest(mac_intel_assets.clone());
    let intel = crate::updater::parse_manifest_release_payload_for_platform(
        &intel_manifest,
        "ShawnLi-code/OfferRouter",
        "1.2.6",
        "release-manifest",
        "dmg",
        "macos",
        "x86_64",
    )
    .unwrap();
    assert_eq!(intel["has_update"], true);
    assert_eq!(intel["asset"]["name"], "OfferRouter_9.9.9_x64.dmg");
    assert!(crate::updater::select_release_asset_for_platform_and_arch(
        &mac_intel_assets,
        "macos",
        "aarch64",
        false
    )
    .is_none());

    // Linux group picks AppImage/deb/standalone, never the AI CLI tar.gz archive.
    let linux_manifest = manifest(linux_assets.clone());
    let linux = crate::updater::parse_manifest_release_payload_for_platform(
        &linux_manifest,
        "ShawnLi-code/OfferRouter",
        "1.2.6",
        "release-manifest",
        "linux",
        "linux",
        "x86_64",
    )
    .unwrap();
    assert_eq!(linux["has_update"], true);
    assert_eq!(linux["asset"]["name"], "OfferRouter_9.9.9_amd64.AppImage");
    let deb_only = vec![
        gh_asset("OfferRouter_9.9.9_amd64.deb"),
        gh_asset("OfferRouter-AI-x86_64-unknown-linux-gnu.tar.gz"),
    ];
    assert_eq!(
        crate::updater::select_release_asset_for_platform_and_arch(&deb_only, "linux", "x86_64", false)
            .unwrap()["name"],
        "OfferRouter_9.9.9_amd64.deb"
    );
    assert!(crate::updater::select_release_asset_for_platform_and_arch(
        &[gh_asset("OfferRouter-AI-x86_64-unknown-linux-gnu.tar.gz")],
        "linux",
        "x86_64",
        false
    )
    .is_none());
    assert!(crate::updater::select_release_asset_for_platform_and_arch(
        &linux_assets,
        "linux",
        "aarch64",
        false
    )
    .is_none());

    // Empty/unfinished manifest must not synthesize asset URLs from the tag.
    let empty_manifest = manifest(vec![]);
    let empty = crate::updater::parse_manifest_release_payload_for_platform(
        &empty_manifest,
        "ShawnLi-code/OfferRouter",
        "1.2.6",
        "release-manifest",
        "installer",
        "windows",
        "x86_64",
    )
    .unwrap();
    assert_eq!(empty["has_update"], false);
    assert_eq!(empty["asset"], Value::Null);
    assert_eq!(empty["waiting_for_platform"], true);

    // Asset without a usable download URL is not considered ready.
    let mut no_url = gh_asset("OfferRouter_9.9.9_x64-setup.exe");
    no_url.as_object_mut().unwrap().remove("url");
    no_url.as_object_mut().unwrap().remove("browser_download_url");
    let no_url_manifest = manifest(vec![no_url]);
    let no_url_res = crate::updater::parse_manifest_release_payload_for_platform(
        &no_url_manifest,
        "ShawnLi-code/OfferRouter",
        "1.2.6",
        "release-manifest",
        "installer",
        "windows",
        "x86_64",
    )
    .unwrap();
    assert_eq!(no_url_res["has_update"], false);
    assert_eq!(no_url_res["asset"], Value::Null);

    // Complete legacy-style manifest still works for every platform/arch.
    let all_assets = vec![
        gh_asset("OfferRouter_9.9.9_x64-setup.exe"),
        gh_asset("OfferRouter-portable-x64.exe"),
        gh_asset("OfferRouter_9.9.9_aarch64.dmg"),
        gh_asset("OfferRouter_9.9.9_x64.dmg"),
        gh_asset("OfferRouter_9.9.9_amd64.AppImage"),
    ];
    let full_manifest = manifest(all_assets);
    for (os, arch, expected) in [
        ("windows", "x86_64", "OfferRouter_9.9.9_x64-setup.exe"),
        ("macos", "aarch64", "OfferRouter_9.9.9_aarch64.dmg"),
        ("macos", "x86_64", "OfferRouter_9.9.9_x64.dmg"),
        ("linux", "x86_64", "OfferRouter_9.9.9_amd64.AppImage"),
    ] {
        let res = crate::updater::parse_manifest_release_payload_for_platform(
            &full_manifest,
            "ShawnLi-code/OfferRouter",
            "1.2.6",
            "release-manifest",
            "installer",
            os,
            arch,
        )
        .unwrap();
        assert_eq!(res["has_update"], true);
        assert_eq!(res["asset"]["name"], expected);
        assert_eq!(res["waiting_for_platform"], false);
    }

    // Same version remains up to date.
    let current_manifest = manifest(win_assets.clone());
    let current = crate::updater::parse_manifest_release_payload_for_platform(
        &current_manifest,
        "ShawnLi-code/OfferRouter",
        "9.9.9",
        "release-manifest",
        "installer",
        "windows",
        "x86_64",
    )
    .unwrap();
    assert_eq!(current["has_update"], false);
    assert_eq!(current["waiting_for_platform"], false);

    // Apply-time defense-in-depth rejects other architectures/artifacts.
    assert!(crate::updater::is_asset_compatible_with_platform(
        "OfferRouter_9.9.9_x64.dmg",
        "macos",
        "x86_64"
    ));
    assert!(!crate::updater::is_asset_compatible_with_platform(
        "OfferRouter_9.9.9_aarch64.dmg",
        "macos",
        "x86_64"
    ));
    assert!(crate::updater::is_asset_compatible_with_platform(
        "OfferRouter_9.9.9_aarch64.dmg",
        "macos",
        "aarch64"
    ));
    assert!(!crate::updater::is_asset_compatible_with_platform(
        "OfferRouter_9.9.9_x64.dmg",
        "macos",
        "aarch64"
    ));
    assert!(!crate::updater::is_asset_compatible_with_platform(
        "OfferRouter-AI-x86_64-unknown-linux-gnu.tar.gz",
        "linux",
        "x86_64"
    ));
    assert!(!crate::updater::is_asset_compatible_with_platform(
        "OfferRouter_9.9.9_arm64-setup.exe",
        "windows",
        "x86_64"
    ));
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
fn test_boss_multiline_sync() {
    let tmp = make_temp_dir("boss-thread");
    let db = Database::open_in_dir(&tmp).unwrap();
    let item = normalize_boss_chat_item(&json!({
        "external_id":"test-job","company_name":"虚构公司","job_title":"测试","hr_replied":true,
        "last_msg":"主要做业务系统测试","unread_count":2,
        "thread":{"contextComplete":true,"messages":[
            {"peer":"p","id":"1","sender":"ME","text":"您好"},
            {"peer":"p","id":"2","sender":"HR","kind":"resume_request","text":"请发简历"},
            {"peer":"p","id":"3","sender":"HR","text":"主要做业务系统测试"}
        ]}
    }));
    let run = || reconcile_platform_items(&db, "boss", std::slice::from_ref(&item), "test");
    let rec = run();
    let replies:Vec<_> = rec["newEvents"].as_array().unwrap().iter().filter(|e| e["event_type"]=="NEW_REPLY").collect();
    assert_eq!(replies.len(),2);
    assert!(replies[0]["summary"].as_str().unwrap().contains("索要简历"));
    assert!(run()["newEvents"].as_array().unwrap().is_empty());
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
        "last_sender": "HR",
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

    for sender in ["SYSTEM", "ME", "UNKNOWN"] {
        let preview = normalize_zhaopin_item(&json!({
            "last_msg": "已发送附件简历", "last_sender": sender, "unread_count": 1
        }));
        assert_eq!(preview["mapped_status"], "DELIVERED");
        assert_eq!(preview["hr_replied"], false);
    }
    // A verified HR message can also have an unread badge.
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

    let mut preview = json!({"company_name":"测试预览公司","job_title":"测试岗位",
        "last_msg":"可以安排面试吗","unread_count":1});
    let first = reconcile_platform_items(&db, "zhaopin", &[normalize_zhaopin_item(&preview)], "Profile 1");
    assert_eq!(first["newEvents"][0]["event_type"], "UNREAD_INCREASED");
    preview["last_sender"] = json!("HR");
    preview["last_msg"] = json!("方便联系吗");
    let mut unknown = preview.clone();
    unknown["last_sender"] = json!("UNKNOWN");
    reconcile_platform_items(&db, "zhaopin", &[normalize_zhaopin_item(&unknown)], "Profile 1");
    let verified = reconcile_platform_items(&db, "zhaopin", &[normalize_zhaopin_item(&preview)], "Profile 1");
    assert_eq!(verified["newEvents"][0]["event_type"], "NEW_REPLY");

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
            r#"{"llm_api_key":"mock_secret_key_12345","home_address":"某测试园区","auto_ai_enrich_on_scrape":"false"}"#,
        )
        .await;
        assert_eq!(set_res.status, 200);
        assert_eq!(set_res.body["state"]["settings"]["llm_api_key"], "******");
        assert_eq!(set_res.body["state"]["settings"]["has_llm_key"], true);
        assert_eq!(
            set_res.body["state"]["settings"]["auto_ai_enrich_on_scrape"],
            "false"
        );

        // Apply preset & import jobs
        let preset_res = dispatch(
            state.clone(),
            "POST",
            "/api/profile/apply-preset",
            &json!({
                "job_profile_preset": "qa_ai",
                "company_risk_mode": "balanced",
                "home_city":"广州", "home_address":"示例站", "amap_api_key":"mock-map-only",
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
        assert_eq!(preset_res.body["state"]["settings"]["home_city"], "广州");
        assert_eq!(preset_res.body["state"]["settings"]["amap_api_key"], "******");
        assert!(!preset_res.body.to_string().contains("mock-map-only"));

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
                        "jd_text": "负责 AI 外呼与 ASR/TTS 语音交互测试，熟悉 Python/Playwright。",
                        "welfare_tags": ["双休", "五险一金"],
                        "work_time_hint": "9:30-18:30 双休"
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
        assert_eq!(detail.body["match"]["greeting_templates"], json!([]));
        assert_eq!(detail.body["custom_greeting"], "");
        assert_eq!(detail.body["welfare_tags"], json!(["双休", "五险一金"]));
        assert_eq!(detail.body["work_time_hint"], "9:30-18:30 双休");
        assert_eq!(detail.body["intel"]["company_report"]["generated_by"], "raw");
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

        // Clear the mock key: AI-only endpoints must return a structured requires_llm response.
        let clear_key = dispatch(
            state.clone(),
            "POST",
            "/api/settings",
            r#"{"llm_api_key":""}"#,
        )
        .await;
        assert_eq!(clear_key.status, 200);
        assert_eq!(clear_key.body["state"]["settings"]["has_llm_key"], false);
        let enrich_no_llm = dispatch(
            state.clone(),
            "POST",
            &format!("/api/jobs/{j1_id}/ai-enrich"),
            "{}",
        )
        .await;
        assert_eq!(enrich_no_llm.status, 400);
        assert_eq!(enrich_no_llm.body["requires_llm"], true);
        assert_eq!(enrich_no_llm.body["error"], "请先在设置中配置 AI 模型");

        // Chat suggest works offline
        let suggest = dispatch(
            state.clone(),
            "POST",
            &format!("/api/jobs/{j1_id}/chat/suggest"),
            r#"{"customHint":"方便发一份简历吗？"}"#,
        )
        .await;
        assert_eq!(suggest.status, 200);
        assert_eq!(suggest.body["advice"]["requires_llm"], true);
        assert_eq!(suggest.body["advice"]["templates"], json!([]));
        assert_eq!(suggest.body["advice"]["intent_label"], "未配置 AI 模型");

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

#[test]
fn test_fetch_models_accepts_llm_prefixed_fields_before_save_and_overrides_saved() {
    use std::io::{Read, Write};
    use std::net::TcpListener;

    let spawn_models_server = |model_id: &'static str| -> (String, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 4096];
                let _ = stream.read(&mut buf);
                let body = format!(r#"{{"data":[{{"id":"{model_id}"}},{{"id":"alpha-model"}}]}}"#);
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });
        (format!("http://127.0.0.1:{}/v1", addr.port()), handle)
    };

    let tmp = make_temp_dir("fetch_models_llm_prefix_contract");
    let db = Arc::new(Database::open_in_dir(&tmp).unwrap());
    let state = Arc::new(AppState::new(db.clone(), Arc::new(NoopEventSink)));
    let rt = tokio::runtime::Runtime::new().unwrap();

    // Case 1: Fresh unsaved DB -> form sends llm_base_url & llm_api_key directly before save
    let (url_a, th_a) = spawn_models_server("unsaved-provider-a-model");
    rt.block_on(async {
        let res = dispatch(
            state.clone(),
            "POST",
            "/api/settings/fetch-models",
            &json!({ "llm_base_url": url_a, "llm_api_key": "mock_key_unsaved" }).to_string(),
        )
        .await;
        assert_eq!(res.status, 200, "fetch-models must accept llm_base_url + llm_api_key before save: {:?}", res.body);
        let models = res.body["models"].as_array().unwrap();
        assert!(models.iter().any(|v| v.as_str() == Some("unsaved-provider-a-model")));
    });
    let _ = th_a.join();

    // Case 2: DB already has saved provider A -> switching form to provider B before save must query B, not stale A
    let _ = db.set_setting("llm_base_url", "http://127.0.0.1:9/v1");
    let _ = db.set_setting("llm_api_key", "mock_old_key_a");
    let (url_b, th_b) = spawn_models_server("switched-provider-b-model");
    rt.block_on(async {
        let res = dispatch(
            state.clone(),
            "POST",
            "/api/settings/fetch-models",
            &json!({ "llm_base_url": url_b, "llm_api_key": "mock_new_key_b" }).to_string(),
        )
        .await;
        assert_eq!(res.status, 200, "fetch-models must prefer form llm_base_url/llm_api_key over stale saved DB: {:?}", res.body);
        let models = res.body["models"].as_array().unwrap();
        assert!(models.iter().any(|v| v.as_str() == Some("switched-provider-b-model")));
    });
    let _ = th_b.join();

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn test_extract_json_object_and_mojibake_query_repair() {
    // 1) Reasoning <think> wrapper + fenced JSON + escaped braces inside strings
    let thinking_raw = "<think>\n分析岗位：需要 {\"key\": \"brace\"}\n</think>\n```json\n{\"match_score\":88,\"greeting\":\"您好，看到贵司的{AI测试}岗位很契合。\",\"probe_questions\":[\"团队测试框架用什么？\"]}\n```";
    let parsed = crate::llm::extract_json_object(thinking_raw).expect("should parse JSON after think block");
    assert_eq!(parsed["match_score"], 88);
    assert!(parsed["greeting"].as_str().unwrap().contains("{AI测试}"));

    // 2) Truncated JSON returns clear Chinese diagnostic instead of cryptic EOF line/col
    let truncated = "{\"match_score\": 82, \"greeting\": \"您好，我对贵司";
    let err = crate::llm::extract_json_object(truncated).unwrap_err();
    assert!(err.contains("截断"), "expected truncation error, got: {err}");

    // 3) Historical GBK-as-UTF8 mojibake query sanitization & DB auto-repair
    assert_eq!(crate::db::sanitize_mojibake_query("AIÖò\u{FFFD}\u{FFFD}\u{FFFD}"), "AI应用测试");
    assert_eq!(crate::db::sanitize_mojibake_query("Python\u{FFFD}2\u{FFFD}\u{FFFD}"), "Python自动化测试");
    assert_eq!(crate::db::sanitize_mojibake_query("AI\u{FFFD}\u{FFFD}t"), "AI测试");
    assert_eq!(crate::db::sanitize_mojibake_query("AI应用测试"), "AI应用测试");

    let tmp = make_temp_dir("mojibake_repair");
    {
        let db = Database::open_in_dir(&tmp).unwrap();
        let _ = db.upsert_job(&json!({
            "external_id": "mb-1",
            "job_title": "AI测试工程师",
            "company_name": "示例公司",
            "matched_query": "AIÖò\u{FFFD}\u{FFFD}\u{FFFD}",
            "filter_status": "PASS"
        }));
    }
    let db2 = Database::open_in_dir(&tmp).unwrap();
    let telemetry = db2.get_scrape_telemetry();
    let kws = telemetry["by_keyword"].as_array().unwrap();
    assert!(
        kws.iter().all(|row| !row["keyword"].as_str().unwrap_or("").contains('\u{FFFD}')),
        "reopened DB must have zero mojibake queries in telemetry: {kws:?}"
    );
    assert!(kws.iter().any(|row| row["keyword"] == "AI应用测试"));
    // Verify per-day keyword drill-down is populated
    let by_day = telemetry["by_day"].as_array().unwrap();
    assert!(!by_day.is_empty());
    assert_eq!(by_day[0]["keyword_count"], 1);
    assert_eq!(by_day[0]["keywords"][0]["keyword"], "AI应用测试");

    // Verify GitHub CI email containing "OfferRouter" is NOT misclassified as an interview invite
    let gh_ci_mail = json!({
        "sender": "ShawnLi <notifications@github.com>",
        "subject": "[ShawnLi-code/offerrouter-site] Run failed: Sync Latest OfferRouter Release",
        "snippet": "Workflow run failed",
        "unread": true
    });
    assert!(
        classify_recruit_email(&gh_ci_mail).is_none(),
        "GitHub CI notification email must not be classified as a recruitment email"
    );
    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn test_amap_commute_parsers_and_decoupled_ai_scopes() {
    // 1) Amap Haversine (Guangzhou Tianhe -> Shenzhen Nanshan ~104km) & transit parser
    let gz_sz_m = crate::commute::haversine_meters(113.3245, 23.1353, 113.9304, 22.5333);
    assert!(gz_sz_m > 85_000.0 && gz_sz_m < 120_000.0, "expected ~91km, got {gz_sz_m}");

    let mock_transit = json!({
        "status": "1",
        "route": {
            "transits": [{
                "distance": "12400",
                "duration": "2100",
                "walking_distance": "680",
                "cost": "4.0",
                "segments": [
                    { "bus": { "buslines": [{ "name": "地铁3号线(天河客运站--番禺广场)" }] } },
                    { "bus": { "buslines": [{ "name": "地铁1号线(广州东站--西塱)" }] } }
                ]
            }]
        }
    });
    let parsed_input = crate::commute::parse_amap_transit_input(&mock_transit, 9500.0)
        .expect("should parse amap transit");
    let metrics = calculate_commute_metrics(&parsed_input, "transit");
    assert_eq!(metrics["status"], "DONE");
    assert_eq!(metrics["effective_min"], 35);
    assert_eq!(metrics["price_yuan"], 4);
    assert_eq!(metrics["metro_lines"], json!(["地铁3号线", "地铁1号线"]));

    // 2) Amap key masking + requires_amap_key diagnostic + 3 strictly isolated AI scopes
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let server_handle = thread::spawn(move || {
        for _ in 0..3 {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 16384];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req_str = String::from_utf8_lossy(&buf[..n]);
                let content_json = if req_str.contains("仅根据下方 Boss 原始信息与联网检索片段提炼企业背调报告") {
                    json!({
                        "company_report": {
                            "generated_by": "llm",
                            "business": "AI 提炼主营业务：测试平台研发",
                            "profitability": "B轮融资",
                            "team_size": "200人",
                            "work_schedule": "双休",
                            "welfare": "五险一金",
                            "highlights": ["技术氛围好"],
                            "red_flags": ["暂无明显避雷"],
                            "sources": []
                        }
                    })
                    .to_string()
                } else if req_str.contains("只做岗位匹配评估") && req_str.contains("interview_questions") {
                    json!({
                        "rubric": { "core_responsibility": 32, "skill_match": 28, "business_seniority": 20 },
                        "match_score": 80,
                        "match_verdict": "强烈推荐",
                        "match_reason": "测试自动化经历高度匹配",
                        "matched_points": ["Python自动化", "接口测试"],
                        "gap_points": ["待确认业务线"],
                        "probe_questions": ["问题1", "问题2", "问题3"], "interview_questions": ["案例1", "案例2", "案例3"]
                    })
                    .to_string()
                } else {
                    json!({ "greeting": "您好！我想应聘软件测试工程师，有5年软件测试与Python自动化实战经验，想了解下团队的测试重点，期待进一步交流。" }).to_string()
                };
                let resp_body = json!({
                    "choices": [{ "message": { "content": content_json } }]
                })
                .to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    resp_body.len(),
                    resp_body
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        }
    });

    let tmp = make_temp_dir("decoupled_ai_amap");
    let db = Arc::new(Database::open_in_dir(&tmp).unwrap());
    db.set_setting("llm_base_url", &format!("http://{addr}/v1")).unwrap();
    db.set_setting("llm_model", "mock-model-v1").unwrap();
    db.set_setting("llm_api_key", "mock_secret_key").unwrap();
    db.set_setting("home_address", "广州市天河体育中心").unwrap();
    db.set_setting("home_city", "广州").unwrap();
    db.upsert_resume("A", &json!({
        "candidate_name": "测试样例",
        "years_label": "5年",
        "summary": "5年软件测试与Python自动化实战经验",
        "skills": ["软件测试", "Python", "自动化", "接口测试"],
        "raw_text": "5年软件测试与Python自动化实战经验"
    })).unwrap();
    let (jid, _) = db.upsert_job(&json!({
        "external_id": "scope-iso-1",
        "match": {"all_assessment":{"score":74}},
        "job_title": "AI测试工程师",
        "company_name": "星云样例科技",
        "salary_range": "15-22K",
        "city": "广州",
        "match_score": 96,
        "custom_greeting": "原始手动招呼语",
        "jd_text": "负责软件测试与Python自动化接口测试",
        "filter_status": "PASS"
    })).unwrap();

    let state = Arc::new(AppState::new(db, Arc::new(NoopEventSink)));
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        // Without amap_api_key -> returns clear requires_amap_key error (no silent null)
        let comm_no_key = dispatch(state.clone(), "POST", &format!("/api/jobs/{jid}/commute"), "{}").await;
        assert_eq!(comm_no_key.status, 400);
        assert_eq!(comm_no_key.body["requires_amap_key"], true);

        let (remote, _) = state.db.upsert_job(&json!({
            "external_id":"scope-remote", "company_name":"模拟异地公司", "job_title":"测试", "city":"深圳 福田区"
        })).unwrap();
        let remote_resp = dispatch(state.clone(), "POST", &format!("/api/jobs/{remote}/commute"), "{}").await;
        assert_eq!(remote_resp.status, 200);
        assert_eq!(remote_resp.body["job"]["commute"]["status"], "CROSS_CITY");
        assert_eq!(remote_resp.body["provider"], "none");
        let batch = dispatch(state.clone(), "POST", "/api/jobs/enrich-commute", &json!({"jobIds":[remote], "force":true}).to_string()).await;
        assert_eq!(batch.body["skipped"], 1);
        assert_eq!(batch.body["updated"], 0);
        let mixed = dispatch(state.clone(), "POST", "/api/jobs/enrich-commute", &json!({"jobIds":[remote,jid]}).to_string()).await;
        assert_eq!(mixed.body["requires_amap_key"],true);
        // Save amap_api_key -> masked as "******" and has_amap_key=true
        let save_amap = dispatch(state.clone(), "POST", "/api/settings", r#"{"amap_api_key":"mock_amap_key_001"}"#).await;
        assert_eq!(save_amap.status, 200);
        assert_eq!(save_amap.body["state"]["settings"]["amap_api_key"], "******");
        assert_eq!(save_amap.body["state"]["settings"]["has_amap_key"], true);

        // Scope 1: intel ONLY -> must NOT touch match_score (96), ai_enriched (false), or custom_greeting!
        let r_intel = dispatch(
            state.clone(),
            "POST",
            &format!("/api/jobs/{jid}/ai-enrich"),
            r#"{"scope":"intel","runWebSearch":false}"#,
        ).await;
        assert_eq!(r_intel.status, 200);
        assert_eq!(r_intel.body["job"]["match_score"], 96);
        assert_eq!(r_intel.body["job"]["custom_greeting"], "原始手动招呼语");
        assert_eq!(r_intel.body["job"]["match"]["ai_enriched"].as_bool().unwrap_or(false), false);
        assert_eq!(r_intel.body["job"]["intel_json"]["company_report"]["generated_by"], "llm");
        assert_eq!(r_intel.body["job"]["intel_json"]["company_report"]["business"], "AI 提炼主营业务：测试平台研发");
        // Verify hydrated `intel` field is returned directly so frontend card updates immediately!
        assert_eq!(r_intel.body["job"]["intel"]["company_report"]["generated_by"], "llm");
        assert_eq!(r_intel.body["job"]["intel"]["company_report"]["business"], "AI 提炼主营业务：测试平台研发");

        // Scope 2: analysis ONLY -> updates match_score (80), rule_score (96), probes (3); must NOT overwrite greeting or intel!
        let r_ana = dispatch(
            state.clone(),
            "POST",
            &format!("/api/jobs/{jid}/ai-enrich"),
            r#"{"scope":"analysis"}"#,
        ).await;
        assert_eq!(r_ana.status, 200);
        assert_eq!(r_ana.body["job"]["match_score"], 80);
        assert_eq!(r_ana.body["job"]["match"]["rule_score"], 96);
        assert_eq!(r_ana.body["job"]["match"]["ai_enriched"], true);
        assert_eq!(r_ana.body["job"]["match"]["analysis_assessment"]["score"], 80);
        assert_eq!(r_ana.body["job"]["match"]["all_assessment"]["score"], 74);
        assert_eq!(r_ana.body["job"]["match"]["score_scope"], "analysis");
        assert_eq!(r_ana.body["job"]["match"]["analysis_assessment"]["deductions"][0]["lost"], 8);
        assert_eq!(r_ana.body["job"]["match"]["ai_interview_questions"][0], "案例1");
        assert_eq!(r_ana.body["job"]["match"]["ai_probe_questions"].as_array().unwrap().len(), 3);
        assert_eq!(r_ana.body["job"]["custom_greeting"], "原始手动招呼语");
        assert_eq!(r_ana.body["job"]["intel_json"]["company_report"]["business"], "AI 提炼主营业务：测试平台研发");

        // Scope 3: greeting ONLY -> updates custom_greeting; preserves score (80) & intel!
        let r_greet = dispatch(
            state.clone(),
            "POST",
            &format!("/api/jobs/{jid}/ai-enrich"),
            r#"{"scope":"greeting"}"#,
        ).await;
        assert_eq!(r_greet.status, 200);
        assert!(r_greet.body["job"]["custom_greeting"].as_str().unwrap().contains("Python自动化"));
        assert_eq!(r_greet.body["job"]["match_score"], 80);
        assert_eq!(r_greet.body["job"]["intel_json"]["company_report"]["business"], "AI 提炼主营业务：测试平台研发");
    });

    let _ = server_handle.join();
    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn native_delivery_resolves_desktop_templates_without_reviving_cleared_text() {
    use crate::api::native_delivery_args;
    for platform in ["zhaopin", "liepin", "job51", "nowcoder"] {
        let job = json!({
            "platform":platform, "company_name":"虚构甲公司", "job_title":"测试岗",
            "custom_greeting":"岗位草稿", "match":{"greeting_templates":[
                {"key":"first","text":"首条模板"}, {"key":"brief","text":"简短模板"}
            ]}
        });
        for (body, expected) in [
            (json!({"templateStyle":"brief"}), "简短模板"),
            (json!({"templateStyle":"auto"}), "岗位草稿"),
            (json!({"templateStyle":"brief","greetingText":" 手写 "}), "手写"),
            (json!({"greetingText":"   ","templateStyle":"brief"}), "简短模板"),
            (json!({"greetingText":""}), ""),
            (json!({"templateStyle":"  "}), ""),
            (json!({}), ""),
        ] {
            let args = native_delivery_args(&job, &body, "Demo", true, true);
            assert_eq!(args["greetingText"], expected);
            let bind = platform != "zhaopin" && !expected.is_empty();
            assert_eq!(args["strictBatch"], bind);
            assert_eq!(args["bindDesktop"], bind);
            if bind {
                assert_eq!(args["batchTarget"]["greetingText"], expected);
                assert_eq!(args["batchTarget"]["job_title"], job["job_title"]);
                assert_eq!(args["batchTarget"]["company_name"], job["company_name"]);
            } else {
                assert!(args["batchTarget"].is_null());
            }
        }
        let plan = json!({"batchTarget":{"greetingText":"已确认文案","id":1},
            "chatGuard":{"accountId":"demo","resumeId":"demo-r"},"greetingText":"已确认文案"});
        let args = native_delivery_args(&job, &plan, "Demo", true, false);
        assert_eq!(args["batchTarget"], plan["batchTarget"]);
        assert_eq!(args["chatGuard"], plan["chatGuard"]);
        assert_eq!(args["strictBatch"], true);
        assert_eq!(args["bindDesktop"], false);
        let prefill = native_delivery_args(&job, &json!({"templateStyle":"brief"}), "Demo", false, true);
        assert_eq!(prefill["bindDesktop"], false);
    }
}

#[tokio::test]
async fn native_delivery_unknown_is_locked_and_distinct_from_handoff() {
    use crate::api::{native_delivery_args, record_native_delivery};
    let tmp = make_temp_dir("native_receipts");
    let db = Arc::new(Database::open_in_dir(&tmp).unwrap());
    let state = Arc::new(AppState::new(db.clone(), Arc::new(NoopEventSink)));
    state.mark_desktop_mode();
    let (empty, _) = db.upsert_job(&json!({
        "platform":"liepin", "company_name":"虚构无模板企业", "job_title":"测试岗"
    })).unwrap();
    let missing = dispatch(state.clone(), "POST", &format!("/api/jobs/{empty}/deliver"),
        r#"{"templateStyle":"auto","autoSend":true}"#).await;
    assert_eq!(missing.status, 400);
    assert!(db.list_delivery_logs(1).is_empty());
    assert_eq!(db.get_job_by_id(empty).unwrap()["status"], "NEW");
    for (status, applied, sent, expected, action) in [
        ("UNKNOWN", false, false, "UNKNOWN", "ZHAOPIN_APPLY"),
        ("PREPARED_HANDOFF", false, false, "PREPARED", "PREFILL_HANDOFF"),
        ("SENT", true, true, "DELIVERED", "ZHAOPIN_APPLY"),
        ("UNKNOWN_TEXT", true, false, "DELIVERED", "ZHAOPIN_APPLY"),
    ] {
        let (id, _) = db.upsert_job(&json!({
            "external_id":status, "platform":"zhaopin", "company_name":format!("虚构企业{status}"),
            "job_title":"离线测试", "custom_greeting":"自动模板原文",
        })).unwrap();
        let job = db.get_job_by_id(id).unwrap();
        let args = native_delivery_args(&job, &json!({"templateStyle":"auto"}), "Profile 1", status != "PREPARED_HANDOFF", true);
        let receipt = json!({"status":status,"submitted":status!="PREPARED_HANDOFF",
            "applied":applied,"textSent":sent,"message":"模拟平台回执"});
        record_native_delivery(&db, &job, &args, "ZHAOPIN_APPLY", &receipt).unwrap();
        let log = db.list_delivery_logs(1).pop().unwrap();
        assert_eq!(log["status"], expected);
        assert_eq!(log["action"], action);
        assert_eq!(log["text_sent"], sent);
        assert_eq!(log["greeting_text"], if sent { "自动模板原文" } else { "" });
        assert_eq!(db.get_job_by_id(id).unwrap()["status"], if applied { "DELIVERED" } else { "PREPARED" });
        if status == "UNKNOWN" {
            assert!(log["detail"].as_str().unwrap().contains("人工核实，禁止重复投递"));
            let wrong = dispatch(state.clone(), "POST", &format!("/api/jobs/{id}/deliver"), r#"{"profileId":"Demo"}"#).await;
            assert_eq!(wrong.status, 403);
            let retry = dispatch(state.clone(), "POST", &format!("/api/jobs/{id}/deliver"), r#"{"profileId":"Profile 1"}"#).await;
            assert_eq!(retry.status, 409);
            assert_eq!(retry.body["code"], "UNKNOWN_RECEIPT_PENDING");
            assert_eq!(db.list_delivery_logs(2).len(), 1);
        } else {
            assert_eq!(log["detail"], "模拟平台回执");
        }
    }
    drop(state);
    drop(db);
    fs::remove_dir_all(tmp).unwrap();
}

#[test]
fn test_sync_logs_do_not_consume_daily_delivery_quota() {
    let tmp = std::env::temp_dir().join(format!(
        "offerrouter_quota_sync_{}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&tmp);
    fs::create_dir_all(&tmp).unwrap();
    let db = Database::open_in_dir(&tmp).unwrap();
    let (jid, _) = db
        .upsert_job(&json!({
            "external_id": "quota-sync-test-1",
            "job_title": "测试岗",
            "company_name": "测试同步企业",
            "platform": "boss"
        }))
        .unwrap();

    // Sync/import actions must NOT consume today's outbound greeting quota
    for action in ["BOSS_HISTORY_SYNC", "PLATFORM_SYNC", "PLATFORM_IMPORT", "EMAIL_DRAFT_IMPORT"] {
        db.insert_delivery_log(&json!({
            "job_id": jid,
            "company_name": "测试同步企业",
            "job_title": "测试岗",
            "profile_id": "Profile 1",
            "platform": "boss",
            "action": action,
            "greeting_text": "同步历史消息",
            "status": "SENT",
            "detail": "sync",
        }))
        .unwrap();
    }
    assert_eq!(db.count_today_deliveries("Profile 1"), 0);

    // Real outbound delivery DOES increment today's quota
    db.insert_delivery_log(&json!({
        "job_id": jid,
        "company_name": "真实投递企业",
        "job_title": "测试岗",
        "profile_id": "Profile 1",
        "platform": "boss",
        "action": "AUTO_SEND",
        "greeting_text": "您好！",
        "status": "DELIVERED",
        "detail": "ok",
    }))
    .unwrap();
    assert_eq!(db.count_today_deliveries("Profile 1"), 1);

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn test_locale_parse_env_order_and_resolution() {
    use crate::locale::{
        detect_locale_from_env, normalize_ui_locale_pref, parse_locale_tag, resolve_ui_locale,
    };
    use std::collections::HashMap;

    // Single locale-tag parsing -> "zh-CN" | "en" | None (undetermined)
    assert_eq!(parse_locale_tag("zh_CN.UTF-8"), Some("zh-CN"));
    assert_eq!(parse_locale_tag("zh-CN"), Some("zh-CN"));
    assert_eq!(parse_locale_tag("zh_TW"), Some("zh-CN"));
    assert_eq!(parse_locale_tag("zh_HK"), Some("zh-CN"));
    assert_eq!(parse_locale_tag("ZH-HANS"), Some("zh-CN"));
    assert_eq!(parse_locale_tag("zh"), Some("zh-CN"));
    assert_eq!(parse_locale_tag("zh-Hant-TW"), Some("zh-CN"));
    assert_eq!(parse_locale_tag("zh_SG.utf8"), Some("zh-CN"));
    assert_eq!(parse_locale_tag("en_US.UTF-8"), Some("en"));
    assert_eq!(parse_locale_tag("en-US"), Some("en"));
    assert_eq!(parse_locale_tag("en"), Some("en"));
    assert_eq!(parse_locale_tag("C"), Some("en"));
    assert_eq!(parse_locale_tag("POSIX"), Some("en"));
    assert_eq!(parse_locale_tag("fr_FR.UTF-8"), Some("en"));
    assert_eq!(parse_locale_tag("de-DE"), Some("en"));
    assert_eq!(parse_locale_tag("C.UTF-8"), Some("en"));
    assert_eq!(parse_locale_tag(""), None);
    assert_eq!(parse_locale_tag("   "), None);

    // POSIX env order: LC_ALL > LC_MESSAGES > LANG; empty values fall through
    let env = |vars: &[(&str, &str)]| -> Option<&'static str> {
        let map: HashMap<String, String> = vars
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        detect_locale_from_env(|k| map.get(k).cloned())
    };
    assert_eq!(env(&[]), None);
    assert_eq!(env(&[("LANG", "zh_CN.UTF-8")]), Some("zh-CN"));
    assert_eq!(env(&[("LANG", "en_US.UTF-8")]), Some("en"));
    assert_eq!(
        env(&[("LC_MESSAGES", "en_US"), ("LANG", "zh_CN.UTF-8")]),
        Some("en")
    );
    assert_eq!(
        env(&[("LC_ALL", "C"), ("LC_MESSAGES", "zh_CN"), ("LANG", "zh_CN.UTF-8")]),
        Some("en")
    );
    assert_eq!(
        env(&[("LC_ALL", "zh_CN.UTF-8"), ("LANG", "en_US.UTF-8")]),
        Some("zh-CN")
    );
    assert_eq!(
        env(&[("LC_ALL", "en_US.UTF-8"), ("LC_MESSAGES", "zh_CN")]),
        Some("en")
    );
    assert_eq!(env(&[("LC_ALL", ""), ("LANG", "en_US.UTF-8")]), Some("en"));
    assert_eq!(env(&[("LANG", "")]), None);

    // Preference normalization: only "zh-CN" / "en" are explicit; anything else is "auto"
    assert_eq!(normalize_ui_locale_pref("zh-CN"), Some("zh-CN"));
    assert_eq!(normalize_ui_locale_pref("en"), Some("en"));
    assert_eq!(normalize_ui_locale_pref("auto"), None);
    assert_eq!(normalize_ui_locale_pref(""), None);
    assert_eq!(normalize_ui_locale_pref("fr-FR"), None);

    // Resolution: explicit pref wins over detection; auto falls back to detection
    assert_eq!(resolve_ui_locale("zh-CN", None), "zh-CN");
    assert_eq!(resolve_ui_locale("en", Some("zh-CN")), "en");
    assert_eq!(resolve_ui_locale("auto", Some("zh-CN")), "zh-CN");
    assert_eq!(resolve_ui_locale("auto", Some("en")), "en");
    // Undetermined system locale: backend defaults to zh-CN; the frontend
    // re-resolves with navigator.language as the documented tie-breaker.
    assert_eq!(resolve_ui_locale("auto", None), "zh-CN");
}

#[test]
fn test_ui_locale_setting_persistence_via_state_api() {
    let tmp = make_temp_dir("ui_locale");
    let db = Arc::new(Database::open_in_dir(&tmp).unwrap());
    let state = Arc::new(AppState::new(db, Arc::new(NoopEventSink)));

    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        // Default: ui_locale "auto"; system_locale is null or a supported locale;
        // resolved matches the auto-detection chain (host-dependent, not fixed).
        let st = dispatch(state.clone(), "GET", "/api/state", "").await;
        assert_eq!(st.status, 200);
        assert_eq!(st.body["ui_locale"].as_str(), Some("auto"));
        let sys = st.body["system_locale"].as_str();
        assert!(sys.is_none() || sys == Some("zh-CN") || sys == Some("en"));
        let expect_auto = crate::locale::resolve_ui_locale("auto", crate::locale::detect_system_locale());
        assert_eq!(st.body["resolved_locale"].as_str(), Some(expect_auto));

        // Persist an explicit English preference
        let set = dispatch(state.clone(), "POST", "/api/settings", r#"{"ui_locale":"en"}"#).await;
        assert_eq!(set.status, 200);
        assert_eq!(set.body["ok"].as_bool(), Some(true));
        assert_eq!(set.body["state"]["ui_locale"].as_str(), Some("en"));
        assert_eq!(set.body["state"]["resolved_locale"].as_str(), Some("en"));

        // Invalid values normalize back to auto
        dispatch(state.clone(), "POST", "/api/settings", r#"{"ui_locale":"fr-FR"}"#).await;
        let st2 = dispatch(state.clone(), "GET", "/api/state", "").await;
        assert_eq!(st2.body["ui_locale"].as_str(), Some("auto"));

        // Explicit zh-CN restores Chinese regardless of host detection
        dispatch(state.clone(), "POST", "/api/settings", r#"{"ui_locale":"zh-CN"}"#).await;
        let st3 = dispatch(state.clone(), "GET", "/api/state", "").await;
        assert_eq!(st3.body["ui_locale"].as_str(), Some("zh-CN"));
        assert_eq!(st3.body["resolved_locale"].as_str(), Some("zh-CN"));
    });

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn test_slot_manager_semaphore_cap_and_cancel_epoch() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use crate::ego::{SlotManager, DEFAULT_BROWSER_CONCURRENCY};

    let slots = Arc::new(SlotManager::new());
    assert_eq!(slots.max_browser_concurrency(), DEFAULT_BROWSER_CONCURRENCY);
    assert_eq!(slots.browser_permits_available(), 2);
    assert!(slots.get_active_summary().is_null());

    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let current = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));

        let scopes = ["boss:P1", "zhaopin:P1", "job51:P1", "nowcoder:P1"];
        let futs = scopes.into_iter().map(|sc| {
            let s = slots.clone();
            let c = current.clone();
            let p = peak.clone();
            async move {
                let (lease_opt, _notices, cancelled) =
                    s.acquire_slot(sc, sc, "PATROL").await.unwrap();
                assert!(!cancelled);
                let _lease = lease_opt.unwrap();
                let now_running = c.fetch_add(1, Ordering::SeqCst) + 1;
                p.fetch_max(now_running, Ordering::SeqCst);
                let summary = s.get_active_summary();
                assert_eq!(summary["busy"].as_bool(), Some(true));
                assert!(summary["activeCount"].as_u64().unwrap_or(0) <= 2);
                tokio::time::sleep(std::time::Duration::from_millis(35)).await;
                c.fetch_sub(1, Ordering::SeqCst);
            }
        });
        futures_util::future::join_all(futs).await;

        assert_eq!(peak.load(Ordering::SeqCst), 2);
        assert!(slots.get_active_summary().is_null());
        assert_eq!(slots.browser_permits_available(), 2);

        // Verify cancel_epoch stops queued waiters from running after abort_all()
        let (hold1, _, _) = slots.acquire_slot("boss:hold1", "hold1", "PATROL").await.unwrap();
        let (hold2, _, _) = slots.acquire_slot("zhaopin:hold2", "hold2", "PATROL").await.unwrap();
        let slots_q = slots.clone();
        let waiter = tokio::spawn(async move {
            let (lease_opt, _, cancelled) =
                slots_q.acquire_slot("job51:queued", "queued", "PATROL").await.unwrap();
            (lease_opt.is_none(), cancelled)
        });
        tokio::task::yield_now().await;
        tokio::time::sleep(std::time::Duration::from_millis(80)).await;
        slots.abort_all();
        drop(hold1);
        drop(hold2);
        let (none_lease, cancelled) = waiter.await.unwrap();
        assert!(none_lease && cancelled);
    });
}

#[test]
fn test_ego_resource_block_wrapper_and_stream_parsers() {
    use crate::ego::{
        extract_streamed_items, parse_patrol_info_line, parse_patrol_progress_line, wrap_ego_script,
        DEFAULT_BLOCKED_RESOURCE_PATTERNS,
    };

    let wrapped = wrap_ego_script("console.log('hi');", &json!({ "profileId": "Profile 1" }));
    assert!(wrapped.contains("__orEnableResourceBlock"));
    assert!(wrapped.contains("__orDisableResourceBlock"));
    for pat in ["*.png", "*.woff2", "*hm.baidu.com*"] {
        assert!(DEFAULT_BLOCKED_RESOURCE_PATTERNS.contains(&pat));
        assert!(wrapped.contains(pat));
    }

    let combined = "\
PATROL_PROGRESS:{\"step\":1,\"total\":3,\"keyword\":\"测试开发\",\"savedCount\":0}\n\
[SCRAPED 1] info\n\
ITEM_JSON:{\"external_id\":\"boss_1\",\"job_title\":\"测试开发\",\"company_name\":\"示例科技\",\"matched_query\":\"测试开发\"}\n\
ITEM_JSON:not-valid-json\n\
ITEM_JSON:{\"external_id\":\"boss_2\",\"job_title\":\"AI测试\",\"company_name\":\"示例智能\",\"matched_query\":\"AI测试\"}\n";

    let items = extract_streamed_items(combined);
    assert_eq!(items.len(), 2);
    assert_eq!(items[0]["external_id"].as_str(), Some("boss_1"));
    assert_eq!(items[1]["matched_query"].as_str(), Some("AI测试"));

    let prog = parse_patrol_progress_line(
        "PATROL_PROGRESS:{\"step\":2,\"total\":3,\"keyword\":\"AI测试\",\"savedCount\":5}",
    )
    .unwrap();
    assert_eq!(prog["step"].as_u64(), Some(2));
    assert_eq!(prog["keyword"].as_str(), Some("AI测试"));
    assert!(parse_patrol_progress_line("normal log").is_none());

    let info = parse_patrol_info_line(
        "PATROL_INFO:{\"code\":\"EARLY_STOP\",\"level\":\"info\",\"keyword\":\"测试开发\",\"knownStreak\":15,\"message\":\"关键词「测试开发」连续命中 15 个已知岗位，提前切词（正常去重）\"}",
    )
    .unwrap();
    assert_eq!(info["code"].as_str(), Some("EARLY_STOP"));
    assert_eq!(info["level"].as_str(), Some("info"));
    let (msg, lvl) = crate::api::normalize_log_line(
        "PATROL_INFO:{\"code\":\"EARLY_STOP\",\"level\":\"info\",\"message\":\"关键词「测试开发」提前切词（正常去重）\"}",
        "info",
    );
    assert_eq!(lvl, "info");
    assert_eq!(msg, "关键词「测试开发」提前切词（正常去重）");
    let (legacy_msg, legacy_lvl) = crate::api::normalize_log_line(
        "[error] [EARLY_STOP] 关键词「测试开发」连续命中 15 个已知岗位，提前切词",
        "error",
    );
    assert_eq!(legacy_lvl, "info");
    assert_eq!(legacy_msg, "关键词「测试开发」连续命中 15 个已知岗位，提前切词");
}

#[test]
fn patrol_result_summary_formats_and_persists_for_records() {
    let run_summary = json!({
        "mode": "SINGLE",
        "limit": 30,
        "returned": 2,
        "filtered": 1,
        "kept": 1,
        "inserted": 1,
        "updated": 1,
        "scrape": {
            "scannedCards": 30,
            "skippedExisting": 20,
            "skippedPreFilter": 8,
            "earlyStoppedKeywords": 0
        },
        "earlyStops": [],
        "earlyStopKnown": true
    });
    let auto_status = json!({
        "sentCount": 0,
        "zeroSendReason": "本轮没有新插入岗位，跳过首招呼"
    });
    let text = crate::api::format_result_summary(&run_summary, Some(&auto_status));
    assert!(text.contains("上限 30 · 采集返回 2 · 过滤 1 · 保留 1 · 新增 1 · 更新已有 1"));
    assert!(text.contains("实际招呼 0 · 零发送原因：本轮没有新插入岗位，跳过首招呼"));
    assert!(text.contains("实际浏览 30 · 跳过 已存 20 / 预筛 8 · 提前停止原因：未提前停止"));
    let blank_kw_summary = json!({
        "mode": "SINGLE",
        "keyword": "测试",
        "limit": 30,
        "returned": 1,
        "filtered": 0,
        "kept": 1,
        "inserted": 0,
        "updated": 1,
        "scrape": { "scannedCards": 23, "skippedExisting": 22, "skippedPreFilter": 0 },
        "earlyStops": [{ "keyword": "", "knownStreak": 15, "threshold": 15, "scanned": 23 }],
        "earlyStopKnown": true
    });
    let fallback_text = crate::api::format_result_summary(&blank_kw_summary, Some(&auto_status));
    assert!(fallback_text.contains("关键词「测试」连续命中 15 个已知岗位"));
    assert!(!fallback_text.contains("关键词「」"));

    let dir = std::env::temp_dir().join(format!(
        "offer-patrol-summary-{}-{}",
        std::process::id(),
        rand::random::<u64>()
    ));
    fs::create_dir_all(&dir).unwrap();
    let db = Database::open_in_dir(&dir).unwrap();
    let id = db
        .insert_patrol_run(&json!({
            "mode": "SINGLE",
            "keywords": ["测试开发"],
            "planned_quota": 30,
            "scanned_count": 2,
            "new_count": 1,
            "kept_count": 1,
            "filtered_count": 1,
            "status": "OK",
            "summary": "initial",
            "details": [{ "keyword": "测试开发" }]
        }))
        .unwrap();
    db.update_patrol_run_summary(id, &text).unwrap();
    let runs = db.list_patrol_runs(5);
    assert_eq!(runs[0]["id"], json!(id));
    assert_eq!(runs[0]["summary"], json!(text));
    drop(db);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn single_run_tally_counts_actual_inserted_and_updated_rows() {
    let mut tally = crate::api::SingleRunTally::default();
    tally.record(true, true);
    tally.record(false, true);
    tally.record(false, false);
    assert_eq!(tally.inserted, 1);
    assert_eq!(tally.updated, 2);
    assert_eq!(tally.kept, 2);
    assert_eq!(tally.filtered, 1);
    let summary = tally.summary("测试开发", "Profile 1", 3);
    assert_eq!(summary, "单词采集「测试开发」(Profile 1) 扫描 3 条 · 新增 1 · 更新 2 · 留下 2 条");
    assert!(!summary.contains("扫描 3 条 · 新增 3"));
}

#[test]
fn new_company_is_not_a_credit_incident() {
    let job = json!({"job_title":"测试工程师","company_name":"虚构测试企业"});
    let assess = |warnings: serde_json::Value| crate::scoring::evaluate_job_risk(
        &job, Some(&json!({"credit":{"warnings":warnings}})), None, "balanced"
    );
    let base = assess(json!([]));
    let young = assess(json!(["新成立企业(2026年)"]));
    assert_eq!(young["risk_score"], base["risk_score"]);
    assert!(young["evidence"].to_string().contains("观察项"));
    assert!(!young["evidence"].to_string().contains("实缴异常"));
    let mixed = assess(json!(["新成立企业(2026年)", "参保人数极少(1人)"]));
    assert_eq!(mixed["risk_score"].as_i64().unwrap(), base["risk_score"].as_i64().unwrap() + 15);
}

#[test]
fn same_rubric_and_separate_question_roles() {
    let raw = json!({"rubric":{"core_responsibility":33,"skill_match":31,"business_seniority":14},
        "match_score":99,"match_verdict":"强烈推荐","probe_questions":["团队分工？"],
        "interview_questions":["如何设计用例？"]}).to_string();
    let a = crate::llm::parse_analysis_content(&raw,"test").unwrap();
    let b = crate::llm::parse_enrichment_content(&raw,&json!({}),"test").unwrap();
    assert_eq!(a["match_score"],78);
    assert_eq!(a["match_verdict"],"值得沟通");
    assert_eq!(a["probe_questions"][0],"团队分工？");
    assert_eq!(a["interview_questions"][0],"如何设计用例？");
    for k in ["match_score","match_verdict","interview_questions","probe_questions"] {
        assert_eq!(a[k], b[k]);
    }
}

#[test]
fn only_verified_same_city_routes() {
    use crate::commute::{commute_skip, calc_amap_commute_for_jobs};
    for city in ["广州市","广州 天河区","广州-越秀区","广东省广州市海珠区","广州·番禺"] {
        assert!(commute_skip("广州市", &json!({"city":city})).is_none());
    }
    assert_eq!(commute_skip("", &json!({"city":"广州"})).unwrap()["status"],"CITY_UNKNOWN");
    let jobs = [json!({"id":1,"city":"深圳市福田区"}), json!({"id":2,"city":"全国"})];
    let (_, rows) = tokio::runtime::Runtime::new().unwrap().block_on(
        calc_amap_commute_for_jobs("", "", "广州", "transit", &jobs)
    ).unwrap();
    assert_eq!(rows[0]["commute"]["status"],"CROSS_CITY");
    assert_eq!(rows[1]["commute"]["status"],"CITY_UNKNOWN");
}

#[test]
fn local_ratings_are_deterministic() {
    let mut v = json!({"ratings":{"duties":[2,0,2],"skills":[2,0],"years":1,"domain":2,"education":2},
        "match_score":99,"deduction_reasons":{"business_seniority":"年限不足"}});
    let first = crate::llm::parse_analysis_content(&v.to_string(),"test").unwrap();
    let second = crate::llm::parse_enrichment_content(&v.to_string(),&json!({}),"test").unwrap();
    assert_eq!(first["match_score"],65);
    assert_eq!(first["match_score"],second["match_score"]);
    assert_eq!(first["deductions"][2]["lost"],5);
    assert_eq!(first["deductions"][2]["reason"],"年限不足");
    v["ratings"]["years"] = json!(3);
    assert!(crate::llm::parse_analysis_content(&v.to_string(),"test").is_err());
}

#[test]
fn full_search_payload_and_sections_survive_reopen() {
    let tmp = make_temp_dir("job_sections");
    let body = "测试".repeat(600);
    let raw = format!("{body}\n末尾\n职位发布者\n甲\n工作地点\n甲路\n客户公司信息\n客户公司名称\n乙公司\n客户公司地址\n乙路\n客户公司人数\n50人\n公司信息\n甲公司\n公司介绍\n介绍");
    let db = Database::open_in_dir(&tmp).unwrap();
    let (id, _) = db.upsert_job(&json!({
        "platform":"zhaopin","external_id":"zhaopin:test", "job_title":"测试",
        "company_name":"甲公司", "jd_text":raw
    })).unwrap();
    drop(db);
    let db = Arc::new(Database::open_in_dir(&tmp).unwrap());
    let detail = db.get_job_by_id(id).unwrap();
    assert_eq!(detail["jd_body"], format!("{body}\n末尾"));
    assert_eq!(detail["customer_scale"], "50人");
    assert_eq!(detail["company_intro"], "介绍");
    let state = AppState::new(db, Arc::new(NoopEventSink));
    let payload = crate::api::build_state_payload(&state);
    let j = &payload["jobs"][0];
    assert_eq!(j["jd_text"], raw);
    assert_eq!(j["customer_brand"], "乙公司");
    assert_eq!(j["customer_address"], "乙路");
    assert_eq!(j["work_address"], "甲路");
    drop(state);
    let _ = fs::remove_dir_all(&tmp);
}


#[tokio::test]
async fn v2_monitor_onboarding_and_native_application_transactions() {
    let dir = make_temp_dir("m2-monitor");
    let state = Arc::new(AppState::new(
        Arc::new(Database::open_in_dir(&dir).unwrap()),
        Arc::new(NoopEventSink),
    ));
    let db = &state.db;
    let request =
        |m: &'static str, path: &'static str, body: &'static str| dispatch(state.clone(), m, path, body);
    let status = request("GET", "/api/monitor/status", "").await.body;
    assert_eq!(status["reply_sync_interval_min"], 5);
    assert_eq!(status["reply_sync_platforms"].as_array().unwrap().len(), 6);
    assert_eq!(status["enabled"], false);
    let saved=request("POST","/api/settings",r#"{"reply_sync_interval_min":1,"reply_sync_platforms":["liepin","job51","liepin"],"reply_sync_active_hours":"00:00-23:59"}"#).await;
    assert_eq!(saved.status, 200);
    assert_eq!(
        request(
            "POST",
            "/api/settings",
            r#"{"reply_sync_active_hours":"24:01-25:00"}"#
        )
        .await
        .status,
        400
    );
    assert_eq!(
        request(
            "POST",
            "/api/settings",
            r#"{"auto_greet_platforms":["email163"]}"#
        )
        .await
        .status,
        400
    );
    assert_eq!(crate::reply_sync_interval_minutes("61"), 60);
    assert!(crate::is_within_reply_active_hours(
        "00:00-23:59",
        chrono::NaiveTime::from_hms_opt(23, 59, 59).unwrap()
    ));
    db.set_setting(
        "last_reply_sync_at",
        &(chrono::Utc::now() - chrono::Duration::minutes(4)).to_rfc3339(),
    )
    .unwrap();
    let status = request("POST", "/api/monitor/toggle", r#"{"paused":true,"enabled":true}"#)
        .await
        .body;
    assert_eq!(status["catch_up_due"], true);
    assert_eq!(status["reply_sync_interval_min"], 2);
    assert_eq!(status["eligible_platforms"], json!(["liepin", "job51"]));
    assert!(crate::monitor::is_paused());
    assert_eq!(
        request("POST", "/api/monitor/toggle", r#"{"paused":false}"#)
            .await
            .body["paused"],
        false
    );
    assert!(!crate::monitor::is_paused());
    db.set_setting("email_notify_enabled", "false").unwrap();
    let onboarding = request("GET", "/api/onboarding/status", "").await.body;
    assert_eq!(onboarding["resume"]["ready"], false);
    assert_eq!(onboarding["readiness"]["ai"], false);
    assert_eq!(onboarding["readiness"]["email"], false);
    assert_eq!(
        request("GET", "/api/platforms/meta", "").await.body["platforms"]
            .as_array()
            .unwrap()
            .len(),
        8
    );
    for i in 0..3 {
        let (id, _) = db
            .upsert_job(
                &json!({"company_name":format!("虚构墨竹{i}"),"job_title":"产品经理",
            "platform":"liepin","external_id":format!("liepin:{i}")}),
            )
            .unwrap();
        let log = db
            .insert_delivery_log(
                &json!({"platform":"liepin","action":"AUTO_APPLY","job_id":id,"status":"PENDING"}),
            )
            .unwrap();
        let (code, next) = [
            ("PREPARED_HANDOFF", "PREPARED"),
            ("UNKNOWN", "NEW"),
            ("SENT", "DELIVERED"),
        ][i];
        db.finish_native_apply(id, log, "liepin", code, "demo").unwrap();
        assert_eq!(db.get_job_by_id(id).unwrap()["status"], next);
        assert!(db.finish_native_apply(id, log, "liepin", "SENT", "").is_err());
        if code == "PREPARED_HANDOFF" {
            assert!(db.find_greeting_conflict(id, "", "", true).is_none());
        } else {
            let conflict = db.find_greeting_conflict(id, "", "", true).unwrap();
            assert_eq!(conflict["status"], code);
            assert!(conflict.get("conflict_kind").is_some());
        }
    }
    drop(state);
    fs::remove_dir_all(dir).unwrap();
}
