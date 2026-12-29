//! Unified chat message time parsing and normalization.
//!
//! All chat timestamps are classified into one of three precisions:
//! - `exact`: a real point in time (epoch ms derived locally)
//! - `date_only`: a known local calendar day with NO clock time
//! - `unknown`: no usable time (never fabricate a timestamp or use fetch time)
//!
//! The original `time` field is kept backward compatible while structured
//! metadata (`time_raw`, `msg_ts_ms`, `msg_date`, `time_precision`, `fetched_at`)
//! is written alongside it.

use chrono::{
    DateTime, Datelike, Duration, Local, LocalResult, NaiveDate, NaiveDateTime, NaiveTime,
    TimeZone, Timelike, Utc,
};
use regex::Regex;
use serde_json::{json, Value};
use std::sync::OnceLock;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TimePrecision {
    Exact,
    DateOnly,
    Unknown,
}

impl TimePrecision {
    pub fn as_str(self) -> &'static str {
        match self {
            TimePrecision::Exact => "exact",
            TimePrecision::DateOnly => "date_only",
            TimePrecision::Unknown => "unknown",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "exact" => Some(TimePrecision::Exact),
            "date_only" => Some(TimePrecision::DateOnly),
            "unknown" => Some(TimePrecision::Unknown),
            _ => None,
        }
    }

    pub fn rank(self) -> u8 {
        match self {
            TimePrecision::Unknown => 0,
            TimePrecision::DateOnly => 1,
            TimePrecision::Exact => 2,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedChatTime {
    pub precision: TimePrecision,
    pub msg_ts_ms: Option<i64>,
    pub msg_date: Option<String>,
    pub raw: String,
}

impl ParsedChatTime {
    fn unknown(raw: &str) -> Self {
        Self {
            precision: TimePrecision::Unknown,
            msg_ts_ms: None,
            msg_date: None,
            raw: raw.trim().to_string(),
        }
    }

    fn exact(dt: DateTime<Local>, raw: &str) -> Self {
        let ms = dt.timestamp_millis();
        let date = dt.format("%Y-%m-%d").to_string();
        Self {
            precision: TimePrecision::Exact,
            msg_ts_ms: Some(ms),
            msg_date: Some(date),
            raw: raw.trim().to_string(),
        }
    }

    fn exact_ms(ms: i64, raw: &str) -> Option<Self> {
        let dt_utc = Utc.timestamp_millis_opt(ms).single()?;
        let dt_local = dt_utc.with_timezone(&Local);
        Some(Self {
            precision: TimePrecision::Exact,
            msg_ts_ms: Some(ms),
            msg_date: Some(dt_local.format("%Y-%m-%d").to_string()),
            raw: raw.trim().to_string(),
        })
    }

    fn date_only(date: NaiveDate, raw: &str) -> Self {
        Self {
            precision: TimePrecision::DateOnly,
            msg_ts_ms: None,
            msg_date: Some(date.format("%Y-%m-%d").to_string()),
            raw: raw.trim().to_string(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct MessageTimeSummary {
    pub msg_ts_ms: Option<i64>,
    pub msg_date: Option<String>,
    pub precision: TimePrecision,
    pub raw: String,
}

fn re(pattern: &str) -> &'static Regex {
    // Small fixed set of static patterns; using a leaked OnceLock per call site
    // would be noisy, so callers use the helpers below instead.
    static CACHE: OnceLock<std::sync::Mutex<std::collections::HashMap<String, &'static Regex>>> =
        OnceLock::new();
    let cache = CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()));
    let mut guard = cache.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(r) = guard.get(pattern) {
        return r;
    }
    let compiled: &'static Regex = Box::leak(Box::new(Regex::new(pattern).expect("valid regex")));
    guard.insert(pattern.to_string(), compiled);
    compiled
}

fn parse_time_parts(token: &str, period: Option<&str>) -> Option<(u32, u32, u32)> {
    let normalized = token.trim().replace('：', ":");
    let parts: Vec<&str> = normalized.split(':').collect();
    if parts.len() < 2 || parts.len() > 3 {
        return None;
    }
    let hour_raw = parts[0].trim();
    let min_raw = parts[1].trim();
    if hour_raw.is_empty() || hour_raw.len() > 2 || min_raw.is_empty() || min_raw.len() > 2 {
        return None;
    }
    if !hour_raw.chars().all(|c| c.is_ascii_digit()) || !min_raw.chars().all(|c| c.is_ascii_digit())
    {
        return None;
    }
    let mut hour: u32 = hour_raw.parse().ok()?;
    let min: u32 = min_raw.parse().ok()?;
    let sec: u32 = if parts.len() == 3 {
        let s = parts[2].trim();
        if s.len() != 2 || !s.chars().all(|c| c.is_ascii_digit()) {
            return None;
        }
        s.parse().ok()?
    } else {
        0
    };
    if hour > 23 || min > 59 || sec > 59 {
        return None;
    }
    if let Some(p) = period {
        match p.trim() {
            "上午" | "早上" | "凌晨" => {
                if hour == 12 {
                    hour = 0;
                }
            }
            "中午" => {
                if hour >= 1 && hour <= 6 {
                    hour += 12;
                }
            }
            "下午" | "傍晚" | "晚上" => {
                if hour < 12 {
                    hour += 12;
                }
            }
            "" => {}
            _ => return None,
        }
    }
    if hour > 23 {
        return None;
    }
    Some((hour, min, sec))
}

fn local_from_naive(naive: NaiveDateTime) -> Option<DateTime<Local>> {
    match Local.from_local_datetime(&naive) {
        LocalResult::Single(dt) => Some(dt),
        LocalResult::Ambiguous(a, _) => Some(a),
        LocalResult::None => None,
    }
}

fn combine_local(date: NaiveDate, (h, m, s): (u32, u32, u32)) -> Option<DateTime<Local>> {
    let time = NaiveTime::from_hms_opt(h, m, s)?;
    local_from_naive(NaiveDateTime::new(date, time))
}

fn weekday_index_from_cn(ch: &str) -> Option<u32> {
    match ch {
        "一" => Some(0),
        "二" => Some(1),
        "三" => Some(2),
        "四" => Some(3),
        "五" => Some(4),
        "六" => Some(5),
        "日" | "天" => Some(6),
        _ => None,
    }
}

fn relative_day_offset(word: &str) -> Option<i64> {
    match word {
        "今天" => Some(0),
        "昨天" => Some(-1),
        "前天" => Some(-2),
        _ => None,
    }
}

pub fn is_bare_hhmm_raw(raw: &str) -> bool {
    let t = raw.trim().replace('：', ":");
    let trimmed = t
        .trim_start_matches("上午")
        .trim_start_matches("下午")
        .trim_start_matches("晚上")
        .trim_start_matches("早上")
        .trim_start_matches("凌晨")
        .trim();
    if trimmed.is_empty() {
        return false;
    }
    let parts: Vec<&str> = trimmed.split(':').collect();
    if parts.len() < 2 || parts.len() > 3 {
        return false;
    }
    parts.iter().all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()))
        && parts[0].len() <= 2
        && parts[1].len() == 2
        && (parts.len() == 2 || parts[2].len() == 2)
}

/// Parse a raw chat time string against a local reference time.
pub fn parse_chat_time(raw: &str, ref_local: DateTime<Local>) -> ParsedChatTime {
    let text = raw.trim();
    if text.is_empty() || text == "最新" || text == "未知" {
        return ParsedChatTime::unknown(text);
    }

    // 10/13 digit epoch seconds/milliseconds.
    if text.chars().all(|c| c.is_ascii_digit()) {
        if text.len() == 13 {
            if let Ok(ms) = text.parse::<i64>() {
                if let Some(p) = ParsedChatTime::exact_ms(ms, text) {
                    return p;
                }
            }
        } else if text.len() == 10 {
            if let Ok(secs) = text.parse::<i64>() {
                if let Some(p) = ParsedChatTime::exact_ms(secs * 1000, text) {
                    return p;
                }
            }
        }
        return ParsedChatTime::unknown(text);
    }

    // RFC3339.
    if let Ok(dt) = DateTime::parse_from_rfc3339(text) {
        return ParsedChatTime::exact(dt.with_timezone(&Local), text);
    }

    let ref_date = ref_local.date_naive();
    let period = r"(上午|中午|下午|晚上|早上|凌晨|傍晚)";
    let time_pat = r"(\d{1,2}[:：]\d{2}(?:[:：]\d{2})?)";

    // YYYY-MM-DD HH:mm[:ss] / YYYY/MM/DD HH:mm[:ss]
    if let Some(caps) = re(&format!(
        r"^(\d{{4}})[-/](\d{{1,2}})[-/](\d{{1,2}})[\sT]+{period}?\s*{time_pat}$"
    ))
    .captures(text)
    {
        let y: i32 = caps[1].parse().ok().unwrap_or(0);
        let m: u32 = caps[2].parse().ok().unwrap_or(0);
        let d: u32 = caps[3].parse().ok().unwrap_or(0);
        if let (Some(date), Some((h, mi, s))) = (
            NaiveDate::from_ymd_opt(y, m, d),
            parse_time_parts(&caps[5], caps.get(4).map(|m| m.as_str())),
        ) {
            if let Some(dt) = combine_local(date, (h, mi, s)) {
                return ParsedChatTime::exact(dt, text);
            }
        }
    }

    // YYYY年M月D日 HH:mm[:ss]
    if let Some(caps) = re(&format!(
        r"^(\d{{4}})年(\d{{1,2}})月(\d{{1,2}})日\s*{period}?\s*{time_pat}$"
    ))
    .captures(text)
    {
        let y: i32 = caps[1].parse().ok().unwrap_or(0);
        let m: u32 = caps[2].parse().ok().unwrap_or(0);
        let d: u32 = caps[3].parse().ok().unwrap_or(0);
        if let (Some(date), Some((h, mi, s))) = (
            NaiveDate::from_ymd_opt(y, m, d),
            parse_time_parts(&caps[5], caps.get(4).map(|m| m.as_str())),
        ) {
            if let Some(dt) = combine_local(date, (h, mi, s)) {
                return ParsedChatTime::exact(dt, text);
            }
        }
    }

    // 今天|昨天|前天 + optional period + HH:mm[:ss]
    if let Some(caps) = re(&format!(
        r"^(今天|昨天|前天)\s*{period}?\s*{time_pat}$"
    ))
    .captures(text)
    {
        if let (Some(offset), Some((h, mi, s))) = (
            relative_day_offset(&caps[1]),
            parse_time_parts(&caps[3], caps.get(2).map(|m| m.as_str())),
        ) {
            let date = ref_date + Duration::days(offset);
            if let Some(dt) = combine_local(date, (h, mi, s)) {
                return ParsedChatTime::exact(dt, text);
            }
        }
    }

    // 星期X|周X|礼拜X + optional period + HH:mm[:ss]
    if let Some(caps) = re(&format!(
        r"^(?:星期|周|礼拜)([一二三四五六日天])\s*{period}?\s*{time_pat}$"
    ))
    .captures(text)
    {
        if let (Some(target), Some((h, mi, s))) = (
            weekday_index_from_cn(&caps[1]),
            parse_time_parts(&caps[3], caps.get(2).map(|m| m.as_str())),
        ) {
            let ref_idx = ref_date.weekday().num_days_from_monday();
            let diff = (ref_idx + 7 - target) % 7;
            let date = ref_date - Duration::days(diff as i64);
            if let Some(mut dt) = combine_local(date, (h, mi, s)) {
                if dt > ref_local {
                    if let Some(prev) = combine_local(date - Duration::days(7), (h, mi, s)) {
                        dt = prev;
                    }
                }
                return ParsedChatTime::exact(dt, text);
            }
        }
    }

    // M月D日 + optional period + HH:mm[:ss]
    if let Some(caps) = re(&format!(
        r"^(\d{{1,2}})月(\d{{1,2}})日\s*{period}?\s*{time_pat}$"
    ))
    .captures(text)
    {
        let m: u32 = caps[1].parse().ok().unwrap_or(0);
        let d: u32 = caps[2].parse().ok().unwrap_or(0);
        if let Some((h, mi, s)) = parse_time_parts(&caps[4], caps.get(3).map(|m| m.as_str())) {
            let year = ref_local.year();
            if let Some(date) = NaiveDate::from_ymd_opt(year, m, d) {
                if let Some(mut dt) = combine_local(date, (h, mi, s)) {
                    if dt > ref_local + Duration::hours(24) {
                        if let Some(prev_date) = NaiveDate::from_ymd_opt(year - 1, m, d) {
                            if let Some(prev) = combine_local(prev_date, (h, mi, s)) {
                                dt = prev;
                            }
                        }
                    }
                    return ParsedChatTime::exact(dt, text);
                }
            }
        }
    }

    // MM-DD / MM/DD + optional period + HH:mm[:ss]
    if let Some(caps) = re(&format!(
        r"^(\d{{1,2}})[-/](\d{{1,2}})\s+{period}?\s*{time_pat}$"
    ))
    .captures(text)
    {
        let m: u32 = caps[1].parse().ok().unwrap_or(0);
        let d: u32 = caps[2].parse().ok().unwrap_or(0);
        if let Some((h, mi, s)) = parse_time_parts(&caps[4], caps.get(3).map(|m| m.as_str())) {
            let year = ref_local.year();
            if let Some(date) = NaiveDate::from_ymd_opt(year, m, d) {
                if let Some(mut dt) = combine_local(date, (h, mi, s)) {
                    if dt > ref_local + Duration::hours(24) {
                        if let Some(prev_date) = NaiveDate::from_ymd_opt(year - 1, m, d) {
                            if let Some(prev) = combine_local(prev_date, (h, mi, s)) {
                                dt = prev;
                            }
                        }
                    }
                    return ParsedChatTime::exact(dt, text);
                }
            }
        }
    }

    // 刚刚 / N分钟前 / N小时前 / N秒前
    if text == "刚刚" {
        return ParsedChatTime::exact(ref_local, text);
    }
    if let Some(caps) = re(r"^(\d+)\s*分钟前$").captures(text) {
        if let Ok(n) = caps[1].parse::<i64>() {
            return ParsedChatTime::exact(ref_local - Duration::minutes(n), text);
        }
    }
    if let Some(caps) = re(r"^(\d+)\s*小时前$").captures(text) {
        if let Ok(n) = caps[1].parse::<i64>() {
            return ParsedChatTime::exact(ref_local - Duration::hours(n), text);
        }
    }
    if let Some(caps) = re(r"^(\d+)\s*秒前$").captures(text) {
        if let Ok(n) = caps[1].parse::<i64>() {
            return ParsedChatTime::exact(ref_local - Duration::seconds(n), text);
        }
    }

    // Bare HH:mm[:ss] (optional period): resolve against ref_local date, roll
    // back one day if it would be later than ref_local + 2 minutes.
    if let Some(caps) = re(&format!(r"^{period}?\s*{time_pat}$")).captures(text) {
        if let Some((h, mi, s)) =
            parse_time_parts(&caps[2], caps.get(1).map(|m| m.as_str()))
        {
            if let Some(mut dt) = combine_local(ref_date, (h, mi, s)) {
                if dt > ref_local + Duration::minutes(2) {
                    if let Some(prev) = combine_local(ref_date - Duration::days(1), (h, mi, s)) {
                        dt = prev;
                    }
                }
                return ParsedChatTime::exact(dt, text);
            }
        }
    }

    // Date-only: YYYY-MM-DD / YYYY/MM/DD
    if let Some(caps) = re(r"^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$").captures(text) {
        let y: i32 = caps[1].parse().ok().unwrap_or(0);
        let m: u32 = caps[2].parse().ok().unwrap_or(0);
        let d: u32 = caps[3].parse().ok().unwrap_or(0);
        if let Some(date) = NaiveDate::from_ymd_opt(y, m, d) {
            return ParsedChatTime::date_only(date, text);
        }
    }
    // YYYY年M月D日
    if let Some(caps) = re(r"^(\d{4})年(\d{1,2})月(\d{1,2})日$").captures(text) {
        let y: i32 = caps[1].parse().ok().unwrap_or(0);
        let m: u32 = caps[2].parse().ok().unwrap_or(0);
        let d: u32 = caps[3].parse().ok().unwrap_or(0);
        if let Some(date) = NaiveDate::from_ymd_opt(y, m, d) {
            return ParsedChatTime::date_only(date, text);
        }
    }
    // Bare 今天/昨天/前天
    if let Some(offset) = relative_day_offset(text) {
        return ParsedChatTime::date_only(ref_date + Duration::days(offset), text);
    }
    // Bare 星期X/周X/礼拜X
    if let Some(caps) = re(r"^(?:星期|周|礼拜)([一二三四五六日天])$").captures(text) {
        if let Some(target) = weekday_index_from_cn(&caps[1]) {
            let ref_idx = ref_date.weekday().num_days_from_monday();
            let diff = (ref_idx + 7 - target) % 7;
            return ParsedChatTime::date_only(ref_date - Duration::days(diff as i64), text);
        }
    }
    // Bare M月D日
    if let Some(caps) = re(r"^(\d{1,2})月(\d{1,2})日$").captures(text) {
        let m: u32 = caps[1].parse().ok().unwrap_or(0);
        let d: u32 = caps[2].parse().ok().unwrap_or(0);
        let year = ref_local.year();
        if let Some(mut date) = NaiveDate::from_ymd_opt(year, m, d) {
            let midnight = combine_local(date, (0, 0, 0));
            if midnight.is_some_and(|dt| dt > ref_local + Duration::hours(24)) {
                if let Some(prev) = NaiveDate::from_ymd_opt(year - 1, m, d) {
                    date = prev;
                }
            }
            return ParsedChatTime::date_only(date, text);
        }
    }
    // Bare MM-DD / MM/DD
    if let Some(caps) = re(r"^(\d{1,2})[-/](\d{1,2})$").captures(text) {
        let m: u32 = caps[1].parse().ok().unwrap_or(0);
        let d: u32 = caps[2].parse().ok().unwrap_or(0);
        let year = ref_local.year();
        if let Some(mut date) = NaiveDate::from_ymd_opt(year, m, d) {
            let midnight = combine_local(date, (0, 0, 0));
            if midnight.is_some_and(|dt| dt > ref_local + Duration::hours(24)) {
                if let Some(prev) = NaiveDate::from_ymd_opt(year - 1, m, d) {
                    date = prev;
                }
            }
            return ParsedChatTime::date_only(date, text);
        }
    }
    // N天前
    if let Some(caps) = re(r"^(\d+)\s*天前$").captures(text) {
        if let Ok(n) = caps[1].parse::<i64>() {
            return ParsedChatTime::date_only(ref_date - Duration::days(n), text);
        }
    }

    ParsedChatTime::unknown(text)
}

/// Convert an epoch-ms timestamp into the local calendar date `YYYY-MM-DD`.
pub fn epoch_ms_to_local_date(ms: i64) -> Option<String> {
    let utc = Utc.timestamp_millis_opt(ms).single()?;
    Some(utc.with_timezone(&Local).format("%Y-%m-%d").to_string())
}

/// Combine a local calendar date (`YYYY-MM-DD`) and `HH:mm[:ss]` into epoch ms.
pub fn combine_date_hhmm_ms(date: &str, hhmm: &str) -> Option<i64> {
    let date = NaiveDate::parse_from_str(date.trim(), "%Y-%m-%d").ok()?;
    let (h, m, s) = parse_time_parts(hhmm, None)?;
    combine_local(date, (h, m, s)).map(|dt| dt.timestamp_millis())
}

/// Read the original raw time string from a message (preferring `time_raw`).
pub fn message_time_raw(msg: &Value) -> String {
    if let Some(s) = msg.get("time_raw").and_then(Value::as_str) {
        return s.trim().to_string();
    }
    match msg.get("time") {
        Some(Value::String(s)) => s.trim().to_string(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

/// Derive structured time info from a message (metadata first, then legacy parse).
pub fn message_time_info(msg: &Value, ref_local: DateTime<Local>) -> ParsedChatTime {
    let raw = message_time_raw(msg);
    if let Some(ms) = msg.get("msg_ts_ms").and_then(Value::as_i64) {
        let date = msg
            .get("msg_date")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| epoch_ms_to_local_date(ms));
        return ParsedChatTime {
            precision: TimePrecision::Exact,
            msg_ts_ms: Some(ms),
            msg_date: date,
            raw,
        };
    }
    if let Some(prec) = msg
        .get("time_precision")
        .and_then(Value::as_str)
        .and_then(TimePrecision::parse)
    {
        match prec {
            TimePrecision::Exact => {
                let parsed = parse_chat_time(&raw, ref_local);
                if parsed.precision == TimePrecision::Exact {
                    return parsed;
                }
                let time_field = match msg.get("time") {
                    Some(Value::String(s)) => s.trim().to_string(),
                    Some(Value::Number(n)) => n.to_string(),
                    _ => String::new(),
                };
                let parsed2 = parse_chat_time(&time_field, ref_local);
                if parsed2.precision == TimePrecision::Exact {
                    return parsed2;
                }
                let date = msg
                    .get("msg_date")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from);
                if date.is_some() {
                    return ParsedChatTime {
                        precision: TimePrecision::DateOnly,
                        msg_ts_ms: None,
                        msg_date: date,
                        raw,
                    };
                }
                return ParsedChatTime::unknown(&raw);
            }
            TimePrecision::DateOnly => {
                let date = msg
                    .get("msg_date")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                    .or_else(|| parse_chat_time(&raw, ref_local).msg_date);
                return ParsedChatTime {
                    precision: TimePrecision::DateOnly,
                    msg_ts_ms: None,
                    msg_date: date,
                    raw,
                };
            }
            TimePrecision::Unknown => {
                return ParsedChatTime {
                    precision: TimePrecision::Unknown,
                    msg_ts_ms: None,
                    msg_date: None,
                    raw,
                };
            }
        }
    }
    for k in ["ts", "timestamp"] {
        if let Some(n) = msg
            .get(k)
            .and_then(Value::as_i64)
            .filter(|n| *n > 1_000_000_000)
        {
            let ms = if n < 10_000_000_000 { n * 1000 } else { n };
            if let Some(p) = ParsedChatTime::exact_ms(ms, &raw) {
                return p;
            }
        }
    }
    parse_chat_time(&raw, ref_local)
}

/// Write structured time fields from a parsed result (preserving `fetched_at`).
pub fn apply_parsed_time_fields(msg: &mut Value, parsed: &ParsedChatTime, raw: &str) {
    let Some(obj) = msg.as_object_mut() else {
        return;
    };
    let raw_trim = raw.trim();
    obj.insert("time_raw".to_string(), json!(raw_trim));
    match parsed.precision {
        TimePrecision::Exact => {
            let ms = parsed.msg_ts_ms.unwrap_or(0);
            let time_val = if is_bare_hhmm_raw(raw_trim) {
                raw_trim.to_string()
            } else {
                ms.to_string()
            };
            obj.insert("time".to_string(), json!(time_val));
            obj.insert("msg_ts_ms".to_string(), json!(ms));
            obj.insert(
                "msg_date".to_string(),
                parsed
                    .msg_date
                    .clone()
                    .map(Value::String)
                    .unwrap_or(Value::Null),
            );
            obj.insert("time_precision".to_string(), json!("exact"));
        }
        TimePrecision::DateOnly => {
            let date = parsed.msg_date.clone().unwrap_or_default();
            obj.insert("time".to_string(), json!(date));
            obj.insert("msg_ts_ms".to_string(), Value::Null);
            obj.insert(
                "msg_date".to_string(),
                parsed
                    .msg_date
                    .clone()
                    .map(Value::String)
                    .unwrap_or(Value::Null),
            );
            obj.insert("time_precision".to_string(), json!("date_only"));
        }
        TimePrecision::Unknown => {
            obj.insert("time".to_string(), json!(""));
            obj.insert("msg_ts_ms".to_string(), Value::Null);
            obj.insert("msg_date".to_string(), Value::Null);
            obj.insert("time_precision".to_string(), json!("unknown"));
        }
    }
}

/// Force a message into exact precision at a specific epoch ms and local date.
pub fn set_message_exact_time(msg: &mut Value, ms: i64, date: &str, raw: &str) {
    let Some(obj) = msg.as_object_mut() else {
        return;
    };
    let raw_trim = raw.trim();
    obj.insert("time_raw".to_string(), json!(raw_trim));
    obj.insert("time".to_string(), json!(ms.to_string()));
    obj.insert("msg_ts_ms".to_string(), json!(ms));
    obj.insert("msg_date".to_string(), json!(date));
    obj.insert("time_precision".to_string(), json!("exact"));
}

/// Normalize a single message in place. Already-exact messages with `msg_ts_ms`
/// keep their timestamp and original time representation.
pub fn normalize_message_time(
    msg: &mut Value,
    ref_local: DateTime<Local>,
    fetched_at_iso: &str,
) {
    if !msg.is_object() {
        return;
    }
    let existing_ms = msg
        .get("msg_ts_ms")
        .and_then(Value::as_i64)
        .filter(|ms| *ms > 0);
    if let Some(ms) = existing_ms {
        let Some(obj) = msg.as_object_mut() else {
            return;
        };
        obj.insert("time_precision".to_string(), json!("exact"));
        if obj
            .get("msg_date")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .is_empty()
        {
            if let Some(d) = epoch_ms_to_local_date(ms) {
                obj.insert("msg_date".to_string(), json!(d));
            }
        }
        if obj
            .get("time")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .is_empty()
        {
            obj.insert("time".to_string(), json!(ms.to_string()));
        }
        if !obj.contains_key("time_raw") {
            let raw = match obj.get("time") {
                Some(Value::String(s)) => s.clone(),
                Some(Value::Number(n)) => n.to_string(),
                _ => ms.to_string(),
            };
            obj.insert("time_raw".to_string(), json!(raw));
        }
        let need_fetched = obj
            .get("fetched_at")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .is_empty();
        if need_fetched && !fetched_at_iso.trim().is_empty() {
            obj.insert("fetched_at".to_string(), json!(fetched_at_iso));
        }
        return;
    }

    // Re-normalizing a previously normalized message: preserve time_raw.
    let raw = match msg.get("time_raw").and_then(Value::as_str) {
        Some(s) => s.trim().to_string(),
        None => message_time_raw(msg),
    };
    let parsed = parse_chat_time(&raw, ref_local);
    apply_parsed_time_fields(msg, &parsed, &raw);
    if let Some(obj) = msg.as_object_mut() {
        let need_fetched = obj
            .get("fetched_at")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .is_empty();
        if need_fetched && !fetched_at_iso.trim().is_empty() {
            obj.insert("fetched_at".to_string(), json!(fetched_at_iso));
        }
    }
}

fn clean_text_for_match(msg: &Value) -> String {
    let raw = msg.get("text").and_then(Value::as_str).unwrap_or("");
    let normalized = raw.replace("\r\n", "\n").replace('\r', "\n");
    let lines: Vec<String> = normalized
        .split('\n')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    let is_receipt = |s: &str| -> bool {
        matches!(
            s.trim(),
            "已读" | "送达" | "已送达" | "未读" | "等待对方确认" | "发送中"
        )
    };
    let is_time_line = |s: &str| -> bool {
        let t = s.trim();
        let has_hm = t.split_whitespace().any(|w| {
            let mut it = w.split([':', '：']);
            match (it.next(), it.next()) {
                (Some(a), Some(b)) => {
                    a.len() <= 2
                        && !a.is_empty()
                        && a.chars().all(|c| c.is_ascii_digit())
                        && b.len() >= 2
                        && b[..2].chars().all(|c| c.is_ascii_digit())
                }
                _ => false,
            }
        });
        has_hm
            && t.len() <= 28
            && (t.chars().next().is_some_and(|c| c.is_ascii_digit())
                || t.starts_with("昨天")
                || t.starts_with("今天")
                || t.starts_with("前天")
                || t.starts_with("上午")
                || t.starts_with("下午"))
    };
    let kept: Vec<String> = lines
        .iter()
        .enumerate()
        .filter(|(i, l)| {
            if is_receipt(l) && lines.len() > 1 {
                return false;
            }
            if is_time_line(l) && (lines.len() > 1 || *i > 0) {
                return false;
            }
            true
        })
        .map(|(_, l)| l.clone())
        .collect();
    let final_lines = if kept.is_empty() { lines } else { kept };
    let joined = if final_lines.len() > 1 && final_lines.iter().all(|l| l == &final_lines[0]) {
        final_lines[0].clone()
    } else {
        final_lines.join("\n")
    };
    let compact: String = joined.chars().filter(|c| !c.is_whitespace()).collect();
    if compact.is_empty() && msg.get("kind").and_then(Value::as_str) == Some("image") {
        return "[图片]".to_string();
    }
    compact
        .trim_end_matches(|c| matches!(c, '.' | '…' | '。'))
        .to_string()
}

fn sender_key(msg: &Value) -> String {
    msg.get("sender")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_uppercase()
}

fn preview_texts_match(a: &Value, b: &Value) -> bool {
    let ta = clean_text_for_match(a);
    let tb = clean_text_for_match(b);
    if ta.is_empty() || tb.is_empty() {
        return false;
    }
    if ta == tb {
        return true;
    }
    let (short, long) = if ta.chars().count() <= tb.chars().count() {
        (&ta, &tb)
    } else {
        (&tb, &ta)
    };
    long.starts_with(short.as_str())
}

fn sanitize_at(msgs: &[Value], ref_local: DateTime<Local>, ref_iso: &str) -> (Vec<Value>, bool) {
    let mut out: Vec<Value> = Vec::with_capacity(msgs.len());
    for orig in msgs {
        let mut msg = orig.clone();
        let raw_before = message_time_raw(&msg);
        normalize_message_time(&mut msg, ref_local, ref_iso);
        let is_preview = msg.get("preview").and_then(Value::as_bool) == Some(true);
        if is_preview {
            let s_cur = sender_key(&msg);
            let cur_prec = msg.get("time_precision").and_then(Value::as_str).unwrap_or("");
            let cur_ts = msg.get("msg_ts_ms").and_then(Value::as_i64);
            let same_or_upgradable_time = |m: &Value| -> bool {
                let prev_prec = m.get("time_precision").and_then(Value::as_str).unwrap_or("");
                let prev_ts = m.get("msg_ts_ms").and_then(Value::as_i64);
                if prev_prec == "exact" && cur_prec == "exact" {
                    match (prev_ts, cur_ts) {
                        (Some(a), Some(b)) => (a - b).abs() <= 120_000,
                        _ => false,
                    }
                } else {
                    true
                }
            };
            let prev_idx = out
                .iter()
                .rposition(|m| {
                    m.get("preview").and_then(Value::as_bool) != Some(true)
                        && !sender_key(m).is_empty()
                        && sender_key(m) == s_cur
                        && preview_texts_match(m, &msg)
                        && same_or_upgradable_time(m)
                })
                .or_else(|| {
                    out.iter().rposition(|m| {
                        !sender_key(m).is_empty()
                            && sender_key(m) == s_cur
                            && preview_texts_match(m, &msg)
                            && same_or_upgradable_time(m)
                    })
                });
            if let Some(idx) = prev_idx {
                let prev_raw = message_time_raw(&out[idx]);
                let preview_precision = msg
                    .get("time_precision")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let preview_date = msg
                    .get("msg_date")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let relative_day = matches!(raw_before.trim(), "今天" | "昨天" | "前天");
                if is_bare_hhmm_raw(&prev_raw)
                    && preview_precision == "date_only"
                    && relative_day
                    && !preview_date.is_empty()
                {
                    if let Some(ms) = combine_date_hhmm_ms(&preview_date, &prev_raw) {
                        set_message_exact_time(&mut out[idx], ms, &preview_date, &prev_raw);
                    }
                }
                continue;
            }
        }
        out.push(msg);
    }
    // Second pass: drop any earlier preview:true message superseded by a later
    // non-preview message with the same sender, matching text, and compatible
    // time (handles non-adjacent legacy preview duplicates such as thread backfill).
    let mut final_out: Vec<Value> = Vec::with_capacity(out.len());
    for (idx, item) in out.iter().enumerate() {
        let is_preview = item.get("preview").and_then(Value::as_bool) == Some(true);
        if is_preview {
            let s_cur = sender_key(item);
            let cur_prec = item.get("time_precision").and_then(Value::as_str).unwrap_or("");
            let cur_ts = item.get("msg_ts_ms").and_then(Value::as_i64);
            let superseded = out[idx + 1..].iter().any(|later| {
                if later.get("preview").and_then(Value::as_bool) == Some(true) {
                    return false;
                }
                if sender_key(later).is_empty() || sender_key(later) != s_cur {
                    return false;
                }
                if !preview_texts_match(later, item) {
                    return false;
                }
                let later_prec = later.get("time_precision").and_then(Value::as_str).unwrap_or("");
                let later_ts = later.get("msg_ts_ms").and_then(Value::as_i64);
                let cur_raw = message_time_raw(item);
                if cur_prec == "exact" && later_prec == "exact" {
                    if is_bare_hhmm_raw(&cur_raw) {
                        if let (Some((h1, m1, _)), Some(b)) = (parse_time_parts(&cur_raw, None), later_ts) {
                            if let Some(dt_b) = DateTime::from_timestamp_millis(b) {
                                let lb = dt_b.with_timezone(&Local);
                                let min1 = (h1 as i32) * 60 + (m1 as i32);
                                let min2 = (lb.hour() as i32) * 60 + (lb.minute() as i32);
                                if (min1 - min2).abs() <= 2 {
                                    return true;
                                }
                            }
                        }
                    }
                    match (cur_ts, later_ts) {
                        (Some(a), Some(b)) => (a - b).abs() <= 120_000,
                        _ => true,
                    }
                } else {
                    true
                }
            });
            if superseded {
                continue;
            }
        }
        final_out.push(item.clone());
    }
    let changed = final_out != msgs;
    (final_out, changed)
}

/// Idempotently repair an existing message array: normalize structured time
/// metadata, merge bare `HH:mm` + `昨天` preview duplicates, drop duplicate
/// preview bubbles after non-preview messages, and clear `"最新"` without
/// fabricating any timestamp.
pub fn sanitize_chat_messages(msgs: &[Value], ref_iso: &str) -> (Vec<Value>, bool) {
    let ref_local = DateTime::parse_from_rfc3339(ref_iso.trim())
        .map(|d| d.with_timezone(&Local))
        .unwrap_or_else(|_| Local::now());
    sanitize_at(msgs, ref_local, ref_iso)
}

/// Same as `sanitize_chat_messages` but with an explicit local reference time.
pub fn sanitize_chat_messages_at(
    msgs: &[Value],
    ref_local: DateTime<Local>,
    fetched_at_iso: &str,
) -> (Vec<Value>, bool) {
    sanitize_at(msgs, ref_local, fetched_at_iso)
}

pub fn summarize_messages(msgs: &[Value]) -> MessageTimeSummary {
    summarize_messages_at(msgs, Local::now())
}

pub fn summarize_messages_at(msgs: &[Value], ref_local: DateTime<Local>) -> MessageTimeSummary {
    let target = msgs
        .iter()
        .rev()
        .find(|m| {
            matches!(
                m.get("sender")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_ascii_uppercase()
                    .as_str(),
                "ME" | "HR"
            )
        })
        .or_else(|| msgs.last());
    let Some(last) = target else {
        return MessageTimeSummary {
            msg_ts_ms: None,
            msg_date: None,
            precision: TimePrecision::Unknown,
            raw: String::new(),
        };
    };
    let info = message_time_info(last, ref_local);
    MessageTimeSummary {
        msg_ts_ms: if info.precision == TimePrecision::Exact {
            info.msg_ts_ms
        } else {
            None
        },
        msg_date: info.msg_date,
        precision: info.precision,
        raw: info.raw,
    }
}
