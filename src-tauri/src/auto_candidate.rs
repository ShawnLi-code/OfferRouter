use crate::api::AppState;
use crate::db::normalize_company_name;
use crate::profiles::{matches_alias_lower, parse_keyword_list};
use regex::Regex;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

const PLATFORM: &str = "boss";
const HIGH_MATCH_MIN: i64 = 80;
const MAX_RISK_SCORE: i64 = 30;

fn rx<'a>(cell: &'a OnceLock<Regex>, pattern: &str) -> &'a Regex {
    cell.get_or_init(|| Regex::new(pattern).expect("valid regex"))
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(|v| v.as_str()).unwrap_or("").trim()
}

fn setting_text<'a>(settings: &'a HashMap<String, String>, key: &str) -> &'a str {
    settings.get(key).map(|s| s.trim()).unwrap_or("")
}

/// 自动首招呼的全部准入条件都来自用户主动写入的设置与绑定账号，
/// 不内置任何个人城市、岗位、薪资或技能偏好。
#[derive(Debug, Clone, PartialEq)]
struct MatchCriteria {
    account_id: String,
    cities: Vec<String>,
    min_salary_k: f64,
    target_salary_min_k: f64,
    target_salary_max_k: f64,
    include_keywords: Vec<String>,
    exclude_keywords: Vec<String>,
}

fn dedup_strings(items: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in items {
        let trimmed = item.trim();
        if trimmed.is_empty() {
            continue;
        }
        if seen.insert(trimmed.to_lowercase()) {
            out.push(trimmed.to_string());
        }
    }
    out
}

fn normalize_city_token(raw: &str) -> String {
    let compact: String = raw.trim().chars().filter(|c| !c.is_whitespace()).collect();
    compact.strip_suffix('市').unwrap_or(&compact).to_string()
}

fn explicit_cities(settings: &HashMap<String, String>) -> Result<Vec<String>, String> {
    let expected: Vec<String> = parse_keyword_list(setting_text(settings, "expected_cities"))
        .into_iter()
        .map(|city| normalize_city_token(&city))
        .filter(|city| !city.is_empty())
        .collect();
    if !expected.is_empty() {
        if expected.iter().any(|city| city == "全国") {
            return Err("期望城市包含“全国”，缺少明确城市匹配条件，拒绝自动首招呼".into());
        }
        let deduped = dedup_strings(expected);
        if !deduped.is_empty() {
            return Ok(deduped);
        }
    }
    let search_city = normalize_city_token(setting_text(settings, "search_city_name"));
    if !search_city.is_empty() && search_city != "全国" {
        return Ok(vec![search_city]);
    }
    Err("未配置明确的期望城市（expected_cities 或 search_city_name），拒绝自动首招呼".into())
}

fn parse_k_setting(settings: &HashMap<String, String>, key: &str) -> Result<f64, String> {
    let raw = setting_text(settings, key);
    if raw.is_empty() {
        return Ok(0.0);
    }
    raw.parse::<f64>()
        .ok()
        .filter(|value| value.is_finite() && *value >= 0.0)
        .ok_or_else(|| format!("配置项 {key} 不是有效的非负数字：{raw}"))
}

fn load_criteria(settings: &HashMap<String, String>) -> Result<MatchCriteria, String> {
    let account_id = setting_text(settings, "active_profile_id").to_string();
    if account_id.is_empty() {
        return Err("未配置激活账号 active_profile_id，拒绝自动首招呼".into());
    }
    let cities = explicit_cities(settings)?;
    let target_salary_min_k = parse_k_setting(settings, "target_salary_min_k")?;
    let target_salary_max_k = parse_k_setting(settings, "target_salary_max_k")?;
    if target_salary_min_k <= 0.0
        || target_salary_max_k <= 0.0
        || target_salary_max_k < target_salary_min_k
    {
        return Err(
            "未配置明确的期望薪资区间（target_salary_min_k / target_salary_max_k），拒绝自动首招呼"
                .into(),
        );
    }
    let min_salary_k = parse_k_setting(settings, "filter_min_salary_k")?;
    let mut include_keywords = Vec::new();
    for key in ["watchlist_keywords", "search_query", "custom_include_keywords"] {
        include_keywords.extend(parse_keyword_list(setting_text(settings, key)));
    }
    let include_keywords = dedup_strings(include_keywords);
    if include_keywords.is_empty() {
        return Err(
            "未配置明确的目标岗位关键词（watchlist_keywords / search_query / custom_include_keywords），拒绝自动首招呼"
                .into(),
        );
    }
    let exclude_keywords = dedup_strings(parse_keyword_list(setting_text(
        settings,
        "custom_exclude_keywords",
    )));
    Ok(MatchCriteria {
        account_id,
        cities,
        min_salary_k,
        target_salary_min_k,
        target_salary_max_k,
        include_keywords,
        exclude_keywords,
    })
}

fn matches_keyword(text_value: &str, keyword: &str) -> bool {
    let needle = keyword.trim().to_lowercase();
    !needle.is_empty() && matches_alias_lower(&text_value.to_lowercase(), &needle)
}

fn match_configured_city(raw: &str, cities: &[String]) -> Result<String, String> {
    let compact: String = raw.trim().chars().filter(|c| !c.is_whitespace()).collect();
    let normalized = compact.strip_suffix('市').unwrap_or(&compact);
    if normalized.is_empty() {
        return Err("岗位城市为空".into());
    }
    if normalized
        .chars()
        .any(|c| matches!(c, '/' | '／' | '、' | ',' | '，' | ';' | '；' | '|'))
    {
        return Err(format!("岗位城市不明确或跨城市：{raw}"));
    }
    let hits: Vec<&String> = cities
        .iter()
        .filter(|city| {
            normalized == city.as_str()
                || normalized.starts_with(city.as_str())
                || normalized.contains(city.as_str())
        })
        .collect();
    if hits.len() == 1 {
        return Ok(hits[0].clone());
    }
    if hits.is_empty() {
        return Err(format!(
            "岗位城市不在已配置期望城市（{}）：{raw}",
            cities.join("、")
        ));
    }
    Err(format!("岗位城市无法唯一匹配已配置期望城市：{raw}"))
}

fn compact_text(raw: &str) -> String {
    raw.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

fn has_control(raw: &str, allow_newlines: bool) -> bool {
    raw.chars()
        .any(|c| c.is_control() && !(allow_newlines && matches!(c, '\n' | '\r' | '\t')))
}

fn required_field(row: &Value, key: &str, allow_newlines: bool) -> Result<String, String> {
    let value = text(row, key);
    if value.is_empty() {
        return Err(format!("岗位缺少 {key}"));
    }
    if has_control(value, allow_newlines) {
        return Err(format!("岗位 {key} 含控制字符"));
    }
    Ok(value.to_string())
}

fn validate_title(title: &str, criteria: &MatchCriteria) -> Result<(), String> {
    if compact_text(title).is_empty() {
        return Err("岗位名称为空".into());
    }
    if let Some(hit) = criteria
        .exclude_keywords
        .iter()
        .find(|keyword| matches_keyword(title, keyword))
    {
        return Err(format!("岗位名称命中已配置排除词：{hit}"));
    }
    if !criteria
        .include_keywords
        .iter()
        .any(|keyword| matches_keyword(title, keyword))
    {
        return Err(format!("岗位名称未命中已配置目标关键词：{title}"));
    }
    Ok(())
}

fn validate_jd(jd: &str, criteria: &MatchCriteria) -> Result<(), String> {
    if compact_text(jd).is_empty() {
        return Err("岗位 JD 为空".into());
    }
    if let Some(hit) = criteria
        .exclude_keywords
        .iter()
        .find(|keyword| matches_keyword(jd, keyword))
    {
        return Err(format!("JD 命中已配置排除词：{hit}"));
    }
    let outsourced = crate::scoring::has_unnegated_keyword(
        jd,
        &["外包", "驻场", "劳务派遣", "外派至", "驻点", "外协", "OD"],
    );
    if !outsourced.is_empty() {
        return Err(format!("JD 命中外包/驻场信号：{}", outsourced.join("、")));
    }
    if text_field_contains(jd, &["已下线", "职位关闭", "暂停招聘"]) {
        return Err("JD 显示岗位已下线或停止招聘".into());
    }
    Ok(())
}

fn text_field_contains(raw: &str, needles: &[&str]) -> bool {
    needles.iter().any(|n| raw.contains(n))
}

fn validate_fulltime(row: &Value, title: &str, jd: &str) -> Result<(), String> {
    static NON_FULLTIME: OnceLock<Regex> = OnceLock::new();
    let non_fulltime = rx(
        &NON_FULLTIME,
        r"实习|兼职|校招|应届|暑期|寒假|临时工|日结|时薪|小时工|按天计薪|在校生|天/周|每周至少出勤|非全职|part[- ]?time|intern(?:ship)?",
    );
    let exp = text(row, "experience_req");
    if non_fulltime.is_match(&format!("{title}\n{exp}")) {
        return Err("岗位不是明确全职（命中实习/兼职/校招/临时等）".into());
    }
    if non_fulltime.is_match(jd) {
        return Err("JD 命中非全职信号".into());
    }
    for source in ["parsed", "external_meta"] {
        let Some(obj) = row.get(source).and_then(|v| v.as_object()) else {
            continue;
        };
        for key in [
            "job_type",
            "jobType",
            "employment_type",
            "employmentType",
            "work_type",
            "workType",
        ] {
            let Some(raw) = obj
                .get(key)
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let low = raw.to_lowercase();
            if low.contains("实习")
                || low.contains("兼职")
                || low.contains("intern")
                || low.contains("part")
            {
                return Err(format!("岗位类型不是全职：{raw}"));
            }
            let full = low.contains("全职")
                || low.contains("full-time")
                || low.contains("full_time")
                || low.contains("fulltime")
                || low == "1901";
            if !full {
                return Err(format!("岗位类型不确定：{raw}"));
            }
        }
    }
    Ok(())
}

fn amount_to_k(value: f64, unit: Option<&str>, other: Option<&str>) -> f64 {
    match unit {
        Some("万") => value * 10.0,
        Some("千") | Some("k") => value,
        Some(_) => value / 1000.0,
        None => {
            if let Some(other_unit) = other {
                if value >= 1000.0 {
                    value / 1000.0
                } else {
                    amount_to_k(value, Some(other_unit), None)
                }
            } else if value >= 1000.0 {
                value / 1000.0
            } else {
                value
            }
        }
    }
}

fn parse_salary_k(raw: &str) -> Option<(f64, f64)> {
    static SALARY_RE: OnceLock<Regex> = OnceLock::new();
    let re = rx(
        &SALARY_RE,
        r"(\d+(?:\.\d+)?)\s*(万|千|k)?\s*(?:-|–|—|~|～|至|到)\s*(\d+(?:\.\d+)?)\s*(万|千|k)?",
    );
    let normalized = raw.to_lowercase().replace(',', "");
    let caps = re.captures(normalized.trim())?;
    let low: f64 = caps.get(1)?.as_str().parse().ok()?;
    let high: f64 = caps.get(3)?.as_str().parse().ok()?;
    let u1 = caps.get(2).map(|m| m.as_str());
    let u2 = caps.get(4).map(|m| m.as_str());
    if !low.is_finite() || !high.is_finite() || low <= 0.0 || high <= 0.0 || high < low {
        return None;
    }
    if u1.is_none() && u2.is_none() && low < 1000.0 && high < 1000.0 {
        return None;
    }
    let low_k = amount_to_k(low, u1, u2);
    let high_k = amount_to_k(high, u2, u1);
    if !low_k.is_finite() || !high_k.is_finite() || low_k <= 0.0 || high_k < low_k {
        return None;
    }
    Some((low_k, high_k))
}

fn format_k(value: f64) -> String {
    if value.fract().abs() < 1e-9 {
        format!("{}", value as i64)
    } else {
        format!("{value}")
    }
}

fn validate_salary(raw: &str, criteria: &MatchCriteria) -> Result<(), String> {
    let Some((low, high)) = parse_salary_k(raw) else {
        return Err(format!("薪资不是清晰的月薪区间：{raw}"));
    };
    if criteria.min_salary_k > 0.0 && low < criteria.min_salary_k {
        return Err(format!(
            "岗位起薪低于已配置最低薪资 {}K：{raw}",
            format_k(criteria.min_salary_k)
        ));
    }
    if low > criteria.target_salary_max_k || high < criteria.target_salary_min_k {
        return Err(format!(
            "薪资区间与已配置目标 {}-{}K 不相交：{raw}",
            format_k(criteria.target_salary_min_k),
            format_k(criteria.target_salary_max_k)
        ));
    }
    Ok(())
}

fn validate_url(raw: &str) -> Result<(), String> {
    if has_control(raw, false) || raw.chars().any(|c| c.is_whitespace()) {
        return Err("岗位链接含空白或控制字符".into());
    }
    let parsed = url::Url::parse(raw).map_err(|_| "岗位链接格式无效".to_string())?;
    if parsed.scheme() != "https" {
        return Err("岗位链接必须为 HTTPS".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.port().is_some() {
        return Err("岗位链接包含账号信息或非标准端口".into());
    }
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    if host != "www.zhipin.com" && host != "zhipin.com" && !host.ends_with(".zhipin.com") {
        return Err(format!("岗位链接不是 BOSS 直聘域名：{host}"));
    }
    let path = parsed.path();
    if !path.starts_with("/job_detail/") || path.len() <= "/job_detail/".len() {
        return Err("岗位链接不是 BOSS 岗位详情页".into());
    }
    if path.contains("/search") || path.contains("/login") || path.contains("/security") {
        return Err("岗位链接不是有效详情页".into());
    }
    Ok(())
}

fn extract_job_id(job: &Value) -> Option<i64> {
    let raw = job
        .get("id")
        .or_else(|| job.get("jobId"))
        .or_else(|| job.get("job_id"))?;
    if let Some(n) = raw.as_i64() {
        return (n > 0).then_some(n);
    }
    if let Some(s) = raw.as_str() {
        return s.trim().parse::<i64>().ok().filter(|n| *n > 0);
    }
    raw.as_u64()
        .and_then(|n| i64::try_from(n).ok())
        .filter(|n| *n > 0)
}

fn check_account_binding(
    state: &AppState,
    active_profile_id: &str,
    row: &Value,
) -> Result<(), String> {
    if active_profile_id.trim().is_empty() {
        return Err("未配置激活账号 active_profile_id".into());
    }
    let tracks = state.db.get_tracks();
    let primary = tracks.first().ok_or("未找到绑定账号配置")?;
    if text(primary, "profile_id") != active_profile_id {
        return Err(format!(
            "主账号未绑定 {}，当前为 {}",
            active_profile_id,
            text(primary, "profile_id")
        ));
    }
    if tracks.iter().any(|t| {
        text(t, "profile_id") == active_profile_id
            && t.get("breaker_active").and_then(|v| v.as_bool()) == Some(true)
    }) {
        return Err(format!("{active_profile_id} 今日风控熔断生效中"));
    }
    let states = state.db.get_platform_sync_states();
    let boss = states
        .iter()
        .find(|s| text(s, "platform") == PLATFORM)
        .ok_or("未核实 BOSS 账号配置")?;
    if text(boss, "profile_id") != active_profile_id {
        return Err(format!(
            "BOSS 账号未绑定 {}，当前为 {}",
            active_profile_id,
            text(boss, "profile_id")
        ));
    }
    if boss.get("enabled").and_then(|v| v.as_bool()) != Some(true) {
        return Err("BOSS 渠道已停用".into());
    }
    if boss.get("breaker_active").and_then(|v| v.as_bool()) == Some(true) {
        return Err("BOSS 今日风控熔断生效中".into());
    }
    let status = text(boss, "status").to_ascii_uppercase();
    if !matches!(status.as_str(), "IDLE" | "OK") {
        return Err(format!("BOSS 账号状态不确定或风控：{status}"));
    }
    for key in ["source_profile_id", "assigned_profile_id"] {
        let bound = text(row, key);
        if !bound.is_empty() && bound != active_profile_id {
            return Err(format!(
                "岗位绑定账号不是 {}：{key}={bound}",
                active_profile_id
            ));
        }
    }
    Ok(())
}

fn check_history_and_blacklist(
    state: &AppState,
    id: i64,
    company: &str,
    norm_company: &str,
) -> Result<(), String> {
    if let Some(bl) = state.db.check_blacklisted(company) {
        let reason = text(&bl, "reason");
        return Err(if reason.is_empty() {
            format!("公司命中黑名单：{company}")
        } else {
            format!("公司命中黑名单：{company}（{reason}）")
        });
    }
    let logs = state.db.list_delivery_logs(5000);
    for log in logs {
        if log.get("job_id").and_then(|v| v.as_i64()) == Some(id) {
            return Err("该岗位已有投递/沟通记录".into());
        }
        let log_company = text(&log, "company_name");
        let log_norm = text(&log, "normalized_company");
        let same_company = (!norm_company.is_empty()
            && (log_norm == norm_company || normalize_company_name(log_company) == norm_company))
            || (!company.is_empty() && log_company == company);
        if same_company {
            return Err(format!("同公司已有历史投递/沟通记录：{company}"));
        }
    }
    Ok(())
}

fn validate_risk(
    state: &AppState,
    settings: &std::collections::HashMap<String, String>,
    row: &Value,
    company: &str,
    blacklisted: Option<&Value>,
) -> Result<(), String> {
    let zone = text(row, "zone");
    let risk_score = row
        .get("risk_score")
        .and_then(|v| v.as_i64())
        .unwrap_or(100);
    if zone != "GREEN" || risk_score >= MAX_RISK_SCORE {
        return Err(format!(
            "岗位风险不通过：zone={zone}, risk_score={risk_score}"
        ));
    }
    if ["外包", "驻场", "派遣", "人力资源", "劳务", "外派"]
        .iter()
        .any(|marker| company.contains(marker))
    {
        return Err("公司命中外包/派遣/人力资源特征".into());
    }
    let intel = state.db.get_company_intel(company);
    if intel
        .as_ref()
        .and_then(|i| i.get("hit_background_check"))
        .and_then(|v| v.as_bool())
        == Some(true)
    {
        return Err("企业背调命中风险信号".into());
    }
    let risk_mode = settings
        .get("company_risk_mode")
        .map(|s| s.as_str())
        .unwrap_or("balanced");
    let fresh = crate::scoring::evaluate_job_risk(row, intel.as_ref(), blacklisted, risk_mode);
    let fresh_zone = fresh.get("zone").and_then(|v| v.as_str()).unwrap_or("");
    let fresh_score = fresh
        .get("risk_score")
        .and_then(|v| v.as_i64())
        .unwrap_or(100);
    if fresh_zone != "GREEN" || fresh_score >= MAX_RISK_SCORE {
        return Err(format!(
            "实时风控复核不通过：zone={fresh_zone}, risk_score={fresh_score}"
        ));
    }
    if fresh
        .pointer("/parsed/is_outsourcing")
        .and_then(|v| v.as_bool())
        == Some(true)
    {
        return Err("岗位命中外包/驻场/代招信号".into());
    }
    Ok(())
}

fn qualify_inner(state: &AppState, job: &Value) -> Result<(Value, Value), String> {
    let id = extract_job_id(job).ok_or("缺少有效岗位 id")?;
    let row = state.db.get_job_by_id(id).ok_or("岗位不存在")?;
    let settings = state.db.get_settings();
    let criteria = load_criteria(&settings)?;

    let platform = text(&row, "platform");
    if platform != PLATFORM {
        return Err(format!("仅支持 BOSS 岗位，当前平台：{platform}"));
    }
    let company = required_field(&row, "company_name", false)?;
    let title = required_field(&row, "job_title", false)?;
    let city_raw = required_field(&row, "city", false)?;
    let jd = required_field(&row, "jd_text", true)?;
    let salary = required_field(&row, "salary_range", false)?;
    let url = required_field(&row, "job_url", false)?;
    let city = match_configured_city(&city_raw, &criteria.cities)?;

    validate_title(&title, &criteria)?;
    validate_jd(&jd, &criteria)?;
    validate_fulltime(&row, &title, &jd)?;
    validate_salary(&salary, &criteria)?;
    validate_url(&url)?;

    check_account_binding(state, &criteria.account_id, &row)?;

    let norm_company = normalize_company_name(&company);
    if norm_company.is_empty() {
        return Err("公司名无法归一化".into());
    }

    let status = text(&row, "status").to_ascii_uppercase();
    if status != "NEW" {
        return Err(format!("岗位状态非 NEW（已拒/已聊/已处理）：{status}"));
    }
    if !text(&row, "boss_stage").is_empty() || !text(&row, "platform_stage").is_empty() {
        return Err("岗位已有平台阶段/沟通历史".into());
    }
    if row
        .get("boss_unread_count")
        .and_then(|v| v.as_i64())
        .unwrap_or(0)
        > 0
    {
        return Err("岗位存在未读沟通消息".into());
    }
    if row
        .get("chat_messages")
        .and_then(|v| v.as_array())
        .map(|a| !a.is_empty())
        .unwrap_or(false)
    {
        return Err("岗位已有聊天记录".into());
    }

    let filter_status = text(&row, "filter_status");
    if filter_status != "PASS" {
        return Err(format!("岗位未通过筛选：{filter_status}"));
    }
    if text(&row, "apply_advice") == "LOW_FIT" {
        return Err("岗位匹配建议为 LOW_FIT".into());
    }
    let match_score = row.get("match_score").and_then(|v| v.as_i64()).unwrap_or(0);
    if match_score < HIGH_MATCH_MIN {
        return Err(format!("岗位匹配分不足 {HIGH_MATCH_MIN}：{match_score}"));
    }
    if row
        .pointer("/match/eligibility/eligible")
        .and_then(|v| v.as_bool())
        == Some(false)
    {
        return Err("岗位匹配 eligibility 未通过".into());
    }
    if !text(&row, "customer_brand").is_empty() {
        return Err("岗位为代招/客户品牌岗，不作为自动首招呼候选".into());
    }

    let blacklisted = state.db.check_blacklisted(&company);
    if let Some(bl) = blacklisted.as_ref() {
        let reason = text(bl, "reason");
        return Err(if reason.is_empty() {
            format!("公司命中黑名单：{company}")
        } else {
            format!("公司命中黑名单：{company}（{reason}）")
        });
    }
    check_history_and_blacklist(state, id, &company, &norm_company)?;
    validate_risk(state, &settings, &row, &company, blacklisted.as_ref())?;

    let output = json!({
        "url": url,
        "jobId": id.to_string(),
        "accountId": criteria.account_id,
        "company": company,
        "title": title,
        "city": city,
        "jd": jd,
        "salary": salary,
    });
    for key in [
        "url",
        "jobId",
        "accountId",
        "company",
        "title",
        "city",
        "jd",
        "salary",
    ] {
        let ok = output
            .get(key)
            .and_then(|v| v.as_str())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
        if !ok {
            return Err(format!("候选字段为空：{key}"));
        }
    }
    Ok((row, output))
}

/// 核验真实数据库中的岗位，返回供 Ego 核验与外部 gate 使用的非空字符串字段。
pub fn qualify(state: &AppState, job: &Value) -> Result<Value, String> {
    qualify_inner(state, job).map(|(_, out)| out)
}

fn greeting_units(raw: &str) -> usize {
    let weighted: usize = raw
        .trim()
        .encode_utf16()
        .map(|c| if c <= 255 { 1 } else { 2 })
        .sum();
    weighted.div_ceil(2)
}

fn redact_terms(mut text_value: String, terms: &[String]) -> String {
    for term in terms {
        if term.chars().count() >= 2 {
            text_value = text_value.replace(term, " ");
        }
    }
    text_value
}

fn redact_text(raw: &str, terms: &[String]) -> String {
    static URL_RE: OnceLock<Regex> = OnceLock::new();
    static EMAIL_RE: OnceLock<Regex> = OnceLock::new();
    static PHONE_RE: OnceLock<Regex> = OnceLock::new();
    static LONG_DIGITS_RE: OnceLock<Regex> = OnceLock::new();
    static CHAT_ID_RE: OnceLock<Regex> = OnceLock::new();
    static ADDRESS_RE: OnceLock<Regex> = OnceLock::new();

    let url_re = rx(
        &URL_RE,
        r"(?i)https?://[^\s，。；;、)）]+|www\.[^\s，。；;、)）]+",
    );
    let email_re = rx(
        &EMAIL_RE,
        r"[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}",
    );
    let phone_re = rx(&PHONE_RE, r"1[3-9]\d{9}");
    let long_digits_re = rx(&LONG_DIGITS_RE, r"\d{17}[\dXx]|\d{16,19}");
    let chat_id_re = rx(
        &CHAT_ID_RE,
        r"(?i)(?:微信|weixin|wechat|vx号?|wxid|qq号?)\s*号?\s*[:：]?\s*[A-Za-z0-9_\-]{4,}",
    );
    let address_re = rx(
        &ADDRESS_RE,
        r"(?:住址|现居|家庭住址|通讯地址|地址)\s*[:：]\s*[^\n\r]{2,}",
    );

    let cleaned = raw.replace('\u{feff}', " ");
    let cleaned = redact_terms(cleaned, terms);
    let cleaned = url_re.replace_all(&cleaned, " ");
    let cleaned = email_re.replace_all(&cleaned, " ");
    let cleaned = phone_re.replace_all(&cleaned, " ");
    let cleaned = long_digits_re.replace_all(&cleaned, " ");
    let cleaned = chat_id_re.replace_all(&cleaned, " ");
    let cleaned = address_re.replace_all(&cleaned, " ");
    cleaned
        .chars()
        .map(|c| {
            if c.is_control() && !matches!(c, '\n' | '\r' | '\t') {
                ' '
            } else {
                c
            }
        })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim()
        .to_string()
}

fn clip_chars(raw: &str, max_chars: usize) -> String {
    raw.trim().chars().take(max_chars).collect()
}

fn collect_redaction_terms(row: &Value, resume: &Value) -> Vec<String> {
    let mut terms = Vec::new();
    let mut push = |raw: &str| {
        let trimmed = raw.trim();
        if trimmed.chars().count() >= 2 && !terms.iter().any(|t: &String| t.as_str() == trimmed) {
            terms.push(trimmed.to_string());
        }
    };
    push(text(row, "company_name"));
    push(text(row, "customer_brand"));
    push(text(row, "job_url"));
    push(text(row, "recruiter_name"));
    push(text(resume, "candidate_name"));
    for key in ["experiences", "projects", "education"] {
        if let Some(items) = resume.get(key).and_then(|v| v.as_array()) {
            for item in items {
                for field in ["company", "school"] {
                    if let Some(s) = item.get(field).and_then(|v| v.as_str()) {
                        push(s);
                    }
                }
            }
        }
    }
    drop(push);
    terms
}

fn sanitize_resume(resume: &Value, terms: &[String]) -> Result<Value, String> {
    let summary_raw = text(resume, "summary");
    let raw_text = text(resume, "raw_text");
    let mut summary = redact_text(summary_raw, terms);
    if summary.is_empty() && !raw_text.is_empty() {
        summary = clip_chars(&redact_text(raw_text, terms), 500);
    }
    let years_label = redact_text(text(resume, "years_label"), terms);
    let skills: Vec<String> = resume
        .get("skills")
        .and_then(|v| v.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|v| v.as_str())
                .map(|s| redact_text(s, terms))
                .filter(|s| !s.is_empty())
                .take(30)
                .collect()
        })
        .unwrap_or_default();

    let experiences: Vec<Value> = resume
        .get("experiences")
        .and_then(|v| v.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let role = redact_text(text(item, "role"), terms);
                    let content = clip_chars(&redact_text(text(item, "content"), terms), 420);
                    if role.is_empty() && content.is_empty() {
                        None
                    } else {
                        Some(json!({ "role": role, "content": content }))
                    }
                })
                .take(8)
                .collect()
        })
        .unwrap_or_default();

    let projects: Vec<Value> = resume
        .get("projects")
        .and_then(|v| v.as_array())
        .map(|items| {
            items
                .iter()
                .enumerate()
                .filter_map(|(idx, item)| {
                    let role = redact_text(text(item, "role"), terms);
                    let content = clip_chars(&redact_text(text(item, "content"), terms), 420);
                    if role.is_empty() && content.is_empty() {
                        None
                    } else {
                        Some(json!({ "name": format!("项目{}", idx + 1), "role": role, "content": content }))
                    }
                })
                .take(6)
                .collect()
        })
        .unwrap_or_default();

    let education: Vec<Value> = resume
        .get("education")
        .and_then(|v| v.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let degree = redact_text(text(item, "degree"), terms);
                    let major = redact_text(text(item, "major"), terms);
                    if degree.is_empty() && major.is_empty() {
                        None
                    } else {
                        Some(json!({ "degree": degree, "major": major }))
                    }
                })
                .take(4)
                .collect()
        })
        .unwrap_or_default();

    let has_content = !summary.is_empty()
        || !skills.is_empty()
        || !experiences.is_empty()
        || !projects.is_empty()
        || !education.is_empty();
    if !has_content {
        return Err("简历为空或脱敏后无可用事实，无法拟稿".into());
    }

    Ok(json!({
        "years_label": years_label,
        "summary": summary,
        "skills": skills,
        "experiences": experiences,
        "projects": projects,
        "education": education,
    }))
}

fn build_draft_input(row: &Value, resume: &Value) -> Result<(Value, Vec<String>), String> {
    let terms = collect_redaction_terms(row, resume);
    let title = redact_text(text(row, "job_title"), &terms);
    let jd = clip_chars(&redact_text(text(row, "jd_text"), &terms), 1600);
    if title.is_empty() || jd.is_empty() {
        return Err("岗位脱敏后缺少岗位名或 JD".into());
    }
    let sanitized_resume = sanitize_resume(resume, &terms)?;
    let input = json!({
        "mode": "greeting",
        "route": "group/free",
        "job": {
            "job_title": title,
            "company_name": "目标公司",
            "jd_text": jd,
            "salary_range": "面议",
        },
        "resume": sanitized_resume,
    });
    Ok((input, terms))
}

fn parse_json_response(raw: &str) -> Result<Value, String> {
    let trimmed = raw.trim().trim_start_matches('\u{feff}').trim();
    if trimmed.is_empty() {
        return Err("draft_preview 无输出".into());
    }
    if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
        if v.is_object() {
            return Ok(v);
        }
    }
    if let Some(line) = trimmed
        .lines()
        .rev()
        .find(|l| l.trim_start().starts_with('{'))
    {
        if let Ok(v) = serde_json::from_str::<Value>(line.trim()) {
            if v.is_object() {
                return Ok(v);
            }
        }
    }
    Err("draft_preview 输出不是 JSON 对象".into())
}

fn err_text(resp: &Value) -> String {
    for key in ["error", "llm_error"] {
        if let Some(s) = resp.get(key).and_then(|v| v.as_str()) {
            let s = s.trim();
            if !s.is_empty() {
                return s.to_string();
            }
        }
    }
    String::new()
}

fn validate_greeting(
    greeting: &str,
    safe_job: &Value,
    safe_resume: &Value,
    forbidden: &[String],
) -> Result<String, String> {
    static PII_RE: OnceLock<Regex> = OnceLock::new();
    static QUESTION_RE: OnceLock<Regex> = OnceLock::new();
    static BULLET_RE: OnceLock<Regex> = OnceLock::new();
    static SENT_RE: OnceLock<Regex> = OnceLock::new();
    static PROMISE_RE: OnceLock<Regex> = OnceLock::new();
    static SENSITIVE_RE: OnceLock<Regex> = OnceLock::new();
    static ASCII_TOKEN_RE: OnceLock<Regex> = OnceLock::new();
    static NUMBER_RE: OnceLock<Regex> = OnceLock::new();
    static YEAR_RE: OnceLock<Regex> = OnceLock::new();

    let pii = rx(
        &PII_RE,
        r"(?i)https?://|www\.|github|[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}|1[3-9]\d{9}|\d{17}[\dXx]|\d{16,19}|微信|weixin|wechat|vx号|vx[:：]|wxid|qq号|qq[:：]|加我|手机号|电话号码|联系方式|邮箱|住址|身份证|银行卡",
    );
    let question = rx(
        &QUESTION_RE,
        r"[?？]|请问|想问|想请教|能否|可否|是否方便|可以发.{0,6}简历给您|方便.{0,6}吗|能不能|可不可以|要不要|需不需要|[吗呢][。！!，,、…]*$|吗[。！!，,]|您觉得如何",
    );
    let bullet = rx(&BULLET_RE, r"[•·▪●]|(?:^|\s)[-*]\s|(?:^|\s)\d+[.、]\s?");
    let sent = rx(
        &SENT_RE,
        r"查收|已.{0,5}(?:投递|发送|发给|发来|发出|附上|上传|提交|投了|发了)|(?:简历|附件).{0,6}(?:已发|已投|发您|发给|发了|发过|投了|附上|随附|发送完)|(?:附上|随附|发了|发送了|投递了).{0,5}(?:简历|附件)",
    );
    let promise = rx(
        &PROMISE_RE,
        r"保证|承诺|确保|一定(?:能|会|可以|到|完成|做到|没问题)|肯定(?:能|会|可以|行|没问题)|绝对|必然|随时|马上|立刻|立即|当天|包过|包会|随叫随到|发誓|担保",
    );
    let sensitive = rx(
        &SENSITIVE_RE,
        r"(?i)面试|笔试|薪资|工资|薪水|薪酬|月薪|年薪|底薪|提成|待遇|福利|五险一金|社保|公积金|offer|录用|入职|到岗|离职|加班|双休|户口|籍贯|年龄|婚育|婚姻|生育|怀孕|身份证|手机号|电话号码|微信|住址|地址|家庭|隐私|健康|病史|政治面貌|民族|宗教",
    );

    let trimmed = greeting.trim();
    if trimmed.is_empty() {
        return Err("模型未返回招呼文案".into());
    }
    if trimmed.contains('\n') || trimmed.contains('\r')
        || trimmed.chars().any(|c| {
            c.is_control()
                || matches!(c, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}' | '\u{feff}')
        })
    {
        return Err("招呼文案含控制字符或换行".into());
    }
    if greeting_units(trimmed) > 100 {
        return Err("招呼文案超过 100 格".into());
    }
    if !crate::llm::allows_draft(trimmed) {
        return Err("招呼文案包含 GitHub 或提问".into());
    }
    if pii.is_match(trimmed) {
        return Err("招呼文案含联系方式/链接/隐私信息".into());
    }
    if question.is_match(trimmed) {
        return Err("招呼文案含提问".into());
    }
    if bullet.is_match(trimmed) {
        return Err("招呼文案含列表符号".into());
    }
    if trimmed
        .chars()
        .any(|c| matches!(c as u32, 0x1F300..=0x1FAFF | 0x2600..=0x27BF | 0x1F000..=0x1F2FF))
    {
        return Err("招呼文案含表情".into());
    }
    if sent.is_match(trimmed) {
        return Err("招呼文案声称已发送简历/附件".into());
    }
    if promise.is_match(trimmed) {
        return Err("招呼文案含承诺/绝对化用语".into());
    }
    if sensitive.is_match(trimmed) {
        return Err("招呼文案涉及敏感话题".into());
    }
    for term in forbidden {
        if term.chars().count() >= 2 && trimmed.contains(term.as_str()) {
            return Err("招呼文案包含真实公司/姓名/链接信息".into());
        }
    }
    let fact_guard = crate::matcher::fact_guard_check(safe_resume, &json!(trimmed));
    if fact_guard.get("passed").and_then(|v| v.as_bool()) != Some(true) {
        return Err("招呼文案未通过简历事实校验".into());
    }

    let corpus_value = json!({ "job": safe_job, "resume": safe_resume });
    let corpus = serde_json::to_string(&corpus_value)
        .unwrap_or_default()
        .to_lowercase();
    let ascii_re = rx(&ASCII_TOKEN_RE, r"[A-Za-z][A-Za-z0-9+#_-]*");
    let number_re = rx(&NUMBER_RE, r"\d+(?:\.\d+)?");
    let year_re = rx(&YEAR_RE, r"(?:\d+|[一二三四五六七八九十两]+)\s*年");
    let mut tokens = std::collections::HashSet::new();
    for m in ascii_re.find_iter(&corpus) {
        tokens.insert(m.as_str().to_lowercase());
    }
    for m in number_re.find_iter(&corpus) {
        tokens.insert(m.as_str().to_string());
    }
    for m in ascii_re.find_iter(trimmed) {
        if !tokens.contains(&m.as_str().to_lowercase()) {
            return Err("招呼文案出现素材未支持的英文/技术名词".into());
        }
    }
    for m in number_re.find_iter(trimmed) {
        if !tokens.contains(m.as_str()) {
            return Err("招呼文案出现素材未支持的数字".into());
        }
    }
    for m in year_re.find_iter(trimmed) {
        let claim = m.as_str().replace(' ', "").to_lowercase();
        if !corpus.contains(&claim) {
            return Err("招呼文案出现素材未支持的年限".into());
        }
    }
    Ok(trimmed.to_string())
}

fn validate_draft_response(
    resp: &Value,
    safe_job: &Value,
    safe_resume: &Value,
    forbidden: &[String],
) -> Result<String, String> {
    if !resp.is_object() {
        return Err("draft_preview 响应不是 JSON 对象".into());
    }
    let error = err_text(resp);
    if !error.is_empty() {
        return Err(format!("draft_preview 返回错误：{error}"));
    }
    if resp.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        return Err("draft_preview 未返回 ok=true".into());
    }
    if resp.get("used_llm").and_then(|v| v.as_bool()) != Some(true) {
        return Err("draft_preview 未使用 LLM（used_llm!=true）".into());
    }
    if resp.get("requested_model").and_then(|v| v.as_str()) != Some("group/free") {
        return Err("draft_preview 未核实 route=group/free".into());
    }
    for flag in ["local_fallback", "fallback_used"] {
        if let Some(v) = resp.get(flag) {
            if v.as_bool() != Some(false) {
                return Err(format!("draft_preview 禁止回退（{flag}）"));
            }
        }
    }
    if resp["local_fallback"] != false
        || resp["verified_free_model"] != true
        || !matches!(
            resp["response_model"].as_str(),
            Some(
                "hy4flash-free"
                    | "workbuddy-ai/hy4flash-free"
                    | "deepseek-v4.1-flash"
                    | "workbuddy-ai/deepseek-v4.1-flash"
            )
        )
    {
        return Err("无法确认免费组实际模型或未关闭回退，停止首招呼".into());
    }
    if resp
        .pointer("/greeting_fact_guard/passed")
        .and_then(|v| v.as_bool())
        == Some(false)
    {
        return Err("draft_preview 文案事实检查未通过".into());
    }
    let greeting = resp
        .get("greeting")
        .and_then(|v| v.as_str())
        .ok_or("draft_preview 缺少 greeting")?;
    validate_greeting(greeting, safe_job, safe_resume, forbidden)
}

fn offerrouter_binary_name() -> &'static str {
    if cfg!(windows) {
        "offerrouter.exe"
    } else {
        "offerrouter"
    }
}

fn offerrouter_candidate_names() -> &'static [&'static str] {
    if cfg!(windows) {
        &["offerrouter.exe", "offerrouter"]
    } else {
        &["offerrouter", "offerrouter.exe"]
    }
}

fn offerrouter_in_dir(dir: &Path) -> Option<PathBuf> {
    for name in offerrouter_candidate_names() {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn find_offerrouter_cli(exe_dir: Option<&Path>, homes: &[PathBuf]) -> Option<PathBuf> {
    if let Some(dir) = exe_dir {
        if let Some(found) = offerrouter_in_dir(dir) {
            return Some(found);
        }
    }
    for home in homes {
        if let Some(found) = offerrouter_in_dir(&home.join(".local").join("bin")) {
            return Some(found);
        }
    }
    None
}

fn installed_offerrouter_path() -> Result<PathBuf, String> {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|path| path.parent().map(Path::to_path_buf));
    let mut homes = Vec::new();
    for key in ["HOME", "USERPROFILE"] {
        if let Some(raw) = std::env::var_os(key) {
            if !raw.is_empty() {
                let path = PathBuf::from(raw);
                if !homes.contains(&path) {
                    homes.push(path);
                }
            }
        }
    }
    if let Some(home) = dirs::home_dir() {
        if !homes.contains(&home) {
            homes.push(home);
        }
    }
    if let Some(found) = find_offerrouter_cli(exe_dir.as_deref(), &homes) {
        return Ok(found);
    }
    let name = offerrouter_binary_name();
    Err(format!(
        "缺少依赖：未找到 offerrouter CLI（{name}）。请先安装 OfferRouter CLI，并将其放到程序同目录或 ~/.local/bin/ 后再试"
    ))
}

fn absolute_data_dir(state: &AppState) -> Result<PathBuf, String> {
    let dir = &state.db.data_dir;
    let absolute = if dir.is_absolute() {
        dir.clone()
    } else {
        std::env::current_dir()
            .map_err(|e| format!("无法获取当前目录：{e}"))?
            .join(dir)
    };
    if !absolute.is_dir() {
        return Err("数据目录不存在或不可用".into());
    }
    Ok(absolute)
}

async fn run_draft_binary(
    state: &AppState,
    binary: &Path,
    input: &Value,
    forbidden: &[String],
) -> Result<String, String> {
    if !binary.is_file() {
        return Err(format!(
            "缺少依赖：未找到 offerrouter CLI（{}）",
            binary.display()
        ));
    }
    let data_dir = absolute_data_dir(state)?;
    let payload = serde_json::to_string(input).map_err(|e| format!("序列化拟稿素材失败：{e}"))?;

    let mut command = Command::new(binary);
    command
        .arg("draft_preview")
        .arg("-")
        .current_dir(&data_dir)
        .env("OFFERROUTER_DATA_DIR", &data_dir)
        .env_remove("OFFERROUTER_WORKBUDDY_BASE")
        .env_remove("OFFERROUTER_TOOLS")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = command
        .spawn()
        .map_err(|e| format!("启动 offerrouter draft_preview 失败：{e}"))?;
    {
        let mut stdin = child.stdin.take().ok_or("无法向 draft_preview 写入参数")?;
        stdin
            .write_all(payload.as_bytes())
            .await
            .map_err(|e| format!("向 draft_preview 写入参数失败：{e}"))?;
        let _ = stdin.shutdown().await;
    }
    let output = tokio::time::timeout(Duration::from_secs(120), child.wait_with_output())
        .await
        .map_err(|_| "draft_preview 执行超时".to_string())?
        .map_err(|e| format!("等待 draft_preview 结果失败：{e}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let resp = match parse_json_response(&stdout) {
        Ok(v) => v,
        Err(e) => {
            if !output.status.success() {
                let detail = if stderr.is_empty() {
                    format!("退出码 {:?}", output.status.code())
                } else {
                    clip_chars(&stderr, 240)
                };
                return Err(format!("draft_preview 失败：{detail}"));
            }
            return Err(e);
        }
    };
    if !output.status.success() {
        let error = err_text(&resp);
        if !error.is_empty() {
            return Err(format!("draft_preview 失败：{error}"));
        }
        return Err(format!(
            "draft_preview 退出码非零：{:?}",
            output.status.code()
        ));
    }
    validate_draft_response(&resp, &input["job"], &input["resume"], forbidden)
}

/// 只调用本机已安装的 offerrouter draft_preview（greeting + group/free），
/// 仅提交脱敏岗位/简历，并校验 LLM 使用、路由、错误与文案安全性。
pub async fn draft(state: &AppState, job: &Value) -> Result<String, String> {
    qualify(state, job)?;
    let id = extract_job_id(job).ok_or("缺少有效岗位 id")?;
    let row = state.db.get_job_by_id(id).ok_or("岗位不存在")?;
    let resume = state.db.get_primary_resume();
    let (input, forbidden) = build_draft_input(&row, &resume)?;
    let binary = installed_offerrouter_path()?;
    run_draft_binary(state, &binary, &input, &forbidden).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::NoopEventSink;
    use crate::db::Database;
    use std::sync::Arc;

    const TEST_ACCOUNT: &str = "acct-sample-01";

    fn with_state<T>(f: impl FnOnce(&AppState) -> T) -> T {
        let dir = std::env::temp_dir().join(format!(
            "offer-auto-candidate-{}-{}",
            std::process::id(),
            rand::random::<u64>()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db = Database::open_in_dir(&dir).unwrap();
        db.set_setting("active_profile_id", TEST_ACCOUNT).unwrap();
        let mut tracks = db.get_tracks();
        let mut track = tracks.remove(0);
        track["profile_id"] = json!(TEST_ACCOUNT);
        db.upsert_track(&track).unwrap();
        db.update_platform_sync_state("boss", &json!({ "profile_id": TEST_ACCOUNT }))
            .unwrap();
        let state = AppState::new(Arc::new(db), Arc::new(NoopEventSink));
        let out = f(&state);
        drop(state);
        let _ = std::fs::remove_dir_all(&dir);
        out
    }

    fn configure_preferences(state: &AppState) {
        let patch = json!({
            "expected_cities": json!(["样例"]).to_string(),
            "target_salary_min_k": "20",
            "target_salary_max_k": "25",
            "filter_min_salary_k": "18",
            "watchlist_keywords": json!(["示例"]).to_string(),
            "search_query": "",
            "custom_include_keywords": "",
            "custom_exclude_keywords": "外包、驻场"
        });
        state
            .db
            .set_settings_map(patch.as_object().unwrap())
            .unwrap();
    }

    fn seed_job(db: &Database, ext: &str, overrides: Value) -> i64 {
        let mut base = json!({
            "external_id": ext,
            "platform": "boss",
            "job_title": "示例工程师",
            "company_name": format!("虚构星河{}有限公司", ext),
            "city": "样例市",
            "salary_range": "21-24K",
            "experience_req": "经验不限",
            "jd_text": "负责示例产品的方案设计、流程梳理与文档协作，使用 AlphaTool 与 BetaTool。",
            "job_url": format!("https://www.zhipin.com/job_detail/{ext}.html"),
            "source_profile_id": TEST_ACCOUNT,
            "match_score": 88,
            "filter_status": "PASS",
            "apply_advice": "REVISE_FIRST",
            "risk_score": 10,
            "zone": "GREEN",
            "status": "NEW"
        });
        if let Some(obj) = overrides.as_object() {
            for (k, v) in obj {
                base[k.as_str()] = v.clone();
            }
        }
        let (id, _) = db.upsert_job(&base).unwrap();
        id
    }

    fn settings_map(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn qualifies_valid_boss_job_using_explicit_preferences_and_account() {
        with_state(|state| {
            configure_preferences(state);
            let id = seed_job(&state.db, "valid", json!({}));
            let out = qualify(
                state,
                &json!({
                    "id": id,
                    "company_name": "伪造公司",
                    "match_score": 1,
                    "platform": "other"
                }),
            )
            .unwrap();
            assert_eq!(out["jobId"], json!(id.to_string()));
            assert_eq!(out["accountId"], TEST_ACCOUNT);
            assert_eq!(out["city"], "样例");
            assert_eq!(out["title"], "示例工程师");
            assert_eq!(out["salary"], "21-24K");
            assert_eq!(
                out["url"],
                json!("https://www.zhipin.com/job_detail/valid.html")
            );
            assert!(out["company"].as_str().unwrap().starts_with("虚构星河"));
            for key in [
                "url",
                "jobId",
                "accountId",
                "company",
                "title",
                "city",
                "jd",
                "salary",
            ] {
                assert!(!out[key].as_str().unwrap().trim().is_empty(), "{key}");
            }
        });
    }

    #[test]
    fn rejects_when_no_explicit_match_criteria() {
        with_state(|state| {
            let id = seed_job(&state.db, "nocriteria", json!({}));
            let err = qualify(state, &json!({"id": id})).unwrap_err();
            assert!(err.contains("未配置"), "{err}");

            state
                .db
                .set_setting("expected_cities", r#"["样例"]"#)
                .unwrap();
            let err = qualify(state, &json!({"id": id})).unwrap_err();
            assert!(err.contains("薪资"), "{err}");

            state.db.set_setting("target_salary_min_k", "20").unwrap();
            state.db.set_setting("target_salary_max_k", "25").unwrap();
            let err = qualify(state, &json!({"id": id})).unwrap_err();
            assert!(err.contains("关键词"), "{err}");

            state
                .db
                .set_setting("watchlist_keywords", r#"["示例"]"#)
                .unwrap();
            assert!(qualify(state, &json!({"id": id})).is_ok());
        });
    }

    #[test]
    fn criteria_require_explicit_city_salary_and_keywords() {
        let base = [
            ("active_profile_id", "acct-a"),
            ("expected_cities", r#"["样例"]"#),
            ("target_salary_min_k", "20"),
            ("target_salary_max_k", "25"),
            ("watchlist_keywords", r#"["示例"]"#),
        ];
        let ok = load_criteria(&settings_map(&base)).unwrap();
        assert_eq!(ok.account_id, "acct-a");
        assert_eq!(ok.cities, vec!["样例".to_string()]);

        let mut pairs = base.to_vec();
        pairs[1] = ("expected_cities", "全国");
        assert!(load_criteria(&settings_map(&pairs)).is_err());

        let mut pairs = base.to_vec();
        pairs[1] = ("expected_cities", "[]");
        pairs.push(("search_city_name", "样例市"));
        let fallback = load_criteria(&settings_map(&pairs)).unwrap();
        assert_eq!(fallback.cities, vec!["样例".to_string()]);

        let mut pairs = base.to_vec();
        pairs[1] = ("expected_cities", "[]");
        pairs.push(("search_city_name", "全国"));
        assert!(load_criteria(&settings_map(&pairs)).is_err());

        let mut pairs = base.to_vec();
        pairs[0] = ("active_profile_id", "");
        assert!(load_criteria(&settings_map(&pairs)).is_err());

        let mut pairs = base.to_vec();
        pairs[3] = ("target_salary_max_k", "15");
        assert!(load_criteria(&settings_map(&pairs)).is_err());

        let mut pairs = base.to_vec();
        pairs
            .iter_mut()
            .find(|(k, _)| *k == "target_salary_min_k")
            .unwrap()
            .1 = "0";
        assert!(load_criteria(&settings_map(&pairs)).is_err());

        let mut pairs = base.to_vec();
        pairs.push(("filter_min_salary_k", "not-a-number"));
        assert!(load_criteria(&settings_map(&pairs)).is_err());

        let mut pairs = base.to_vec();
        pairs[4] = ("watchlist_keywords", "[]");
        pairs.push(("search_query", "示例"));
        assert!(load_criteria(&settings_map(&pairs)).is_ok());

        let mut pairs = base.to_vec();
        pairs[4] = ("watchlist_keywords", "[]");
        pairs.push(("custom_include_keywords", "AlphaTool, 示例"));
        let include = load_criteria(&settings_map(&pairs)).unwrap();
        assert_eq!(include.include_keywords.len(), 2);

        let mut pairs = base.to_vec();
        pairs[4] = ("watchlist_keywords", "[]");
        assert!(load_criteria(&settings_map(&pairs)).is_err());
    }

    #[test]
    fn rejects_non_boss_wrong_city_and_non_fulltime() {
        with_state(|state| {
            configure_preferences(state);
            let other_platform = seed_job(&state.db, "plat", json!({"platform": "zhaopin"}));
            assert!(qualify(state, &json!({"id": other_platform})).is_err());

            let wrong_city = seed_job(&state.db, "city", json!({"city": "他城"}));
            assert!(qualify(state, &json!({"id": wrong_city})).is_err());

            let ambiguous_city = seed_job(&state.db, "city2", json!({"city": "样例/他城"}));
            assert!(qualify(state, &json!({"id": ambiguous_city})).is_err());

            let intern = seed_job(&state.db, "intern", json!({"job_title": "示例实习生"}));
            assert!(qualify(state, &json!({"id": intern})).is_err());
        });
    }

    #[test]
    fn rejects_non_target_roles_and_low_match_or_filtered() {
        with_state(|state| {
            configure_preferences(state);
            let off_role = seed_job(&state.db, "offrole", json!({"job_title": "其他工程师"}));
            assert!(qualify(state, &json!({"id": off_role})).is_err());

            let excluded_title = seed_job(
                &state.db,
                "extitle",
                json!({"job_title": "示例外包工程师"}),
            );
            assert!(qualify(state, &json!({"id": excluded_title})).is_err());

            let excluded_jd = seed_job(
                &state.db,
                "exjd",
                json!({"jd_text": "负责示例业务，本岗位为驻场协作。"}),
            );
            assert!(qualify(state, &json!({"id": excluded_jd})).is_err());

            let low = seed_job(&state.db, "low", json!({"match_score": 79}));
            assert!(qualify(state, &json!({"id": low})).is_err());

            let filtered = seed_job(&state.db, "filtered", json!({"filter_status": "FILTERED"}));
            assert!(qualify(state, &json!({"id": filtered})).is_err());

            let low_fit = seed_job(&state.db, "lowfit", json!({"apply_advice": "LOW_FIT"}));
            assert!(qualify(state, &json!({"id": low_fit})).is_err());

            let below_floor = seed_job(&state.db, "salfloor", json!({"salary_range": "5-6K"}));
            let err = qualify(state, &json!({"id": below_floor})).unwrap_err();
            assert!(err.contains("最低薪资"), "{err}");

            let out_of_range = seed_job(&state.db, "salrange", json!({"salary_range": "30-40K"}));
            let err = qualify(state, &json!({"id": out_of_range})).unwrap_err();
            assert!(err.contains("目标"), "{err}");

            let bad_url = seed_job(
                &state.db,
                "url",
                json!({"job_url": "https://example.com/job_detail/1.html"}),
            );
            assert!(qualify(state, &json!({"id": bad_url})).is_err());
        });
    }

    #[test]
    fn rejects_status_history_blacklist_and_risk() {
        with_state(|state| {
            configure_preferences(state);
            let rejected = seed_job(&state.db, "rej", json!({}));
            let mut patch = serde_json::Map::new();
            patch.insert("status".into(), json!("REJECTED"));
            state.db.update_job_fields(rejected, &patch).unwrap();
            assert!(qualify(state, &json!({"id": rejected})).is_err());

            let delivered = seed_job(&state.db, "del", json!({}));
            let mut patch = serde_json::Map::new();
            patch.insert("status".into(), json!("DELIVERED"));
            state.db.update_job_fields(delivered, &patch).unwrap();
            assert!(qualify(state, &json!({"id": delivered})).is_err());

            let yellow = seed_job(
                &state.db,
                "yellow",
                json!({"zone": "YELLOW", "risk_score": 45}),
            );
            assert!(qualify(state, &json!({"id": yellow})).is_err());

            let black = seed_job(&state.db, "black", json!({}));
            let company = state.db.get_job_by_id(black).unwrap()["company_name"]
                .as_str()
                .unwrap()
                .to_string();
            state.db.add_blacklist(&company, "测试拉黑").unwrap();
            assert!(qualify(state, &json!({"id": black})).is_err());

            let hist = seed_job(&state.db, "hist", json!({}));
            let company = state.db.get_job_by_id(hist).unwrap()["company_name"]
                .as_str()
                .unwrap()
                .to_string();
            state
                .db
                .insert_delivery_log(&json!({
                    "job_id": hist,
                    "company_name": company,
                    "profile_id": TEST_ACCOUNT,
                    "platform": "boss",
                    "action": "GREET",
                    "status": "SENT"
                }))
                .unwrap();
            assert!(qualify(state, &json!({"id": hist})).is_err());

            let chatted = seed_job(&state.db, "chat", json!({}));
            let mut patch = serde_json::Map::new();
            patch.insert(
                "chat_messages".into(),
                json!([{"sender": "HR", "text": "你好"}]),
            );
            patch.insert("boss_stage".into(), json!("CHATTING"));
            state.db.update_job_fields(chatted, &patch).unwrap();
            assert!(qualify(state, &json!({"id": chatted})).is_err());
        });
    }

    #[test]
    fn rejects_account_mismatch_and_breaker() {
        with_state(|state| {
            configure_preferences(state);
            let id = seed_job(&state.db, "acc", json!({}));
            state
                .db
                .set_setting("active_profile_id", "acct-other")
                .unwrap();
            assert!(qualify(state, &json!({"id": id})).is_err());
            state
                .db
                .set_setting("active_profile_id", TEST_ACCOUNT)
                .unwrap();

            let wrong_bind = seed_job(
                &state.db,
                "bind",
                json!({"source_profile_id": "acct-other"}),
            );
            assert!(qualify(state, &json!({"id": wrong_bind})).is_err());

            state.db.set_track_breaker(TEST_ACCOUNT, "安全验证");
            assert!(qualify(state, &json!({"id": id})).is_err());
            state.db.clear_track_breaker(Some(TEST_ACCOUNT));

            state
                .db
                .update_platform_sync_state(
                    "boss",
                    &json!({
                        "profile_id": "acct-other"
                    }),
                )
                .unwrap();
            assert!(qualify(state, &json!({"id": id})).is_err());
            state
                .db
                .update_platform_sync_state(
                    "boss",
                    &json!({
                        "profile_id": TEST_ACCOUNT,
                        "status": "VERIFICATION_REQUIRED"
                    }),
                )
                .unwrap();
            assert!(qualify(state, &json!({"id": id})).is_err());
        });
    }

    #[test]
    fn city_and_salary_validation_follow_configured_preferences() {
        let cities = vec!["样例".to_string(), "另一".to_string()];
        assert_eq!(match_configured_city("样例市", &cities).unwrap(), "样例");
        assert_eq!(
            match_configured_city("样例·东区", &cities).unwrap(),
            "样例"
        );
        assert!(match_configured_city("样例/另一", &cities).is_err());
        assert!(match_configured_city("样例另一", &cities).is_err());
        assert!(match_configured_city("他城", &cities).is_err());

        let criteria = MatchCriteria {
            account_id: "acct-a".into(),
            cities,
            min_salary_k: 18.0,
            target_salary_min_k: 20.0,
            target_salary_max_k: 25.0,
            include_keywords: vec!["示例".into()],
            exclude_keywords: vec!["外包".into()],
        };
        assert!(validate_salary("20-25K", &criteria).is_ok());
        assert!(validate_salary("21-24K·13薪", &criteria).is_ok());
        assert!(validate_salary("2-2.5万", &criteria).is_ok());
        assert!(validate_salary("30-40K", &criteria).is_err());
        assert!(validate_salary("12-16K", &criteria).is_err());
        assert!(validate_salary("20-25", &criteria).is_err());
        let mut stricter = criteria.clone();
        stricter.min_salary_k = 22.0;
        assert!(validate_salary("20-25K", &stricter).is_err());
    }

    #[test]
    fn title_and_jd_use_user_keywords_and_exclusions() {
        let criteria = MatchCriteria {
            account_id: "acct-a".into(),
            cities: vec!["样例".into()],
            min_salary_k: 0.0,
            target_salary_min_k: 20.0,
            target_salary_max_k: 25.0,
            include_keywords: vec!["Go".into(), "示例".into()],
            exclude_keywords: vec!["外包".into()],
        };
        assert!(validate_title("Go Engineer", &criteria).is_ok());
        assert!(validate_title("Google Engineer", &criteria).is_err());
        assert!(validate_title("示例外包专员", &criteria).is_err());
        assert!(validate_jd("负责示例业务协作。", &criteria).is_ok());
        assert!(validate_jd("负责示例业务，外包驻场。", &criteria).is_err());
    }

    fn fake_row_and_resume() -> (Value, Value) {
        (
            json!({
                "id": 7,
                "company_name": "样例星河科技有限公司",
                "job_title": "示例工程师",
                "city": "样例市",
                "salary_range": "21-24K",
                "job_url": "https://www.zhipin.com/job_detail/demo.html",
                "recruiter_name": "李招聘",
                "jd_text": "样例星河科技有限公司招聘示例工程师，负责示例业务协作，联系邮箱 hr@sample.example，电话 13800138000。"
            }),
            json!({
                "candidate_name": "候选人甲",
                "years_label": "3年",
                "summary": "候选人甲，电话 13800138000，邮箱 candidate@example.com，曾在样例星河科技有限公司负责示例业务协作。",
                "skills": ["AlphaTool", "BetaTool"],
                "experiences": [{
                    "company": "样例星河科技有限公司",
                    "role": "示例专员",
                    "content": "负责示例业务协作，微信 wxid_sample01。"
                }],
                "projects": [{
                    "name": "内部样例项目",
                    "role": "示例角色",
                    "content": "参与示例流程整理。"
                }],
                "education": [{
                    "school": "样例学院",
                    "major": "示例专业",
                    "degree": "本科"
                }],
                "raw_text": "住址：样例市东区示例路 1 号 13800138000"
            }),
        )
    }

    #[test]
    fn draft_input_is_desensitized_and_minimal() {
        let (row, resume) = fake_row_and_resume();
        let (input, forbidden) = build_draft_input(&row, &resume).unwrap();
        assert_eq!(input["mode"], "greeting");
        assert_eq!(input["route"], "group/free");
        assert!(input.get("stylePrompt").is_none());
        let raw = input.to_string();
        for secret in [
            "候选人甲",
            "样例星河科技有限公司",
            "13800138000",
            "candidate@example.com",
            "hr@sample.example",
            "wxid_sample01",
            "样例学院",
            "内部样例项目",
            "样例市东区示例路",
            "https://www.zhipin.com/job_detail/demo.html",
            "李招聘",
        ] {
            assert!(!raw.contains(secret), "leaked {secret}: {raw}");
        }
        assert_eq!(input["job"]["company_name"], "目标公司");
        assert_eq!(input["job"]["salary_range"], "面议");
        assert!(input["resume"].get("candidate_name").is_none());
        assert!(input["resume"].get("raw_text").is_none());
        assert_eq!(input["resume"]["skills"][0], "AlphaTool");
        assert!(forbidden
            .iter()
            .any(|s| s.as_str() == "样例星河科技有限公司"));
    }

    #[test]
    fn draft_response_validation_checks_llm_route_errors_and_safety() {
        let (row, resume) = fake_row_and_resume();
        let (input, forbidden) = build_draft_input(&row, &resume).unwrap();
        let job = &input["job"];
        let safe_resume = &input["resume"];
        let good = json!({
            "ok": true,
            "used_llm": true,
            "requested_model": "group/free",
            "configured_model": "group/free",
            "local_fallback": false,
            "verified_free_model": true,
            "response_model": "deepseek-v4.1-flash",
            "greeting": "您好，我参与过示例业务协作，熟悉 AlphaTool 和 BetaTool，期待交流。"
        });
        let expected = "您好，我参与过示例业务协作，熟悉 AlphaTool 和 BetaTool，期待交流。";
        assert_eq!(
            validate_draft_response(&good, job, safe_resume, &forbidden).unwrap(),
            expected
        );

        let mut route_only = good.clone();
        route_only["response_model"] = json!("group/free");
        route_only["verified_free_model"] = json!(false);
        assert!(validate_draft_response(&route_only, job, safe_resume, &forbidden).is_err());

        let mut undisclosed = good.clone();
        undisclosed["response_model"] = Value::Null;
        undisclosed["verified_free_model"] = json!(false);
        assert!(validate_draft_response(&undisclosed, job, safe_resume, &forbidden).is_err());

        let mut no_llm = good.clone();
        no_llm["used_llm"] = json!(false);
        assert!(validate_draft_response(&no_llm, job, safe_resume, &forbidden).is_err());

        let mut wrong_route = good.clone();
        wrong_route["requested_model"] = json!("paid-route");
        assert!(validate_draft_response(&wrong_route, job, safe_resume, &forbidden).is_err());

        let mut fallback = good.clone();
        fallback["local_fallback"] = json!(true);
        assert!(validate_draft_response(&fallback, job, safe_resume, &forbidden).is_err());

        let mut error = good.clone();
        error["llm_error"] = json!("HTTP 429");
        assert!(validate_draft_response(&error, job, safe_resume, &forbidden).is_err());

        let mut unknown_model = good.clone();
        unknown_model["response_model"] = json!("other-model");
        unknown_model["verified_free_model"] = json!(false);
        assert!(validate_draft_response(&unknown_model, job, safe_resume, &forbidden).is_err());

        for bad_greeting in [
            "您好，请问您还在看机会吗？".to_string(),
            "您好，我已投递简历，请查收。".to_string(),
            "您好，我保证能胜任这个岗位。".to_string(),
            "您好，我的期望薪资是 15K。".to_string(),
            "您好，我熟悉 AlphaTool，随时可以入职。".to_string(),
            "您好，我的电话是 13800138000。".to_string(),
            "您好，我参与过示例业务协作。\n第二行".to_string(),
            format!("您好，{}", "样".repeat(101)),
        ] {
            let mut bad = good.clone();
            bad["greeting"] = json!(bad_greeting.as_str());
            assert!(
                validate_draft_response(&bad, job, safe_resume, &forbidden).is_err(),
                "{bad_greeting}"
            );
        }

        let mut unsupported = good.clone();
        unsupported["greeting"] = json!("您好，我熟悉 GammaTool，参与过示例业务协作。");
        assert!(validate_draft_response(&unsupported, job, safe_resume, &forbidden).is_err());

        let mut leaked = good.clone();
        leaked["greeting"] = json!("您好，我是候选人甲，参与过示例业务协作。");
        assert!(validate_draft_response(&leaked, job, safe_resume, &forbidden).is_err());
    }

    #[test]
    fn locates_offerrouter_cli_next_to_exe_or_in_local_bin() {
        let root = std::env::temp_dir().join(format!(
            "offer-cli-locate-{}-{}",
            std::process::id(),
            rand::random::<u64>()
        ));
        let exe_dir = root.join("app");
        let home = root.join("home");
        std::fs::create_dir_all(&exe_dir).unwrap();
        std::fs::create_dir_all(&home).unwrap();
        assert!(find_offerrouter_cli(Some(&exe_dir), std::slice::from_ref(&home)).is_none());

        let local_bin = home.join(".local").join("bin");
        std::fs::create_dir_all(&local_bin).unwrap();
        let home_cli = local_bin.join(offerrouter_binary_name());
        std::fs::write(&home_cli, b"stub").unwrap();
        assert_eq!(
            find_offerrouter_cli(Some(&exe_dir), std::slice::from_ref(&home)),
            Some(home_cli)
        );

        let same_dir_cli = exe_dir.join(offerrouter_binary_name());
        std::fs::write(&same_dir_cli, b"stub").unwrap();
        assert_eq!(
            find_offerrouter_cli(Some(&exe_dir), &[home]),
            Some(same_dir_cli)
        );
        let _ = std::fs::remove_dir_all(&root);
    }
}
