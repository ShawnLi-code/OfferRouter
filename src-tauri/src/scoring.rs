use crate::profiles::contains_ascii_token_boundary;
use chrono::Datelike;
use regex::Regex;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

const FINANCING_A_PLUS: &[&str] = &[
    "A轮", "A+轮", "Pre-B", "B轮", "B+轮", "C轮", "C+轮", "D轮", "D轮及以上",
    "E轮", "F轮", "已上市", "上市", "IPO", "主板", "创业板", "科创板", "港股", "美股",
];
const FINANCING_B_PLUS: &[&str] = &[
    "B轮", "B+轮", "C轮", "C+轮", "D轮", "D轮及以上", "E轮", "F轮", "战略投资",
];
const FINANCING_IPO: &[&str] = &["已上市", "上市", "IPO", "A股", "港股", "美股", "科创板", "创业板", "主板"];

const OUTSOURCING_VENDORS: &[&str] = &[
    "软通", "中软", "博彦", "文思海辉", "法本", "德科", "科锐", "诚迈",
    "华钦", "佰钧成", "润和", "宇信", "长亮", "神州信息", "东软", "柯莱特",
    "中电金信", "高伟达", "新致软件", "信雅达", "赢时胜",
];

const SOE_FINANCE_KEYWORDS: &[&str] = &[
    "国企", "央企", "国有", "国资", "事业单位", "研究院",
    "银行", "金融", "证券", "基金", "保险", "信托", "期货", "消费金融", "消金", "支付清算", "征信",
];

const OUTSOURCING_JD_KEYWORDS: &[&str] = &[
    "驻场", "外包", "人力外派", "劳务派遣", "外派至", "驻点", "外协", "OD",
];

const HR_TITLES: &[&str] = &["HRBP", "猎头", "招聘专家", "TA", "HRG"];
const TECH_LEAD_TITLES: &[&str] = &[
    "研发总监", "测试经理", "CTO", "老板", "创始人", "联合创始人", "CEO",
    "技术总监", "测试总监", "QA总监", "研发经理", "总经理",
];

const NEGATIVE_PREFIXES: &[&str] = &[
    "不", "非", "无", "免", "零", "不是", "绝非", "并非", "不做", "没有", "不涉及", "无需", "不用",
];

const STRICT_SCAM_KEYWORDS: &[&str] = &[
    "培训贷", "先交费", "收费培训", "实训费用", "转行培训", "零基础包就业", "带薪培训收", "试岗期无薪", "购买课程",
];
const BAIT_NO_EXP_KEYWORDS: &[&str] = &["接受小白", "小白可投", "无经验可", "零基础", "接受转行"];
const BAIT_TRAINING_SIGNALS: &[&str] = &["包教包会", "岗前实训", "项目实训", "产教融合", "推荐就业", "人才孵化"];

#[derive(Debug, Clone)]
pub struct ScaleRange {
    pub min: i64,
    pub max: i64,
    pub bucket: String,
}

pub fn parse_scale_range(scale_text: &str) -> ScaleRange {
    let s = scale_text.replace(',', "");
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return ScaleRange { min: 0, max: 0, bucket: "未知".to_string() };
    }
    if Regex::new(r"10000\s*人?以上").unwrap().is_match(trimmed) {
        return ScaleRange { min: 10000, max: i64::MAX / 2, bucket: "10000+".to_string() };
    }
    if Regex::new(r"1000\s*[-~到]\s*9999").unwrap().is_match(trimmed) {
        return ScaleRange { min: 1000, max: 9999, bucket: "1000-9999".to_string() };
    }
    if Regex::new(r"500\s*[-~到]\s*999").unwrap().is_match(trimmed) {
        return ScaleRange { min: 500, max: 999, bucket: "500-999".to_string() };
    }
    if Regex::new(r"500\s*人?以上").unwrap().is_match(trimmed) {
        return ScaleRange { min: 500, max: i64::MAX / 2, bucket: "500+".to_string() };
    }
    if Regex::new(r"100\s*[-~到]\s*499").unwrap().is_match(trimmed) {
        return ScaleRange { min: 100, max: 499, bucket: "100-499".to_string() };
    }
    if Regex::new(r"20\s*[-~到]\s*99").unwrap().is_match(trimmed) {
        return ScaleRange { min: 20, max: 99, bucket: "20-99".to_string() };
    }
    if Regex::new(r"0\s*[-~到]\s*20|20人以下").unwrap().is_match(trimmed) {
        return ScaleRange { min: 0, max: 20, bucket: "0-20".to_string() };
    }
    let num_re = Regex::new(r"\d+").unwrap();
    let nums: Vec<i64> = num_re
        .find_iter(trimmed)
        .filter_map(|m| m.as_str().parse::<i64>().ok())
        .collect();
    if nums.len() >= 2 {
        let min = *nums.iter().min().unwrap_or(&0);
        let max = *nums.iter().max().unwrap_or(&0);
        return ScaleRange { min, max, bucket: format!("{min}-{max}") };
    }
    if nums.len() == 1 {
        return ScaleRange { min: nums[0], max: nums[0], bucket: nums[0].to_string() };
    }
    ScaleRange { min: 0, max: 0, bucket: trimmed.to_string() }
}

pub fn should_trigger_web_search(job: &Value) -> (bool, String) {
    let scale_str = job.get("scale").and_then(|v| v.as_str()).unwrap_or("");
    let fin_str = job.get("financing").and_then(|v| v.as_str()).unwrap_or("");
    let scale = parse_scale_range(scale_str);
    let scale_hit = scale.min >= 100 || scale.max >= 500;
    let fin_upper = fin_str.to_uppercase();
    let fin_hit = FINANCING_A_PLUS.iter().any(|k| fin_upper.contains(&k.to_uppercase()));
    let reason = if scale_hit && fin_hit {
        format!("规模({scale_str}) >= 100人 且 融资({fin_str}) >= A轮")
    } else if scale_hit {
        format!("规模({scale_str}) >= 100人")
    } else if fin_hit {
        format!("融资阶段({fin_str}) >= A轮")
    } else {
        "规模 < 100人 且 融资 < A轮（无需强制联网补查）".to_string()
    };
    (scale_hit || fin_hit, reason)
}

fn slice_last_chars(s: &str, byte_idx: usize, max_chars: usize) -> String {
    let before = &s[..byte_idx];
    let chars: Vec<char> = before.chars().collect();
    let start = chars.len().saturating_sub(max_chars);
    chars[start..].iter().collect()
}

pub fn has_unnegated_keyword(text: &str, keywords: &[&str]) -> Vec<String> {
    let mut hits = Vec::new();
    let text_lower = text.to_lowercase();
    for &kw in keywords {
        let is_ascii = !kw.is_empty() && kw.bytes().all(|b| b.is_ascii_alphanumeric());
        let strict_upper = is_ascii && kw == kw.to_uppercase();
        let hay = if strict_upper { text } else { text_lower.as_str() };
        let needle = if strict_upper { kw.to_string() } else { kw.to_lowercase() };

        let mut start = 0;
        let mut found_valid = false;
        while let Some(rel) = hay[start..].find(&needle) {
            let idx = start + rel;
            let end = idx + needle.len();
            let boundary_ok = if is_ascii {
                let hb = hay.as_bytes();
                let left = idx == 0 || !hb[idx - 1].is_ascii_alphanumeric();
                let right = end >= hb.len() || !hb[end].is_ascii_alphanumeric();
                left && right
            } else {
                true
            };
            if boundary_ok {
                let prefix = slice_last_chars(hay, idx, 5);
                let negated = NEGATIVE_PREFIXES.iter().any(|p| prefix.ends_with(p));
                if !negated {
                    found_valid = true;
                    break;
                }
            }
            start = idx + 1;
            while start < hay.len() && !hay.is_char_boundary(start) {
                start += 1;
            }
        }
        if found_valid {
            hits.push(kw.to_string());
        }
    }
    hits
}

fn matches_title_token(recruiter: &str, tokens: &[&str]) -> bool {
    let low = recruiter.to_lowercase();
    tokens.iter().any(|&tok| {
        let is_ascii = !tok.is_empty() && tok.bytes().all(|b| b.is_ascii_alphanumeric());
        if is_ascii {
            contains_ascii_token_boundary(&low, &tok.to_lowercase())
        } else {
            low.contains(&tok.to_lowercase())
        }
    })
}

pub fn detect_scam_or_bait(job: &Value) -> (bool, Vec<String>) {
    let title = job.get("job_title").and_then(|v| v.as_str()).unwrap_or("");
    let jd = job.get("jd_text").and_then(|v| v.as_str()).unwrap_or("");
    let intro = job.get("company_intro").and_then(|v| v.as_str()).unwrap_or("");
    let text = format!("{title}\n{jd}\n{intro}");

    let strict_hits = has_unnegated_keyword(&text, STRICT_SCAM_KEYWORDS);
    if !strict_hits.is_empty() {
        return (true, strict_hits);
    }
    let no_exp = has_unnegated_keyword(&text, BAIT_NO_EXP_KEYWORDS);
    let train = has_unnegated_keyword(&text, BAIT_TRAINING_SIGNALS);
    if !no_exp.is_empty() && !train.is_empty() {
        let mut combined = no_exp;
        combined.extend(train);
        return (true, combined);
    }
    (false, Vec::new())
}

pub fn evaluate_job_risk(
    job: &Value,
    intel: Option<&Value>,
    blacklisted: Option<&Value>,
    risk_mode: &str,
) -> Value {
    let company = job.get("company_name").and_then(|v| v.as_str()).unwrap_or("");
    let industry = job.get("industry").and_then(|v| v.as_str()).unwrap_or("");
    let jd = job.get("jd_text").and_then(|v| v.as_str()).unwrap_or("");
    let company_intro = job.get("company_intro").and_then(|v| v.as_str()).unwrap_or("");
    let title = job.get("job_title").and_then(|v| v.as_str()).unwrap_or("");
    let recruiter = job.get("recruiter_title").and_then(|v| v.as_str()).unwrap_or("");
    let financing = job.get("financing").and_then(|v| v.as_str()).unwrap_or("");
    let scale_str = job.get("scale").and_then(|v| v.as_str()).unwrap_or("");
    let customer_brand = job.get("customer_brand").and_then(|v| v.as_str()).unwrap_or("");
    let scale_info = parse_scale_range(scale_str);

    let combined_text = format!("{company}\n{industry}\n{title}\n{jd}\n{company_intro}");
    let soe_finance_hits = has_unnegated_keyword(&combined_text, SOE_FINANCE_KEYWORDS);
    let vendor_hits: Vec<String> = OUTSOURCING_VENDORS
        .iter()
        .filter(|v| company.contains(**v))
        .map(|v| v.to_string())
        .collect();
    let mut proxy_customer_hit = Vec::new();
    if !customer_brand.is_empty() && customer_brand != company {
        proxy_customer_hit.push(format!("代招甲方:{customer_brand}"));
    }
    let out_hay = format!("{title}\n{jd}\n{industry}\n{company_intro}");
    let mut out_kws: Vec<&str> = OUTSOURCING_JD_KEYWORDS.to_vec();
    out_kws.extend_from_slice(&["人才外包", "业务外包", "派遣", "人力资源服务"]);
    let outsourcing_jd_hits = has_unnegated_keyword(&out_hay, &out_kws);

    let is_soe_or_finance = !soe_finance_hits.is_empty();
    let is_outsourcing = !vendor_hits.is_empty() || !outsourcing_jd_hits.is_empty() || !proxy_customer_hit.is_empty();

    let fin_upper = financing.to_uppercase();
    let is_ipo = FINANCING_IPO.iter().any(|k| fin_upper.contains(&k.to_uppercase()));
    let is_b_plus = FINANCING_B_PLUS.iter().any(|k| fin_upper.contains(&k.to_uppercase()));
    let is_hrbp_or_hh = matches_title_token(recruiter, HR_TITLES);
    let is_tech_direct = matches_title_token(recruiter, TECH_LEAD_TITLES);

    let strict_jd_hits = has_unnegated_keyword(jd, &["严格背调", "背景调查", "大厂背景", "大厂经验", "一线大厂", "大厂优先", "BAT"]);
    let title_jd = format!("{title}\n{jd}");
    let urgent_jd_hits = has_unnegated_keyword(&title_jd, &["急招", "急聘", "独立负责测试", "独立负责", "0到1", "从0到1", "0-1"]);
    let fluff_hits = has_unnegated_keyword(&title_jd, &[
        "每周下午茶", "老板人好", "扁平化管理", "氛围轻松", "不加班", "高颜值团队", "带薪旅游",
    ]);
    let bang_re = Regex::new(r"[！!]{2,}").unwrap();
    let hype_bang_count = bang_re.find_iter(&title_jd).count();
    let exp_jd = format!("{}\n{}", job.get("experience_req").and_then(|v| v.as_str()).unwrap_or(""), jd);
    let open_gate = jd.contains("不限学历") && exp_jd.contains("经验不限");
    let hype_cake_risk = (open_gate && (!fluff_hits.is_empty() || hype_bang_count >= 1))
        || (fluff_hits.len() >= 2 && jd.chars().count() < 220);

    let mut all_outsourcing_hits = vendor_hits;
    all_outsourcing_hits.extend(outsourcing_jd_hits);
    all_outsourcing_hits.extend(proxy_customer_hit);

    let parsed = json!({
        "scale": { "min": scale_info.min, "max": scale_info.max, "bucket": scale_info.bucket },
        "financing": if financing.is_empty() { "未知" } else { financing },
        "is_soe_or_finance": is_soe_or_finance,
        "soe_finance_hits": soe_finance_hits,
        "is_outsourcing": is_outsourcing,
        "outsourcing_hits": all_outsourcing_hits,
        "is_ipo": is_ipo,
        "is_b_plus": is_b_plus,
        "recruiter_role": if is_tech_direct { "技术直招" } else if is_hrbp_or_hh { "HRBP/猎头" } else { "常规招聘者" },
        "is_tech_direct_hire": is_tech_direct,
        "is_hrbp_or_headhunter": is_hrbp_or_hh,
        "strict_jd_hits": strict_jd_hits,
        "urgent_jd_hits": urgent_jd_hits,
        "hype_cake_risk": hype_cake_risk,
        "fluff_hits": fluff_hits,
    });

    let (is_scam, scam_reasons) = detect_scam_or_bait(job);
    // strict_bgcheck 是旧版本设置，历史数据统一按 balanced 运行。
    let mode = match risk_mode {
        "big_tech" => "big_tech",
        _ => "balanced",
    };

    if let Some(bl) = blacklisted {
        let bl_comp = bl.get("company_name").and_then(|v| v.as_str()).unwrap_or(company);
        let bl_reason = bl.get("reason").and_then(|v| v.as_str()).unwrap_or("手动拉黑");
        let mut p_obj = parsed.as_object().cloned().unwrap_or_default();
        p_obj.insert("scam_reasons".to_string(), json!(scam_reasons));
        p_obj.insert("blacklisted".to_string(), json!(true));
        return json!({
            "parsed": p_obj,
            "risk_score": 100,
            "zone": "SKIP",
            "recommended_track": "跳过_黑名单企业",
            "evidence": [format!("命中黑名单拦截：{bl_comp}（{bl_reason}）")],
        });
    }

    if is_scam {
        let mut p_obj = parsed.as_object().cloned().unwrap_or_default();
        p_obj.insert("scam_reasons".to_string(), json!(scam_reasons));
        return json!({
            "parsed": p_obj,
            "risk_score": 95,
            "zone": "SKIP",
            "recommended_track": "跳过_疑似培训或引流",
            "evidence": [format!("反诈/引流闸门拦截：命中小白引流/收费实训特征（{}）", scam_reasons.join("、"))],
        });
    }

    let mut score: i64 = 10;
    let mut evidence: Vec<String> = vec!["基础分：10".to_string()];

    let intel_status = intel.and_then(|i| i.get("search_status")).and_then(|v| v.as_str()).unwrap_or("");
    let rep_neg: Vec<String> = intel
        .and_then(|i| i.get("reputation"))
        .and_then(|r| r.get("negative_tags"))
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
        .unwrap_or_default();
    let credit_warnings: Vec<String> = intel
        .and_then(|i| i.get("credit"))
        .and_then(|c| c.get("warnings"))
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
        .unwrap_or_default();
    let insured_count = intel
        .and_then(|i| i.get("credit"))
        .and_then(|c| c.get("insured_count"))
        .and_then(|v| v.as_i64());
    let job_pain_hits = has_unnegated_keyword(
        &combined_text,
        &["欠薪", "拖欠工资", "劳动仲裁", "单休", "强制加班", "暴力裁员", "驻场外包", "外包"],
    );
    let mut worker_red_flags = rep_neg.clone();
    for hit in job_pain_hits {
        if !worker_red_flags.iter().any(|x| x == &hit) {
            worker_red_flags.push(hit);
        }
    }
    let welfare_hits = extract_welfare_highlights(job);

    if is_outsourcing {
        score += 45;
        let mut h = all_outsourcing_hits.clone();
        h.truncate(5);
        evidence.push(format!("+45：命中驻场外包/人力外派信号（{}）", h.join("、")));
    }
    if hype_cake_risk {
        score += 25;
        let mut h = fluff_hits.clone();
        h.push("三不限/多叹号".to_string());
        h.truncate(3);
        evidence.push(format!("+25：JD 含画饼/三不限等风险特征（{}）", h.join("、")));
    }
    if !worker_red_flags.is_empty() {
        let penalty = (15 * worker_red_flags.len() as i64).min(45);
        score += penalty;
        evidence.push(format!(
            "+{penalty}：真实打工人负面槽点预警（{}）",
            worker_red_flags.join("、")
        ));
    }
    if !welfare_hits.is_empty() {
        evidence.push(format!("✨ 福利线索：{}（仅作正向参考，不抵消欠薪/仲裁等硬风险）", welfare_hits.join("、")));
    }
    let low_insured = insured_count.map(|c| c <= 3).unwrap_or(false);
    let mut w = Vec::new();
    for warning in &credit_warnings {
        if warning.starts_with("新成立企业") {
            evidence.push(format!("观察项：{warning}，经营记录较短，未据此扣分"));
        } else {
            w.push(warning.clone());
        }
    }
    if !w.is_empty() || low_insured {
        if low_insured {
            if let Some(c) = insured_count {
                w.push(format!("参保仅{c}人"));
            }
        }
        w.truncate(3);
        score += 15;
        evidence.push(format!("+15：企业信用线索待核实（{}）", w.join("、")));
    }
    if intel_status == "PENDING" && should_trigger_web_search(job).0 {
        evidence.push("待补查：建议继续核查主营业务、融资与真实口碑".to_string());
    }

    if mode == "big_tech" {
        if is_ipo || is_b_plus || scale_info.min >= 500 {
            score -= 15;
            let tag = if !financing.is_empty() { financing } else if !scale_str.is_empty() { scale_str } else { "规范企业" };
            evidence.push(format!("-15：大厂/已上市或中大规模稳健企业加分（{tag}）"));
        } else if scale_info.max > 0 && scale_info.max <= 20 && !is_b_plus && !is_ipo && !is_outsourcing {
            score += 15;
            evidence.push("+15：小微无融资团队（≤20人），建议面试核实稳定性".to_string());
        }
    } else {
        let mut attrs = Vec::new();
        if is_ipo { attrs.push(format!("已上市({financing})")); }
        else if is_b_plus { attrs.push(financing.to_string()); }
        if scale_info.min >= 500 { attrs.push(format!("{scale_str}中大厂")); }
        if is_soe_or_finance { attrs.push("国企/金融属性".to_string()); }
        if !attrs.is_empty() {
            evidence.push(format!("ℹ️ 企业属性：{}（通用背调不计风控）", attrs.join(" / ")));
        }
    }

    let risk_score = score.clamp(0, 100);
    let mut zone = "GREEN";
    let mut recommended_track = match mode {
        "big_tech" => "大厂稳健_优先投递",
        _ => "企业稳健_常规直投",
    };
    if risk_score >= 60 {
        zone = "RED";
        recommended_track = "风险预警_谨慎核实";
    } else if risk_score >= 30 {
        zone = "YELLOW";
        recommended_track = "建议了解核实";
    }

    if let Some(in_val) = intel {
        let reg_name = in_val.get("registered_name").and_then(|v| v.as_str()).unwrap_or("");
        if !reg_name.is_empty() && reg_name != company {
            evidence.push(format!("🏢 工商全称核验：{reg_name}"));
        }
    }
    if let Some(c) = intel.and_then(|i| i.get("credit")) {
        let est = c.get("established_year").and_then(|v| v.as_str()).unwrap_or("");
        let reg_cap = c.get("registered_capital").and_then(|v| v.as_str()).unwrap_or("");
        let paid_cap = c.get("paid_capital").and_then(|v| v.as_str()).unwrap_or("");
        let mut parts = Vec::new();
        if !est.is_empty() { parts.push(format!("{est}年成立")); }
        if !reg_cap.is_empty() { parts.push(format!("注册{reg_cap}")); }
        if !paid_cap.is_empty() { parts.push(format!("实缴{paid_cap}")); }
        if let Some(cnt) = insured_count { parts.push(format!("参保{cnt}人")); }
        for w in &credit_warnings { parts.push(w.clone()); }
        if !parts.is_empty() {
            evidence.push(format!("🏛️ 企业资质：{}", parts.join(" · ")));
        }
    }
    if let Some(sum) = intel.and_then(|i| i.get("summary")).and_then(|v| v.as_str()) {
        if !sum.is_empty() {
            evidence.push(format!("舆情摘要：{sum}"));
        }
    }

    let health_level = intel
        .and_then(|i| i.get("reputation"))
        .and_then(|r| r.get("health_level"))
        .and_then(|v| v.as_str())
        .unwrap_or("UNKNOWN");

    json!({
        "parsed": parsed,
        "risk_score": risk_score,
        "zone": zone,
        "recommended_track": recommended_track,
        "evidence": evidence,
        "company_health": health_level,
    })
}

pub fn build_search_query(company_name: &str) -> String {
    format!(
        "\"{company_name}\" (主营业务 OR 核心产品 OR 营收 OR 盈利 OR 融资 OR 双休 OR 福利 OR 欠薪 OR 裁员 OR 外包)"
    )
}

fn is_negated_search(text: &str, keyword: &str) -> bool {
    if keyword.is_empty() {
        return false;
    }
    let low = text.to_lowercase();
    let k_low = keyword.to_lowercase();
    if let Some(idx) = low.find(&k_low) {
        let prefix = slice_last_chars(&low, idx, 6);
        return ["不", "无", "没有", "无需", "不用", "免", "绝非"]
            .iter()
            .any(|p| prefix.ends_with(p));
    }
    false
}

fn extract_short_brand(company_name: &str) -> String {
    let re1 = Regex::new(r"^(?:中国|广东|深圳|广州|北京|上海|杭州|成都|河北|香港)").unwrap();
    let re2 = Regex::new(r"(?:科技游戏|信息技术|网络科技|教育科技|电子科技|广告传媒|数字科技|科技有限公司|有限责任公司|股份有限公司|科技|信息|网络|软件|智能|电子|股份|有限|责任|公司|集团|游戏|传媒|贸易|教育|咨询|服饰|服务|（.*?）|\(.*?\))").unwrap();
    let s = re1.replace_all(company_name, "");
    re2.replace_all(&s, "").trim().to_string()
}

fn extract_registered_name(company_name: &str, short_brand: &str, items: &[Value]) -> String {
    let re = Regex::new(r"([\p{Han}]{2,22}(?:股份有限公司|有限责任公司|有限公司))").unwrap();
    let mut candidates: HashMap<String, usize> = HashMap::new();
    let stem: String = short_brand.chars().take(2).collect();
    for item in items {
        let text = format!(
            "{} {}",
            item.get("title").and_then(|v| v.as_str()).unwrap_or(""),
            item.get("snippet").and_then(|v| v.as_str()).unwrap_or("")
        );
        for cap in re.captures_iter(&text) {
            if let Some(m) = cap.get(1) {
                let cand = m.as_str();
                if (short_brand.chars().count() >= 2 && cand.contains(short_brand))
                    || (stem.chars().count() >= 2 && cand.contains(&stem))
                    || (!company_name.is_empty() && cand.contains(company_name))
                {
                    *candidates.entry(cand.to_string()).or_insert(0) += 1;
                }
            }
        }
    }
    candidates
        .into_iter()
        .max_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.len().cmp(&b.0.len())))
        .map(|(k, _)| k)
        .unwrap_or_default()
}

pub fn analyze_credit_details(items: &[Value]) -> Value {
    let joined: String = items
        .iter()
        .map(|i| {
            format!(
                "{} {}",
                i.get("title").and_then(|v| v.as_str()).unwrap_or(""),
                i.get("snippet").and_then(|v| v.as_str()).unwrap_or("")
            )
        })
        .collect::<Vec<_>>()
        .join("\n");

    let est_re = Regex::new(r"成立于\s*(20\d{2}|19\d{2})\s*年").unwrap();
    let reg_re = Regex::new(r"注册资本\s*([0-9.]+\s*[万亿]?(?:人民币|美元|港元)?)").unwrap();
    let paid_re = Regex::new(r"实缴资本\s*([0-9.]+\s*[万亿]?(?:人民币|美元|港元)?)").unwrap();
    let score_re = Regex::new(r"(?:天眼查|企业)?评分\s*[:：]?\s*(\d{1,3})").unwrap();
    let insured_re = Regex::new(r"参保人数\s*[:：]?\s*(\d+)\s*人?").unwrap();

    let est = est_re.captures(&joined).and_then(|c| c.get(1)).map(|m| m.as_str().to_string()).unwrap_or_default();
    let reg_cap = reg_re.captures(&joined).and_then(|c| c.get(1)).map(|m| m.as_str().trim().to_string()).unwrap_or_default();
    let paid_cap = paid_re.captures(&joined).and_then(|c| c.get(1)).map(|m| m.as_str().trim().to_string()).unwrap_or_default();
    let score_val = score_re.captures(&joined).and_then(|c| c.get(1)).and_then(|m| m.as_str().parse::<i64>().ok());
    let insured_val = insured_re.captures(&joined).and_then(|c| c.get(1)).and_then(|m| m.as_str().parse::<i64>().ok());

    let mut warnings = Vec::new();
    let mut shell_risk = false;

    if !paid_cap.is_empty() {
        let num_re = Regex::new(r"[0-9.]+").unwrap();
        if let Some(num) = num_re.find(&paid_cap).and_then(|m| m.as_str().parse::<f64>().ok()) {
            if num == 0.0 || (num < 10.0 && !paid_cap.contains('亿')) {
                shell_risk = true;
                warnings.push(format!("实缴资本偏低({paid_cap})"));
            }
        }
    }
    if let Some(cnt) = insured_val {
        if cnt < 5 {
            shell_risk = true;
            warnings.push(format!("参保人数极少({cnt}人)"));
        }
    }
    if let Ok(ey) = est.parse::<i32>() {
        let cur_year = chrono::Local::now().year();
        if cur_year - ey <= 1 {
            warnings.push(format!("新成立企业({est}年)"));
        }
    }
    if let Some(sc) = score_val {
        if sc < 50 {
            warnings.push(format!("三方评分偏低({sc})"));
        }
    }
    if Regex::new(r"经营异常|失信|被执行人|严重违法").unwrap().is_match(&joined) {
        shell_risk = true;
        warnings.push("工商异常或司法涉诉记录".to_string());
    }

    json!({
        "established_year": est,
        "registered_capital": reg_cap,
        "paid_capital": paid_cap,
        "insured_count": insured_val,
        "third_party_score": score_val,
        "shell_risk": shell_risk,
        "warnings": warnings,
    })
}

pub const COMPANY_REPORT_UNKNOWN: &str = "未知（未查到公开披露）";
pub const COMPANY_REPORT_UNKNOWN_SHORT: &str = "未知";
pub const COMPANY_REPORT_RAW_HINT: &str = "需配置 AI 模型提炼，可查看下方原始摘要或点击外链查询";

pub fn extract_welfare_tags(job: &Value) -> Vec<String> {
    let mut out = Vec::new();
    let arrays = [
        job.get("welfare_tags").and_then(|v| v.as_array()),
        job.pointer("/external_meta/welfare_tags").and_then(|v| v.as_array()),
        job.pointer("/parsed/welfare_tags").and_then(|v| v.as_array()),
    ];
    for arr in arrays.into_iter().flatten() {
        for v in arr {
            if let Some(tag) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                if !out.iter().any(|x: &String| x == tag) {
                    out.push(tag.to_string());
                }
            }
        }
    }
    out
}

pub fn detect_work_time_hint(job: &Value) -> String {
    let explicit = job
        .get("work_time_hint")
        .or_else(|| job.pointer("/external_meta/work_time_hint"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if !explicit.is_empty() {
        return explicit.to_string();
    }
    let hay = format!(
        "{}\n{}\n{}",
        job.get("jd_text").and_then(|v| v.as_str()).unwrap_or(""),
        job.get("company_intro").and_then(|v| v.as_str()).unwrap_or(""),
        extract_welfare_tags(job).join(" ")
    );
    for hint in ["双休", "周末双休", "大小周", "单休", "弹性工作", "弹性上下班", "排班轮休"] {
        if has_unnegated_keyword(&hay, &[hint]).len() > 0 {
            return hint.to_string();
        }
    }
    String::new()
}

pub fn extract_welfare_highlights(job: &Value) -> Vec<String> {
    let mut out = extract_welfare_tags(job);
    let hay = format!(
        "{}\n{}\n{}",
        job.get("jd_text").and_then(|v| v.as_str()).unwrap_or(""),
        job.get("company_intro").and_then(|v| v.as_str()).unwrap_or(""),
        out.join(" ")
    );
    let rules: &[(&str, &str)] = &[
        ("双休", r"双休|周末双休|五天工作制"),
        ("全额五险一金", r"全额五险一金|六险一金|公积金全额"),
        ("弹性工作", r"弹性工作|弹性上下班|不打卡"),
        ("餐补", r"餐补|餐饮补贴|免费三餐"),
        ("年终奖", r"年终奖|13薪|14薪|15薪|16薪"),
    ];
    for (label, pat) in rules {
        if Regex::new(pat).unwrap().is_match(&hay) && !out.iter().any(|x| x == label) {
            out.push((*label).to_string());
        }
    }
    out
}

fn extract_job_red_flags(job: &Value) -> Vec<String> {
    let hay = format!(
        "{}\n{}\n{}",
        job.get("jd_text").and_then(|v| v.as_str()).unwrap_or(""),
        job.get("company_intro").and_then(|v| v.as_str()).unwrap_or(""),
        extract_welfare_tags(job).join(" ")
    );
    has_unnegated_keyword(
        &hay,
        &["欠薪", "拖欠工资", "劳动仲裁", "单休", "强制加班", "裁员", "驻场外包", "外包"],
    )
}

fn safe_source_url(raw: &str) -> Option<String> {
    let parsed = url::Url::parse(raw.trim()).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().unwrap_or("").is_empty() {
        return None;
    }
    Some(parsed.to_string())
}

fn report_sources(intel: Option<&Value>) -> Vec<Value> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    if let Some(items) = intel.and_then(|i| i.get("snippets")).and_then(|v| v.as_array()) {
        for item in items {
            let Some(url) = item
                .get("url")
                .and_then(|v| v.as_str())
                .and_then(safe_source_url)
            else {
                continue;
            };
            if !seen.insert(url.clone()) {
                continue;
            }
            let kind = match item.get("kind").and_then(|v| v.as_str()).unwrap_or("") {
                "business" | "welfare" | "credit" | "reputation" => {
                    item.get("kind").and_then(|v| v.as_str()).unwrap_or("reputation")
                }
                _ => "reputation",
            };
            out.push(json!({
                "title": item.get("title").and_then(|v| v.as_str()).unwrap_or("公开检索结果"),
                "url": url,
                "kind": kind,
            }));
            if out.len() >= 8 {
                break;
            }
        }
    }
    out
}

pub fn build_raw_company_report(job: &Value, intel: Option<&Value>) -> Value {
    let company_intro = job
        .get("company_intro")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let business = if company_intro.is_empty() {
        COMPANY_REPORT_RAW_HINT.to_string()
    } else {
        company_intro.chars().take(180).collect::<String>()
    };
    let financing = job.get("financing").and_then(|v| v.as_str()).unwrap_or("").trim();
    let profitability = if financing.is_empty() {
        COMPANY_REPORT_RAW_HINT.to_string()
    } else {
        format!("公开融资阶段：{financing}（盈利与营收数据需 AI 提炼或查看原始外链）")
    };
    let scale = job.get("scale").and_then(|v| v.as_str()).unwrap_or("").trim();
    let insured = intel
        .and_then(|i| i.pointer("/credit/insured_count"))
        .and_then(|v| v.as_i64());
    let team_size = match (scale.is_empty(), insured) {
        (false, Some(n)) => format!("{scale}；工商参保 {n} 人"),
        (false, None) => scale.to_string(),
        (true, Some(n)) => format!("工商参保 {n} 人"),
        (true, None) => COMPANY_REPORT_RAW_HINT.to_string(),
    };
    let work_time = detect_work_time_hint(job);
    let work_schedule = if work_time.is_empty() {
        COMPANY_REPORT_RAW_HINT.to_string()
    } else {
        work_time
    };
    let welfare_tags = extract_welfare_tags(job);
    let welfare = if welfare_tags.is_empty() {
        COMPANY_REPORT_RAW_HINT.to_string()
    } else {
        welfare_tags.join("、")
    };
    let mut highlights = extract_welfare_highlights(job);
    if !financing.is_empty() {
        highlights.push(format!("融资阶段：{financing}"));
    }
    if !scale.is_empty() {
        highlights.push(format!("团队规模：{scale}"));
    }
    highlights.truncate(8);
    let mut red_flags: Vec<String> = intel
        .and_then(|i| i.pointer("/reputation/negative_tags"))
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
        .unwrap_or_default();
    if let Some(warns) = intel.and_then(|i| i.pointer("/credit/warnings")).and_then(|v| v.as_array()) {
        for w in warns {
            if let Some(s) = w.as_str() {
                if !red_flags.iter().any(|x| x == s) {
                    red_flags.push(s.to_string());
                }
            }
        }
    }
    for flag in extract_job_red_flags(job) {
        if !red_flags.iter().any(|x| x == &flag) {
            red_flags.push(flag);
        }
    }
    red_flags.truncate(8);

    json!({
        "generated_by": "raw",
        "business": business,
        "profitability": profitability,
        "team_size": team_size,
        "work_schedule": work_schedule,
        "welfare": welfare,
        "highlights": highlights,
        "red_flags": red_flags,
        "sources": report_sources(intel),
        "updated_at": crate::db::now_iso(),
    })
}

pub fn normalize_company_report(report: Option<&Value>, generated_by: &str) -> Value {
    let is_llm = generated_by == "llm";
    let text_field = |key: &str, fallback: &str| -> String {
        report
            .and_then(|r| r.get(key))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(fallback)
            .to_string()
    };
    let string_array = |key: &str| -> Vec<String> {
        report
            .and_then(|r| r.get(key))
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(str::trim))
                    .filter(|s| !s.is_empty())
                    .take(8)
                    .map(String::from)
                    .collect()
            })
            .unwrap_or_default()
    };
    let sources: Vec<Value> = report
        .and_then(|r| r.get("sources"))
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    let url = item.get("url").and_then(|v| v.as_str()).and_then(safe_source_url)?;
                    let kind = match item.get("kind").and_then(|v| v.as_str()).unwrap_or("") {
                        "business" | "welfare" | "credit" | "reputation" => {
                            item.get("kind").and_then(|v| v.as_str()).unwrap_or("reputation")
                        }
                        _ => "reputation",
                    };
                    Some(json!({
                        "title": item.get("title").and_then(|v| v.as_str()).unwrap_or("公开检索结果"),
                        "url": url,
                        "kind": kind,
                    }))
                })
                .take(10)
                .collect()
        })
        .unwrap_or_default();
    let updated_at = report
        .and_then(|r| r.get("updated_at"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(String::from)
        .unwrap_or_else(crate::db::now_iso);
    json!({
        "generated_by": if is_llm { "llm" } else { "raw" },
        "business": text_field("business", COMPANY_REPORT_UNKNOWN),
        "profitability": text_field("profitability", COMPANY_REPORT_UNKNOWN),
        "team_size": text_field("team_size", COMPANY_REPORT_UNKNOWN),
        "work_schedule": text_field(
            "work_schedule",
            if is_llm { COMPANY_REPORT_UNKNOWN_SHORT } else { COMPANY_REPORT_RAW_HINT },
        ),
        "welfare": text_field(
            "welfare",
            if is_llm { COMPANY_REPORT_UNKNOWN_SHORT } else { COMPANY_REPORT_RAW_HINT },
        ),
        "highlights": string_array("highlights"),
        "red_flags": string_array("red_flags"),
        "sources": sources,
        "updated_at": updated_at,
    })
}

pub fn analyze_search_snippets(company_name: &str, input: &Value) -> Value {
    let (credit_items, biz_items, bg_items, rep_items, explicit_reg) = if let Some(arr) = input.as_array() {
        (arr.clone(), arr.clone(), arr.clone(), arr.clone(), String::new())
    } else {
        (
            input.get("creditItems").and_then(|v| v.as_array()).cloned().unwrap_or_default(),
            input.get("bizItems").and_then(|v| v.as_array()).cloned().unwrap_or_default(),
            input.get("bgItems").or_else(|| input.get("items")).and_then(|v| v.as_array()).cloned().unwrap_or_default(),
            input.get("repItems").and_then(|v| v.as_array()).cloned().unwrap_or_default(),
            input.get("registeredName").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        )
    };

    let mut all_items = Vec::new();
    all_items.extend(bg_items.iter().take(2).cloned());
    all_items.extend(credit_items.iter().cloned());
    all_items.extend(biz_items.iter().cloned());
    all_items.extend(rep_items.iter().cloned());
    all_items.extend(bg_items.iter().skip(2).cloned());

    let short_name = extract_short_brand(company_name);
    let detected_full = if !explicit_reg.is_empty() {
        explicit_reg
    } else {
        extract_registered_name(company_name, &short_name, &credit_items)
    };

    let company_tokens: Vec<String> = [company_name.to_string(), detected_full.clone(), short_name]
        .into_iter()
        .filter(|t| t.chars().count() >= 2)
        .collect();

    let matched_vendors: Vec<String> = Vec::new();
    let matched_signals: Vec<String> = Vec::new();
    let mut rep_tags: Vec<String> = Vec::new();
    let mut positive_tags: Vec<String> = Vec::new();
    let mut has_danger_rep = false;
    let mut relevant_snippets: Vec<Value> = Vec::new();
    let mut seen_urls = HashSet::new();

    let rep_rules: &[(&str, bool, &str)] = &[
        ("欠薪/拖欠工资", true, r"欠薪|拖欠工资|没发工资|发不出工资|克扣工资"),
        ("劳动仲裁/纠纷", true, r"劳动仲裁|劳动纠纷|违法解除|失信被执行|经营异常|限高"),
        ("PUA/强制加班", false, r"(?i)pua|单休|强制加班|血汗|末位淘汰|不推荐人来|劝退"),
        ("裁员/缩编预警", false, r"大裁员|暴力裁员|变相裁员|裁员"),
        ("外包/驻场依赖", false, r"外包|驻场|依赖华为|产教融合|劳务派遣"),
    ];
    let positive_rules: &[(&str, &str)] = &[
        ("双休", r"双休|周末双休|五天工作制"),
        ("全额五险一金", r"全额五险一金|六险一金|五险一金全额|公积金全额"),
        ("弹性工作", r"弹性工作|弹性上下班|不打卡"),
        ("餐补", r"餐补|餐饮补贴|免费三餐|包吃"),
        ("年终奖", r"年终奖|13薪|14薪|15薪|16薪"),
    ];
    let mut kind_by_url: HashMap<String, &'static str> = HashMap::new();
    for it in &credit_items {
        if let Some(u) = it.get("url").and_then(|v| v.as_str()).filter(|u| !u.is_empty()) {
            kind_by_url.entry(u.to_string()).or_insert("credit");
        }
    }
    for it in biz_items.iter().chain(&bg_items) {
        if let Some(u) = it.get("url").and_then(|v| v.as_str()).filter(|u| !u.is_empty()) {
            kind_by_url.entry(u.to_string()).or_insert("business");
        }
    }

    for item in &all_items {
        let title = item.get("title").and_then(|v| v.as_str()).unwrap_or("");
        let snippet = item.get("snippet").and_then(|v| v.as_str()).unwrap_or("");
        let url_str = item.get("url").and_then(|v| v.as_str()).unwrap_or("");
        let text = format!("{title} {snippet}").trim().to_string();
        if text.is_empty() { continue; }
        let t_low = text.to_lowercase();
        let mentions = company_tokens.iter().any(|tok| t_low.contains(&tok.to_lowercase()));
        if !mentions { continue; }

        let mut item_hit = false;
        let mut item_positive = false;
        for &(tag, is_danger, pat) in rep_rules {
            let re = Regex::new(pat).unwrap();
            if let Some(m) = re.find(&text) {
                if !is_negated_search(&text, m.as_str()) {
                    if !rep_tags.iter().any(|x| x == tag) { rep_tags.push(tag.to_string()); }
                    if is_danger { has_danger_rep = true; }
                    item_hit = true;
                }
            }
        }
        for &(tag, pat) in positive_rules {
            let re = Regex::new(pat).unwrap();
            if let Some(m) = re.find(&text) {
                if !is_negated_search(&text, m.as_str()) {
                    if !positive_tags.iter().any(|x| x == tag) { positive_tags.push(tag.to_string()); }
                    item_hit = true;
                    item_positive = true;
                }
            }
        }

        let dedup_key = if !url_str.is_empty() { url_str.to_string() } else { title.to_string() };
        if !seen_urls.contains(&dedup_key) && (item_hit || relevant_snippets.len() < 6) {
            seen_urls.insert(dedup_key);
            let guessed_kind = if item_positive {
                "welfare"
            } else if let Some(k) = kind_by_url.get(url_str) {
                *k
            } else {
                "reputation"
            };
            relevant_snippets.push(json!({
                "title": title,
                "snippet": snippet,
                "url": url_str,
                "matched": item_hit,
                "kind": guessed_kind,
            }));
        }
    }

    let relevant_credit: Vec<Value> = credit_items
        .into_iter()
        .filter(|item| {
            let t = format!(
                "{} {}",
                item.get("title").and_then(|v| v.as_str()).unwrap_or(""),
                item.get("snippet").and_then(|v| v.as_str()).unwrap_or("")
            )
            .to_lowercase();
            company_tokens.iter().any(|tok| t.contains(&tok.to_lowercase()))
        })
        .collect();

    let credit = analyze_credit_details(if relevant_credit.is_empty() { &relevant_snippets } else { &relevant_credit });
    let shell_risk = credit.get("shell_risk").and_then(|v| v.as_bool()).unwrap_or(false);
    let credit_warns = credit.get("warnings").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0);
    let health_level = if has_danger_rep || shell_risk {
        "DANGER"
    } else if !rep_tags.is_empty() || credit_warns > 0 {
        "CAUTION"
    } else {
        "HEALTHY"
    };

    let mut summary_parts = Vec::new();
    if !detected_full.is_empty() && detected_full != company_name {
        summary_parts.push(format!("核验全称：{detected_full}"));
    }
    let est = credit.get("established_year").and_then(|v| v.as_str()).unwrap_or("");
    let paid = credit.get("paid_capital").and_then(|v| v.as_str()).unwrap_or("");
    let ins = credit.get("insured_count").and_then(|v| v.as_i64());
    if !est.is_empty() || !paid.is_empty() || ins.is_some() {
        let mut p = Vec::new();
        if !est.is_empty() { p.push(format!("{est}年成立")); }
        if !paid.is_empty() { p.push(format!("实缴{paid}")); }
        if let Some(c) = ins { p.push(format!("参保{c}人")); }
        summary_parts.push(p.join("·"));
    }
    if !positive_tags.is_empty() { summary_parts.push(format!("福利线索：{}", positive_tags.join("、"))); }
    if !rep_tags.is_empty() { summary_parts.push(format!("职场风评预警：{}", rep_tags.join("、"))); }
    if credit_warns > 0 {
        let w_strs: Vec<String> = credit.get("warnings").and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
            .unwrap_or_default();
        if !w_strs.is_empty() { summary_parts.push(format!("工商提示：{}", w_strs.join("、"))); }
    }
    if summary_parts.is_empty() {
        summary_parts.push(if !relevant_snippets.is_empty() {
            "已查工商、主营业务与职场讨论，暂未见欠薪或重大异常".to_string()
        } else {
            "公开搜索未见主营业务、融资或福利口碑的明确披露".to_string()
        });
    }

    relevant_snippets.truncate(8);
    json!({
        "registered_name": detected_full,
        "hit_background_check": false,
        "matched_vendors": matched_vendors,
        "matched_signals": matched_signals,
        "credit": credit,
        "reputation": {
            "health_level": health_level,
            "negative_tags": rep_tags,
            "positive_tags": positive_tags,
        },
        "snippets": relevant_snippets,
        "summary": summary_parts.join("；"),
    })
}
