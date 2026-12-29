#[path = "native_stage.rs"]
mod native_stage;
pub use native_stage::{platform_native_meta, with_native_stage, matches_native_stage,stage_counts};
use chrono::{DateTime, Local};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::HashSet;

use crate::chat_time::{self, ParsedChatTime, TimePrecision};
use crate::db::{normalize_company_name, now_iso, Database, PLATFORM_DEFS};
use crate::ego::{
    make_short_sha1_id, parse_marked_json, run_ego_script_in_slot, SlotManager, SYNC_BOSS_CHATS_JS,
    SYNC_EMAIL163_JS, SYNC_LIEPIN_JS, SYNC_JOB51_JS, SYNC_NOWCODER_JS, SYNC_ZHAOPIN_JS,
};

pub fn normalize_platform(raw: &str) -> String {
    match raw.trim().to_lowercase().as_str() {
        "zhaopin" | "智联" | "智联招聘" => "zhaopin".to_string(),
        "job51" | "51job" | "51" | "前程无忧" => "job51".to_string(),
        "nowcoder" | "牛客" | "牛客网" => "nowcoder".to_string(),
        "liepin" | "猎聘" | "猎聘网" => "liepin".to_string(),
        "email163" | "email_163" | "163" | "163邮箱" | "mail163" | "163mail" => "email163".to_string(),
        "official" | "官网" | "ats" | "网申" | "内推" => "official".to_string(),
        _ => "boss".to_string(),
    }
}

pub fn platform_label(plat: &str) -> &'static str {
    let norm = normalize_platform(plat);
    if norm == "official" {
        return "官网 / ATS";
    }
    if norm == "liepin" {
        return "猎聘";
    }
    for d in PLATFORM_DEFS {
        if d.platform == norm {
            return d.label;
        }
    }
    "Boss直聘"
}

/// What a sync script's `status` means for the daily breaker.
/// Only a real auth/verification failure may trip it; a page that is merely not ready is a skip.
pub fn classify_sync_status(status: &str) -> &'static str {
    match status {
        "AUTH_EXPIRED" | "VERIFICATION_REQUIRED" => "BREAKER",
        "NOT_READY" => "SKIP",
        "OK" => "OK",
        _ => "ERROR",
    }
}

fn status_rank(st: &str) -> i32 {
    match st {
        "NEW" | "SKIPPED" => 0,
        "DRAFT" => 1,
        "DELIVERED" | "CONTACTED" => 2,
        "REPLIED" => 3,
        "REJECTED" => 4,
        "INTERVIEW" => 5,
        _ => 0,
    }
}

pub fn should_advance_status(prev_status: &str, next_status: &str) -> bool {
    status_rank(next_status) > status_rank(prev_status)
}

pub fn make_dedup_key(parts: &[&str]) -> String {
    let raw = parts.join("|");
    make_short_sha1_id("evt", &raw)
}

fn clean_chat_text_for_display(raw: &str) -> String {
    let normalized = raw.replace("\r\n", "\n").replace('\r', "\n");
    let lines: Vec<String> = normalized
        .split('\n')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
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
    let is_receipt = |s: &str| -> bool {
        matches!(s.trim(), "已读" | "送达" | "已送达" | "未读" | "等待对方确认" | "发送中")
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
    if final_lines.len() > 1 && final_lines.iter().all(|l| l == &final_lines[0]) {
        return final_lines[0].clone();
    }
    final_lines.join("\n")
}

fn chat_msg_time_str(msg: &Value) -> String {
    match msg.get("time") {
        Some(Value::String(s)) => s.trim().to_string(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

fn chat_norm_cmp_text(msg: &Value) -> String {
    let raw = msg.get("text").and_then(Value::as_str).unwrap_or("");
    let cleaned = clean_chat_text_for_display(raw);
    let compact: String = cleaned.chars().filter(|c| !c.is_whitespace()).collect();
    if compact.is_empty() && msg.get("kind").and_then(Value::as_str) == Some("image") {
        return "[图片]".to_string();
    }
    compact
}

fn real_msg_id(msg: &Value) -> Option<String> {
    let id = msg.get("id").and_then(Value::as_str).unwrap_or("").trim();
    if id.is_empty() || id.starts_with("zp-") {
        None
    } else {
        Some(id.to_string())
    }
}

fn is_preview_msg(msg: &Value) -> bool {
    msg.get("preview").and_then(Value::as_bool) == Some(true)
}

fn text_has_ellipsis(msg: &Value) -> bool {
    let raw = msg.get("text").and_then(Value::as_str).unwrap_or("");
    raw.contains("...") || raw.contains('…')
}

fn strip_trailing_ellipsis(s: &str) -> &str {
    s.trim_end_matches(|c| matches!(c, '.' | '…' | '。'))
}

fn chat_texts_prefix_match(a: &Value, b: &Value) -> bool {
    let ta = chat_norm_cmp_text(a);
    let tb = chat_norm_cmp_text(b);
    if ta.is_empty() || tb.is_empty() {
        return false;
    }
    if ta == tb {
        return true;
    }
    let sa = strip_trailing_ellipsis(&ta);
    let sb = strip_trailing_ellipsis(&tb);
    if sa.is_empty() || sb.is_empty() {
        return false;
    }
    if sa == sb {
        return true;
    }
    let (short, long) = if sa.chars().count() <= sb.chars().count() {
        (sa, sb)
    } else {
        (sb, sa)
    };
    long.starts_with(short)
}

fn exact_matches_date_only(exact: &ParsedChatTime, date_only: &ParsedChatTime) -> bool {
    match (exact.msg_date.as_deref(), date_only.msg_date.as_deref()) {
        (Some(a), Some(b)) if a == b => true,
        _ => chat_time::is_bare_hhmm_raw(&exact.raw),
    }
}

pub(crate) fn chat_messages_match(a: &Value, b: &Value) -> bool {
    chat_messages_match_at(a, b, Local::now())
}

pub(crate) fn chat_messages_match_at(
    a: &Value,
    b: &Value,
    ref_local: DateTime<Local>,
) -> bool {
    let sa = a
        .get("sender")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_uppercase();
    let sb = b
        .get("sender")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_uppercase();
    if sa.is_empty() || sa != sb {
        return false;
    }
    if let (Some(ia), Some(ib)) = (real_msg_id(a), real_msg_id(b)) {
        if ia == ib {
            let pa = a.get("peer").and_then(Value::as_str).unwrap_or("");
            let pb = b.get("peer").and_then(Value::as_str).unwrap_or("");
            return pa.is_empty() || pb.is_empty() || pa == pb;
        }
    }
    let na = chat_norm_cmp_text(a);
    let nb = chat_norm_cmp_text(b);
    let text_equal = !na.is_empty() && na == nb;
    let text_match = if text_equal {
        true
    } else if is_preview_msg(a) || is_preview_msg(b) || text_has_ellipsis(a) || text_has_ellipsis(b)
    {
        chat_texts_prefix_match(a, b)
    } else {
        false
    };
    if !text_match {
        return false;
    }
    let ia = chat_time::message_time_info(a, ref_local);
    let ib = chat_time::message_time_info(b, ref_local);
    match (ia.precision, ib.precision) {
        (TimePrecision::Unknown, _) | (_, TimePrecision::Unknown) => true,
        (TimePrecision::Exact, TimePrecision::Exact) => match (ia.msg_ts_ms, ib.msg_ts_ms) {
            (Some(x), Some(y)) => (x - y).abs() <= 120_000,
            _ => ia.raw == ib.raw,
        },
        (TimePrecision::Exact, TimePrecision::DateOnly) => exact_matches_date_only(&ia, &ib),
        (TimePrecision::DateOnly, TimePrecision::Exact) => exact_matches_date_only(&ib, &ia),
        (TimePrecision::DateOnly, TimePrecision::DateOnly) => {
            ia.msg_date.is_some() && ia.msg_date == ib.msg_date
        }
    }
}

fn copy_time_fields_at(slot: &mut Value, src: &Value, ref_local: DateTime<Local>) {
    if src
        .get("time_precision")
        .and_then(Value::as_str)
        .and_then(TimePrecision::parse)
        .is_some()
    {
        if let Some(obj) = slot.as_object_mut() {
            for key in ["time", "time_raw", "msg_ts_ms", "msg_date", "time_precision"] {
                match src.get(key) {
                    Some(v) => {
                        obj.insert(key.to_string(), v.clone());
                    }
                    None => {
                        obj.remove(key);
                    }
                }
            }
        }
    } else {
        let info = chat_time::message_time_info(src, ref_local);
        let raw = chat_time::message_time_raw(src);
        chat_time::apply_parsed_time_fields(slot, &info, &raw);
    }
}

fn upgrade_chat_item_at(slot: &mut Value, src: &Value, ref_local: DateTime<Local>) {
    let old_info = chat_time::message_time_info(slot, ref_local);
    let new_info = chat_time::message_time_info(src, ref_local);
    let mut upgraded = false;
    // A legacy bare HH:mm combined with a date-only preview ("昨天") upgrades
    // to an exact date + time without inventing a clock time.
    if old_info.precision == TimePrecision::Exact && chat_time::is_bare_hhmm_raw(&old_info.raw) {
        match new_info.precision {
            TimePrecision::DateOnly => {
                if let Some(date) = new_info.msg_date.as_deref() {
                    if let Some(ms) = chat_time::combine_date_hhmm_ms(date, &old_info.raw) {
                        chat_time::set_message_exact_time(slot, ms, date, &old_info.raw);
                        upgraded = true;
                    }
                }
            }
            TimePrecision::Exact if !chat_time::is_bare_hhmm_raw(&new_info.raw) => {
                copy_time_fields_at(slot, src, ref_local);
                upgraded = true;
            }
            _ => {}
        }
    }
    // One-way precision upgrade: exact > date_only > unknown. Never overwrite an
    // existing exact timestamp with a date-only/unknown/relative preview.
    if !upgraded && new_info.precision.rank() > old_info.precision.rank() {
        copy_time_fields_at(slot, src, ref_local);
    }
    if real_msg_id(slot).is_none() {
        if let Some(id) = src
            .get("id")
            .filter(|v| !v.as_str().unwrap_or("").is_empty())
        {
            slot["id"] = id.clone();
        }
    }
    if slot
        .get("peer")
        .and_then(Value::as_str)
        .unwrap_or("")
        .is_empty()
    {
        if let Some(p) = src
            .get("peer")
            .filter(|v| !v.as_str().unwrap_or("").is_empty())
        {
            slot["peer"] = p.clone();
        }
    }
    if slot
        .get("imageUrl")
        .and_then(Value::as_str)
        .unwrap_or("")
        .is_empty()
    {
        if let Some(u) = src
            .get("imageUrl")
            .filter(|v| !v.as_str().unwrap_or("").is_empty())
        {
            slot["imageUrl"] = u.clone();
        }
    }
    if let Some(r) = src
        .get("receipt")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        slot["receipt"] = json!(r);
    }
    if slot.get("preview").and_then(Value::as_bool) == Some(true)
        && src.get("preview").and_then(Value::as_bool) != Some(true)
    {
        if let Some(t) = src.get("text") {
            slot["text"] = t.clone();
        }
        if let Some(k) = src.get("kind") {
            slot["kind"] = k.clone();
        }
        slot["preview"] = json!(false);
    }
}

fn upgrade_chat_item(slot: &mut Value, src: &Value) {
    upgrade_chat_item_at(slot, src, Local::now());
}

fn collapse_chat_cycles_at(items: Vec<Value>, ref_local: DateTime<Local>) -> Vec<Value> {
    let mut stage1: Vec<Value> = Vec::with_capacity(items.len());
    let mut seen_ids: HashSet<String> = HashSet::new();
    for m in items {
        if m.get("text").and_then(Value::as_str).unwrap_or("").trim().is_empty()
            && m.get("kind").and_then(Value::as_str) != Some("image")
            && m.get("imageUrl").and_then(Value::as_str).unwrap_or("").is_empty()
        {
            continue;
        }
        if let Some(id) = real_msg_id(&m) {
            if !seen_ids.insert(id) {
                continue;
            }
        }
        if let Some(last) = stage1.last_mut() {
            if chat_messages_match_at(last, &m, ref_local) {
                upgrade_chat_item_at(last, &m, ref_local);
                continue;
            }
        }
        stage1.push(m);
    }
    // Pass 2: collapse exact periodic repeats (legacy index-key bug duplicated [A,B,C] blocks).
    let mut out: Vec<Value> = Vec::with_capacity(stage1.len());
    let mut i = 0usize;
    while i < stage1.len() {
        let rem = stage1.len() - i;
        let mut block_len = 1usize;
        let mut total_len = 1usize;
        for p in 1..=12usize.min(rem / 3) {
            let mut reps = 1usize;
            while (reps + 1) * p <= rem {
                let base = i + reps * p;
                if !(0..p).all(|j| {
                    chat_messages_match_at(&stage1[i + j], &stage1[base + j], ref_local)
                }) {
                    break;
                }
                reps += 1;
            }
            if reps >= 3 {
                block_len = p;
                total_len = reps * p;
                break;
            }
        }
        for k in i..(i + block_len).min(stage1.len()) {
            out.push(stage1[k].clone());
        }
        i += total_len;
    }
    out
}

fn collapse_chat_cycles(items: Vec<Value>) -> Vec<Value> {
    collapse_chat_cycles_at(items, Local::now())
}

/// Stable chat message identity used for incremental history merging:
/// sender + time + text (normalized). Never drops previously stored messages.
pub fn chat_message_fingerprint(msg: &Value) -> String {
    let sender = msg
        .get("sender")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_uppercase();
    let time = chat_msg_time_str(msg);
    let text = clean_chat_text_for_display(msg.get("text").and_then(Value::as_str).unwrap_or(""));
    format!("{sender}|{time}|{text}")
}

/// Merge pagination cursor + history_complete marker from a sync script result
/// into the persisted last_cursor_json without losing previous cursor fields.
pub fn merge_cursor_state(prev: &Value, res: &Value) -> Value {
    let mut cursor_obj = prev.as_object().cloned().unwrap_or_default();
    if let Some(c) = res
        .get("cursor")
        .or_else(|| res.get("nextCursor"))
        .or_else(|| res.get("lastCursor"))
    {
        cursor_obj.insert("cursor".to_string(), c.clone());
    }
    if let Some(p) = res.get("page").or_else(|| res.get("nextPage")) {
        cursor_obj.insert("page".to_string(), p.clone());
    }
    let has_more = res["hasMore"].as_bool().or_else(|| res["has_more"].as_bool());
    let history_complete = res
        .get("historyComplete")
        .or_else(|| res.get("history_complete"))
        .and_then(Value::as_bool)
        .or_else(|| has_more.map(|more| !more));
    if let Some(more) = has_more.or_else(|| history_complete.map(|hc| !hc)) {
        cursor_obj.insert("hasMore".into(), json!(more));
    }
    if let Some(hc) = history_complete {
        cursor_obj.insert("historyComplete".into(), json!(hc));
        cursor_obj.insert("history_complete".to_string(), json!(hc));
    }
    if let Some(m) = res.get("mode").and_then(Value::as_str) {
        cursor_obj.insert("sync_mode".to_string(), json!(m));
    }
    cursor_obj.insert("updated_at".to_string(), json!(now_iso()));
    Value::Object(cursor_obj)
}

/// Incrementally merge incoming messages into existing history. Deduplicates
/// true duplicates (same platform id, or same sender+text with matching/unknown
/// time) while keeping same-text messages sent at distinct concrete times.
/// Order-preserving overlap stitching avoids index-shift duplication.
pub fn merge_chat_messages(existing: &[Value], incoming: &[Value]) -> Vec<Value> {
    merge_chat_messages_at(existing, incoming, Local::now())
}

pub fn merge_chat_messages_at(
    existing: &[Value],
    incoming: &[Value],
    ref_local: DateTime<Local>,
) -> Vec<Value> {
    let fetched_iso = ref_local.to_rfc3339();
    let out0 = chat_time::sanitize_chat_messages_at(existing, ref_local, &fetched_iso).0;
    let inc0 = chat_time::sanitize_chat_messages_at(incoming, ref_local, &fetched_iso).0;
    let mut out = collapse_chat_cycles_at(out0, ref_local);
    let inc = collapse_chat_cycles_at(inc0, ref_local);
    if inc.is_empty() {
        return chat_time::sanitize_chat_messages_at(&out, ref_local, &fetched_iso).0;
    }

    let mut overlap_tail = 0usize;
    let max_k = out.len().min(inc.len());
    for k in (1..=max_k).rev() {
        let base = out.len() - k;
        if (0..k).all(|j| chat_messages_match_at(&out[base + j], &inc[j], ref_local)) {
            overlap_tail = k;
            break;
        }
    }
    if overlap_tail > 0 {
        for j in 0..overlap_tail {
            let idx = out.len() - overlap_tail + j;
            upgrade_chat_item_at(&mut out[idx], &inc[j], ref_local);
        }
        for m in &inc[overlap_tail..] {
            if let Some(pos) = out
                .iter()
                .rposition(|old| chat_messages_match_at(old, m, ref_local))
            {
                upgrade_chat_item_at(&mut out[pos], m, ref_local);
            } else {
                out.push(m.clone());
            }
        }
        let collapsed = collapse_chat_cycles_at(out, ref_local);
        return chat_time::sanitize_chat_messages_at(&collapsed, ref_local, &fetched_iso).0;
    }

    let mut overlap_head = 0usize;
    for k in (1..=max_k).rev() {
        let base = inc.len() - k;
        if (0..k).all(|j| chat_messages_match_at(&inc[base + j], &out[j], ref_local)) {
            overlap_head = k;
            break;
        }
    }
    if overlap_head > 0 {
        let mut head: Vec<Value> = inc[..inc.len() - overlap_head].to_vec();
        let mut combined = std::mem::take(&mut head);
        combined.append(&mut out);
        let collapsed = collapse_chat_cycles_at(combined, ref_local);
        return chat_time::sanitize_chat_messages_at(&collapsed, ref_local, &fetched_iso).0;
    }

    for m in &inc {
        if let Some(pos) = out
            .iter()
            .rposition(|old| chat_messages_match_at(old, m, ref_local))
        {
            upgrade_chat_item_at(&mut out[pos], m, ref_local);
        } else {
            out.push(m.clone());
        }
    }
    let collapsed = collapse_chat_cycles_at(out, ref_local);
    chat_time::sanitize_chat_messages_at(&collapsed, ref_local, &fetched_iso).0
}

fn raw_time_string(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.trim().to_string(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        _ => String::new(),
    }
}

fn extract_list_order(item: &Value) -> Value {
    for key in [
        "list_order",
        "listOrder",
        "order",
        "list_index",
        "listIndex",
        "index",
        "rank",
    ] {
        if let Some(v) = item.get(key) {
            if let Some(n) = v.as_i64() {
                return json!(n);
            }
            if let Some(s) = v.as_str() {
                if let Ok(n) = s.trim().parse::<i64>() {
                    return json!(n);
                }
            }
        }
    }
    Value::Null
}

pub fn normalize_boss_chat_item(ch: &Value) -> Value {
    let stage = ch.get("boss_stage").and_then(|v| v.as_str()).unwrap_or("").trim();
    let unread = ch.get("unread_count").and_then(|v| v.as_i64()).unwrap_or(0);
    let hr_replied = ch.get("hr_replied").and_then(|v| v.as_bool()).unwrap_or(false);

    let mapped_status = if stage == "INTERVIEW" {
        "INTERVIEW"
    } else if stage == "NOT_INTERESTED" {
        "REJECTED"
    } else if hr_replied || unread > 0 {
        "REPLIED"
    } else {
        "DELIVERED"
    };

    let stage_label = match stage {
        "INTERVIEW" => "有面试",
        "EXCHANGED" => "有交换",
        "NOT_INTERESTED" => "不感兴趣",
        "NEW_GREET" => "新招呼",
        "CHATTING" => "沟通中",
        "" => "沟通中",
        other => other,
    };

    let cname = ch.get("company_name").and_then(|v| v.as_str()).unwrap_or("").trim();
    let rname = ch.get("recruiter_name").and_then(|v| v.as_str()).unwrap_or("HR").trim();
    let ext_raw = ch.get("external_id").and_then(|v| v.as_str()).unwrap_or("").trim();
    let ext_id = if ext_raw.is_empty() {
        format!("boss-chat::{}::{}", if cname.is_empty() { "unknown" } else { cname }, rname)
    } else {
        ext_raw.to_string()
    };

    let job_url = if !ext_raw.is_empty() {
        format!("https://www.zhipin.com/job_detail/{ext_raw}.html")
    } else {
        "https://www.zhipin.com/web/geek/chat".to_string()
    };
    let last_msg_at_raw = raw_time_string(ch.get("last_msg_at"));
    let list_order = extract_list_order(ch);

    with_native_stage(json!({
        "platform": "boss",
        "thread": ch["thread"],
        "external_id": ext_id,
        "company_name": cname,
        "job_title": ch.get("job_title").and_then(|v| v.as_str()).unwrap_or("").trim(),
        "salary_range": ch.get("salary_range").and_then(|v| v.as_str()).unwrap_or("").trim(),
        "city": ch.get("city").and_then(|v| v.as_str()).unwrap_or("").trim(),
        "recruiter_name": rname,
        "job_url": job_url,
        "boss_stage": stage,
        "platform_stage": stage_label,
        "mapped_status": mapped_status,
        "unread_count": unread,
        "hr_replied": hr_replied,
        "last_msg": ch.get("last_msg").and_then(|v| v.as_str()).unwrap_or("").trim(),
        "last_msg_at": last_msg_at_raw,
        "last_msg_at_raw": last_msg_at_raw,
        "list_order": list_order,
        "last_sender": if hr_replied { "HR" } else { "ME" },
        "raw_text": ch.get("raw_text").and_then(|v| v.as_str()).unwrap_or("").trim(),
        "external_meta": { "relation_type": ch.get("relation_type").and_then(|v| v.as_i64()).unwrap_or(0) }
    }))
}

pub fn normalize_zhaopin_item(it: &Value) -> Value {
    let cname = it.get("company_name").and_then(|v| v.as_str()).unwrap_or("").trim();
    let jtitle = it.get("job_title").and_then(|v| v.as_str()).unwrap_or("").trim();
    let job_num = it.get("job_number").and_then(|v| v.as_str()).unwrap_or("").trim();
    let stage_text = it.get("stage_text").and_then(|v| v.as_str()).unwrap_or("").trim();
    let last_msg = it.get("last_msg").and_then(|v| v.as_str()).unwrap_or("").trim();
    let unread = it.get("unread_count").and_then(|v| v.as_i64()).unwrap_or(0);
    // The script reports who wrote the last message; never assume HR when it is unknown.
    let last_sender = it.get("last_sender").and_then(|v| v.as_str()).unwrap_or("UNKNOWN");

    let hay = if last_sender == "HR" {
        format!("{stage_text} {last_msg}")
    } else {
        stage_text.to_string()
    };
    let (mapped_status, plat_stage, boss_stage) = if Regex::new(r"面试邀约|邀请面试|安排面试|约面|视频面试|现场面试").unwrap().is_match(&hay) {
        ("INTERVIEW", "面试邀约", "INTERVIEW")
    } else if Regex::new(r"不合适|已结束|停止招聘|暂不匹配|已招满").unwrap().is_match(&hay) {
        ("REJECTED", "不合适", "NOT_INTERESTED")
    } else if last_sender == "HR" || Regex::new(r"HR回复|有意向|沟通中|发来消息").unwrap().is_match(&hay) {
        ("REPLIED", if stage_text.is_empty() { "HR已回复" } else { stage_text }, "CHATTING")
    } else if Regex::new(r"被查看|已查看").unwrap().is_match(&hay) {
        ("DELIVERED", if stage_text.is_empty() { "简历被查看" } else { stage_text }, "CHATTING")
    } else {
        ("DELIVERED", if stage_text.is_empty() { "已投递" } else { stage_text }, "CHATTING")
    };

    let ext_id = if !job_num.is_empty() {
        format!("zhaopin:{job_num}")
    } else {
        make_short_sha1_id("zhaopin", &format!("{}|{}", cname.to_lowercase(), jtitle.to_lowercase()))
    };

    let last_msg_at_raw = raw_time_string(it.get("last_msg_at"));
    let list_order = extract_list_order(it);
    with_native_stage(json!({
        "platform": "zhaopin",
        "messages": it["messages"],
        "external_id": ext_id,
        "company_name": cname,
        "job_title": if jtitle.is_empty() { "智联沟通岗位" } else { jtitle },
        "recruiter_name": it.get("recruiter_name").and_then(|v| v.as_str()).unwrap_or("").trim(),
        "job_url": it.get("job_url").and_then(|v| v.as_str()).unwrap_or("https://i.zhaopin.com/im?refcode=4019"),
        "platform_stage": plat_stage,
        "boss_stage": boss_stage,
        "mapped_status": mapped_status,
        "unread_count": unread,
        "hr_replied": last_sender == "HR",
        "last_msg": last_msg,
        "last_msg_at": last_msg_at_raw,
        "last_msg_at_raw": last_msg_at_raw,
        "list_order": list_order,
        "last_sender": last_sender,
        "external_meta": { "source": it.get("source").and_then(|v| v.as_str()).unwrap_or("im") }
    }))
}

pub fn normalize_job51_item(it: &Value) -> Value {
    let cname = it.get("company_name").and_then(|v| v.as_str()).unwrap_or("").trim();
    let jtitle = it.get("job_title").and_then(|v| v.as_str()).unwrap_or("").trim();
    let jid = it.get("job_id").and_then(|v| v.as_str()).unwrap_or("").trim();
    let stage_text = it.get("stage_text").and_then(|v| v.as_str()).unwrap_or("").trim();
    let last_msg = it.get("last_msg").and_then(|v| v.as_str()).unwrap_or("").trim();
    let unread = it.get("unread_count").and_then(|v| v.as_i64()).unwrap_or(0);

    let hay = format!("{stage_text} {last_msg}");
    let (mapped_status, plat_stage, boss_stage) = if Regex::new(r"面试邀请|邀请面试|邀面试|安排面试|已约面").unwrap().is_match(&hay) {
        ("INTERVIEW", "面试邀请", "INTERVIEW")
    } else if Regex::new(r"不合适|已结束|停止招聘|未通过").unwrap().is_match(&hay) {
        ("REJECTED", "不合适", "NOT_INTERESTED")
    } else if unread > 0 || Regex::new(r"有意向|HR回复|沟通中|发来消息|感兴趣").unwrap().is_match(&hay) {
        ("REPLIED", if stage_text.is_empty() { "HR有意向/回复" } else { stage_text }, "CHATTING")
    } else if Regex::new(r"被查看|已查看|已查阅|谁看过我").unwrap().is_match(&hay) {
        ("DELIVERED", if stage_text.is_empty() { "简历已被查看" } else { stage_text }, "CHATTING")
    } else {
        ("DELIVERED", if stage_text.is_empty() { "已申请" } else { stage_text }, "CHATTING")
    };

    let ext_id = if !jid.is_empty() {
        format!("job51:{jid}")
    } else {
        make_short_sha1_id("job51", &format!("{}|{}", cname.to_lowercase(), jtitle.to_lowercase()))
    };

    let last_msg_at_raw = raw_time_string(it.get("last_msg_at"));
    let list_order = extract_list_order(it);
    with_native_stage(json!({
        "platform": "job51",
        "messages": it["messages"],
        "external_id": ext_id,
        "company_name": cname,
        "job_title": if jtitle.is_empty() { "51job投递岗位" } else { jtitle },
        "recruiter_name": it.get("recruiter_name").and_then(|v| v.as_str()).unwrap_or("").trim(),
        "job_url": it.get("job_url").and_then(|v| v.as_str()).unwrap_or("https://i.51job.com/userset/my_apply.php"),
        "platform_stage": plat_stage,
        "boss_stage": boss_stage,
        "mapped_status": mapped_status,
        "unread_count": unread,
        "hr_replied": mapped_status == "REPLIED" || mapped_status == "INTERVIEW",
        "last_msg": last_msg,
        "last_msg_at": last_msg_at_raw,
        "last_msg_at_raw": last_msg_at_raw,
        "list_order": list_order,
        "last_sender": it["last_sender"].as_str().unwrap_or(if unread > 0 { "HR" } else { "SYSTEM" }),
        "external_meta": { "source": it.get("source").and_then(|v| v.as_str()).unwrap_or("my_apply"), "raw_job_id": jid }
    }))
}

pub fn normalize_nowcoder_item(it: &Value) -> Value {
    let cname = it.get("company_name").and_then(|v| v.as_str()).unwrap_or("").trim();
    let jtitle = it.get("job_title").and_then(|v| v.as_str()).unwrap_or("").trim();
    let jid = it.get("job_id").and_then(|v| v.as_str()).unwrap_or("").trim();
    let stage_text = it.get("stage_text").and_then(|v| v.as_str()).unwrap_or("").trim();
    let last_msg = it.get("last_msg").and_then(|v| v.as_str()).unwrap_or("").trim();
    let unread = it.get("unread_count").and_then(|v| v.as_i64()).unwrap_or(0);

    let hay = format!("{stage_text} {last_msg}");
    let (mapped_status, plat_stage, boss_stage) = if Regex::new(r"不合适|流程结束|已淘汰|未通过|已终止|已结束").unwrap().is_match(&hay) {
        ("REJECTED", "流程结束", "NOT_INTERESTED")
    } else if Regex::new(r"面试|约面|笔试|测评|Offer|录用").unwrap().is_match(&hay) {
        ("INTERVIEW", if stage_text.is_empty() { "笔试/面试进展" } else { stage_text }, "INTERVIEW")
    } else if unread > 0 || Regex::new(r"HR回复|私信|已通过初筛|简历通过|进入下一轮").unwrap().is_match(&hay) {
        ("REPLIED", if stage_text.is_empty() { "HR已回复/初筛通过" } else { stage_text }, "CHATTING")
    } else if Regex::new(r"已查看|被查看|处理中|初选|筛选中|简历待处理|待处理").unwrap().is_match(&hay) {
        ("DELIVERED", if stage_text.is_empty() { "简历筛选中" } else { stage_text }, "CHATTING")
    } else {
        ("DELIVERED", if stage_text.is_empty() { "已投递" } else { stage_text }, "CHATTING")
    };

    let ext_id = if !jid.is_empty() {
        format!("nowcoder:{jid}")
    } else {
        make_short_sha1_id("nowcoder", &format!("{}|{}", cname.to_lowercase(), jtitle.to_lowercase()))
    };

    let last_msg_at_raw = raw_time_string(it.get("last_msg_at"));
    let list_order = extract_list_order(it);
    with_native_stage(json!({
        "platform": "nowcoder",
        "messages": it["messages"],
        "external_id": ext_id,
        "company_name": cname,
        "job_title": if jtitle.is_empty() { "牛客投递岗位" } else { jtitle },
        "job_url": it.get("job_url").and_then(|v| v.as_str()).unwrap_or("https://www.nowcoder.com/jobs/mine/deliver"),
        "platform_stage": plat_stage,
        "boss_stage": boss_stage,
        "mapped_status": mapped_status,
        "unread_count": unread,
        "hr_replied": mapped_status == "REPLIED" || mapped_status == "INTERVIEW",
        "last_msg": last_msg,
        "last_msg_at": last_msg_at_raw,
        "last_msg_at_raw": last_msg_at_raw,
        "list_order": list_order,
        "last_sender": it["last_sender"].as_str().unwrap_or(if unread > 0 { "HR" } else { "SYSTEM" }),
        "external_meta": { "source": "deliver", "raw_job_id": jid }
    }))
}

pub fn normalize_liepin_item(it: &Value) -> Value {
    let read = |k: &str| it[k].as_str().unwrap_or("").trim();
    let company = read("company_name");
    let title = read("job_title");
    let recruiter = read("recruiter_name");
    let sender = match read("last_sender") {
        "HR" => "HR",
        "ME" => "ME",
        _ => "UNKNOWN",
    };
    let stage = read("stage_text");
    let last = read("last_msg");
    let context = if sender == "HR" {
        format!("{stage} {last}")
    } else {
        stage.to_string()
    };
    let (status, label) = if ["不合适", "不匹配", "已结束", "暂不匹配", "未通过", "拒绝", "停止招聘"]
        .iter()
        .any(|v| context.contains(v))
    {
        ("REJECTED", "暂不匹配")
    } else if context.contains("面试") || context.contains("约面") {
        ("INTERVIEW", "面试推荐")
    } else if sender == "HR" || stage.contains("回复") {
        ("REPLIED", "猎头/HR回复")
    } else if stage.contains("投递") || stage.contains("申请") || stage.contains("已查看") || stage.contains("反馈超时") {
        ("DELIVERED", "已投递")
    } else {
        ("DELIVERED", "沟通中")
    };
    let id = if !read("job_id").is_empty() {
        format!("liepin:{}", read("job_id"))
    } else {
        make_short_sha1_id(
            "liepin",
            &format!("{company}|{title}|{recruiter}|{}", read("conversation_id")),
        )
    };
    let last_msg_at_raw = raw_time_string(it.get("last_msg_at"));
    let list_order = extract_list_order(it);
    with_native_stage(
        json!({"platform":"liepin","external_id":id,"company_name":company,
        "messages":it["messages"],
        "job_title":if title.is_empty() {"猎聘沟通岗位"} else {title},"recruiter_name":recruiter,
        "job_url":if read("job_url").is_empty() {"https://c.liepin.com/job/record/apply"} else {read("job_url")},
        "platform_stage":label,"mapped_status":status,
        "unread_count":it["unread_count"].as_i64().unwrap_or(0),"last_msg":last,"last_sender":sender,
        "hr_replied":sender=="HR","last_msg_at":last_msg_at_raw,"last_msg_at_raw":last_msg_at_raw,
        "list_order":list_order,
        "external_meta":{"source":read("source"),"conversation_id":read("conversation_id"),
            "raw_stage":stage,"applied_at":it["applied_at"]}}),
    )
}

pub fn classify_recruit_email(mail: &Value) -> Option<Value> {
    let subject = mail.get("subject").and_then(|v| v.as_str()).unwrap_or("").trim();
    let sender = mail.get("sender").and_then(|v| v.as_str()).unwrap_or("").trim();
    let snippet = mail.get("snippet").and_then(|v| v.as_str()).unwrap_or("").trim();
    let hay = format!("{sender} {subject} {snippet}");

    let re_signal = Regex::new(r"(?i)面试|笔试|测评|初筛|复试|终面|一面|二面|HR面|\boffer\b|录用|简历|应聘|招聘|职位|岗位|测试|开发|北森|beisen|moka|mokahr|飞书招聘|feishu|牛客|nowcoder|智联|zhaopin|前程无忧|51job|拉勾|boss直聘|猎聘").unwrap();
    let re_noise = Regex::new(r"验证码|登录提醒|账单|信用卡|快递|外卖|促销|会员到期|活动推荐|广告").unwrap();
    let re_dev_ci_noise = Regex::new(r"(?i)notifications@github\.com|github actions|workflow run|run failed:|run succeeded:|\[[^\]]+/[^\]]+\]\s*(?:run |release |pr |issue )|offerrouter").unwrap();

    if re_dev_ci_noise.is_match(&hay) {
        return None;
    }
    if re_noise.is_match(subject) && !re_signal.is_match(subject) {
        return None;
    }
    if !re_signal.is_match(&hay) {
        return None;
    }

    let re_int = Regex::new(r"(?i)面试邀请|邀请面试|面试邀约|邀约面试|约面|安排面试|视频面试|现场面试|面试通知|一面|二面|终面|笔试邀请|在线笔试|在线测评|\boffer\b|录用通知").unwrap();
    let re_rej = Regex::new(r"感谢您的投递|暂不匹配|未能通过|遗憾通知|暂不合适|停止招聘|不予录用|人才库").unwrap();

    let (mapped_status, plat_stage, boss_stage) = if re_int.is_match(&hay) {
        ("INTERVIEW", if hay.contains("笔试") || hay.contains("测评") { "笔试/测评通知" } else { "面试邀约邮件" }, "INTERVIEW")
    } else if re_rej.is_match(&hay) {
        ("REJECTED", "邮件拒信/暂不匹配", "NOT_INTERESTED")
    } else {
        ("REPLIED", "邮件回复", "CHATTING")
    };

    let re_angle = Regex::new(r"<[^>]+>").unwrap();
    let clean_sender = re_angle.replace_all(sender, "").trim().to_string();
    let ext_id = make_short_sha1_id("email163", &format!("{}|{}", sender.to_lowercase(), subject.to_lowercase()));

    let title_short: String = subject.chars().take(60).collect();
    let last_msg_at_raw = raw_time_string(mail.get("date"));
    let list_order = extract_list_order(mail);
    Some(with_native_stage(json!({
        "platform": "email163",
        "messages": mail["messages"],
        "external_id": ext_id,
        "company_name": if clean_sender.is_empty() { "163招聘来信" } else { &clean_sender },
        "job_title": if subject.is_empty() { "官网/ATS 邮件通知" } else { &title_short },
        "recruiter_name": sender.chars().take(50).collect::<String>(),
        "job_url": "https://mail.163.com/",
        "platform_stage": plat_stage,
        "boss_stage": boss_stage,
        "mapped_status": mapped_status,
        "unread_count": if mail.get("unread").and_then(|v| v.as_bool()).unwrap_or(false) { 1 } else { 0 },
        "hr_replied": true,
        "last_msg": format!("[邮件] {}{}", subject, if snippet.is_empty() { String::new() } else { format!(" — {}", snippet.chars().take(100).collect::<String>()) }),
        "last_msg_at": last_msg_at_raw,
        "last_msg_at_raw": last_msg_at_raw,
        "list_order": list_order,
        "last_sender": "HR",
        "external_meta": { "source": "inbox", "sender": sender, "subject": subject },
    })))
}

fn apply_list_time_hint(
    msgs: &mut [Value],
    last_msg: &str,
    last_sender: &str,
    last_msg_at: &str,
    ref_local: DateTime<Local>,
) {
    if last_msg_at.trim().is_empty() {
        return;
    }
    let Some(last) = msgs.last_mut() else {
        return;
    };
    let info = chat_time::message_time_info(last, ref_local);
    if info.precision != TimePrecision::Unknown {
        return;
    }
    let msg_sender = last
        .get("sender")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_uppercase();
    let list_sender = last_sender.trim().to_ascii_uppercase();
    if msg_sender.is_empty() || list_sender.is_empty() || msg_sender != list_sender {
        return;
    }
    let msg_text: String = clean_chat_text_for_display(
        last.get("text").and_then(Value::as_str).unwrap_or(""),
    )
    .chars()
    .filter(|c| !c.is_whitespace())
    .collect();
    let list_text: String = clean_chat_text_for_display(last_msg)
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    let msg_clean = strip_trailing_ellipsis(&msg_text);
    let list_clean = strip_trailing_ellipsis(&list_text);
    if msg_clean.is_empty() || list_clean.is_empty() {
        return;
    }
    if !(msg_clean == list_clean
        || msg_clean.starts_with(list_clean)
        || list_clean.starts_with(msg_clean))
    {
        return;
    }
    let parsed = chat_time::parse_chat_time(last_msg_at, ref_local);
    if parsed.precision == TimePrecision::Unknown {
        return;
    }
    chat_time::apply_parsed_time_fields(last, &parsed, last_msg_at);
}

pub fn reconcile_platform_items(
    db: &Database,
    platform: &str,
    items: &[Value],
    profile_id: &str,
) -> Value {
    reconcile_platform_items_with_mode(db, platform, items, profile_id, "incremental")
}

pub fn reconcile_platform_items_with_mode(
    db: &Database,
    platform: &str,
    items: &[Value],
    profile_id: &str,
    sync_mode: &str,
) -> Value {
    let Ok(ref db) = db.for_profile(profile_id) else {
        return json!({"ok":false,"status":"INVALID_PROFILE"});
    };
    let plat = normalize_platform(platform);
    let sync_ts = now_iso();
    let full_history = sync_mode == "full_history";
    let effective_sync_mode = if full_history {
        "full_history"
    } else {
        "incremental"
    };
    let ref_local = Local::now();
    let today = ref_local.format("%Y-%m-%d").to_string();
    let mut synced_count = 0usize;
    let mut updated_count = 0usize;
    let mut matched_companies: HashSet<String> = HashSet::new();
    let mut matched_job_ids: Vec<i64> = Vec::new();
    let mut updated_job_ids: Vec<i64> = Vec::new();
    let mut new_events: Vec<Value> = Vec::new();
    let existing_logs = db.list_delivery_logs_for_profile(profile_id, 300);

    for (item_idx, item) in items.iter().enumerate() {
        if item["platform"].as_str().is_some_and(|p| p != plat) { continue; }
        let item = &with_native_stage(item.clone());
        let cname = item.get("company_name").and_then(|v| v.as_str()).unwrap_or("").trim();
        let jtitle = item.get("job_title").and_then(|v| v.as_str()).unwrap_or("").trim();
        if cname.is_empty() && jtitle.is_empty() {
            continue;
        }
        let ext_id = item.get("external_id").and_then(|v| v.as_str()).unwrap_or("").trim();
        let mapped_status = item.get("mapped_status").and_then(|v| v.as_str()).unwrap_or("DELIVERED");
        let last_msg = item.get("last_msg").and_then(|v| v.as_str()).unwrap_or("").trim();
        let last_msg_at = raw_time_string(item.get("last_msg_at"));
        let last_sender = item.get("last_sender").and_then(|v| v.as_str()).unwrap_or(if plat == "zhaopin" { "UNKNOWN" } else { "HR" });
        let unread_count = item.get("unread_count").and_then(|v| v.as_i64()).unwrap_or(0);
        let hr_replied = item.get("hr_replied").and_then(|v| v.as_bool()).unwrap_or(false);
        let next_plat_stage = item.get("platform_stage").and_then(|v| v.as_str()).unwrap_or("").trim();
        let next_boss_stage = item.get("boss_stage").and_then(|v| v.as_str()).unwrap_or("").trim();
        let recruiter_name = item.get("recruiter_name").and_then(|v| v.as_str()).unwrap_or("").trim();

        // A real job ID or an unlinked Liepin contact must not fall through to
        // a fuzzy same-company match (which could be a different vacancy).
        let rows = item["messages"].as_array().filter(|a| !a.is_empty());
        let exact = rows.is_some() || plat == "email163" || plat == "liepin"
            || (plat == "boss" && item["thread"].is_object())
            || (plat == "job51" && item["external_meta"]["source"] == "my_apply");
        let existing = if exact && !ext_id.is_empty() {
            db.match_platform_chat_for_profile(&plat, ext_id, "", "", profile_id)
        } else {
            db.match_platform_chat_for_profile(&plat, ext_id, cname, jtitle, profile_id)
        };
        let is_new_record = existing.is_none();

        let mj = if let Some(j) = existing {
            j
        } else {
            let new_job = json!({
                "match_external_id_only": exact && !ext_id.is_empty(),
                "external_id": if ext_id.is_empty() { Value::Null } else { json!(ext_id) },
                "platform": plat,
                "job_title": if jtitle.is_empty() { format!("{}岗位", platform_label(&plat)) } else { jtitle.to_string() },
                "company_name": if cname.is_empty() { platform_label(&plat).to_string() } else { cname.to_string() },
                "normalized_company": normalize_company_name(cname),
                "salary_range": item.get("salary_range").and_then(|v| v.as_str()).unwrap_or(""),
                "city": item.get("city").and_then(|v| v.as_str()).unwrap_or(""),
                "recruiter_name": recruiter_name,
                "job_url": item.get("job_url").and_then(|v| v.as_str()).unwrap_or(""),
                "source_profile_id": profile_id,
                "assigned_profile_id": profile_id,
                "zone": "GREEN",
                "risk_score": 15,
                "recommended_track": "主账号投递",
                "filter_status": "CHAT_ONLY",
                "filter_reason": format!("从 {} 历史记录同步", platform_label(&plat)),
                "status": mapped_status,
                "boss_stage": if plat == "boss" {next_boss_stage} else {""},
                "platform_stage": next_plat_stage,
                "boss_unread_count": unread_count,
                "external_meta": item.get("external_meta").cloned().unwrap_or(json!({})),
                "last_synced_at": sync_ts,
            });
            let Ok((new_id, _)) = db.upsert_job(&new_job) else {
                continue;
            };
            let Some(inserted) = db.get_job_by_id(new_id) else {
                continue;
            };
            inserted
        };

        let job_id = mj.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
        let prev_status = mj.get("status").and_then(|v| v.as_str()).unwrap_or("NEW");
        let prev_stage = mj.get("platform_stage").and_then(|v| v.as_str()).unwrap_or("");
        let prev_unread = mj.get("boss_unread_count").and_then(|v| v.as_i64()).unwrap_or(0);
        let application_only = matches!(item["external_meta"]["source"].as_str(), Some("my_apply" | "apply"))
            && matches!(plat.as_str(), "job51" | "liepin");
        let unread_count = if application_only { prev_unread } else { unread_count };
        let preserve_stage = matches!(plat.as_str(), "job51" | "liepin") &&
            (status_rank(prev_status) > status_rank(mapped_status) ||
             (application_only && !prev_stage.is_empty() && prev_status == mapped_status &&
                (prev_status == "REPLIED" || mj["platform_stage_key"] == "CHATTING")));
        let next_plat_stage = if preserve_stage { prev_stage } else { next_plat_stage };
        let prev_msgs = mj
            .get("chat_messages")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();

        let mut next_msgs = prev_msgs.clone();
        let thread = &item["thread"];
        let detailed = plat == "boss" && thread.is_object();
        let mut incoming = Vec::new();
        let thread_rows = if detailed {
            thread.get("messages").and_then(Value::as_array).filter(|r| !r.is_empty())
        } else {
            None
        };
        if let Some(rows) = thread_rows.or(rows) {
            let normalized_rows: Vec<Value> = rows
                .iter()
                .map(|m| {
                    let mut c = m.clone();
                    chat_time::normalize_message_time(&mut c, ref_local, &sync_ts);
                    c
                })
                .collect();
            incoming = normalized_rows
                .iter()
                .filter(|m| {
                    (m["sender"] == "HR" || m["kind"] == "resume_request")
                        && !prev_msgs
                            .iter()
                            .any(|old| chat_messages_match_at(old, m, ref_local))
                })
                .cloned()
                .collect();
            next_msgs = merge_chat_messages_at(&prev_msgs, rows, ref_local);
        } else if !last_msg.is_empty() {
            let preview = json!({
                "sender": last_sender,
                "text": clean_chat_text_for_display(last_msg),
                "time": last_msg_at,
                "preview": true,
            });
            next_msgs = merge_chat_messages_at(&prev_msgs, &[preview], ref_local);
        }
        apply_list_time_hint(&mut next_msgs, last_msg, last_sender, &last_msg_at, ref_local);
        let list_time_parsed = chat_time::parse_chat_time(&last_msg_at, ref_local);
        let item_historical = list_time_parsed
            .msg_date
            .as_deref()
            .is_some_and(|d| d < today.as_str());

        let status_advance = should_advance_status(prev_status, mapped_status);
        let next_status = if status_advance { mapped_status } else { prev_status };

        let mut patch = Map::new();
        patch.insert("assigned_profile_id".to_string(), json!(profile_id));
        patch.insert("boss_unread_count".to_string(), json!(unread_count));
        patch.insert("last_synced_at".to_string(), json!(sync_ts));
        if status_advance {
            patch.insert("status".to_string(), json!(next_status));
        }
        if next_msgs != prev_msgs {
            patch.insert("chat_messages".to_string(), json!(next_msgs));
        }
        if plat == "boss" && !next_boss_stage.is_empty() {
            patch.insert("boss_stage".to_string(), json!(next_boss_stage));
        }
        let update_native_stage = !preserve_stage && !next_plat_stage.is_empty();
        if update_native_stage {
            patch.insert("platform_stage".to_string(), json!(next_plat_stage));
        }
        // Persist native ordering + conversation-level time metadata in
        // external_meta_json (no schema change needed).
        let mut meta = mj
            .get("external_meta")
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();
        if update_native_stage {
            meta.insert(
                "native_stage".to_string(),
                json!(item
                    .get("platform_stage_key")
                    .and_then(Value::as_str)
                    .unwrap_or("")),
            );
        }
        let list_order_val = item
            .get("list_order")
            .and_then(Value::as_i64)
            .or_else(|| meta.get("list_order").and_then(Value::as_i64))
            .unwrap_or(item_idx as i64);
        let msg_summary = chat_time::summarize_messages_at(&next_msgs, ref_local);
        meta.insert("list_order".to_string(), json!(list_order_val));
        meta.insert("list_order_synced_at".to_string(), json!(sync_ts));
        meta.insert(
            "last_message_at_ms".to_string(),
            msg_summary.msg_ts_ms.map(Value::from).unwrap_or(Value::Null),
        );
        meta.insert(
            "last_message_date".to_string(),
            msg_summary
                .msg_date
                .clone()
                .map(Value::String)
                .unwrap_or(Value::Null),
        );
        meta.insert(
            "last_message_precision".to_string(),
            json!(msg_summary.precision.as_str()),
        );
        meta.insert(
            "last_message_time_raw".to_string(),
            json!(msg_summary.raw),
        );
        patch.insert("external_meta".to_string(), Value::Object(meta));
        if !matches!(db.update_job_fields(job_id,&patch),Ok(Some(_))) {continue;}

        let mj_cname = mj.get("company_name").and_then(|v| v.as_str()).unwrap_or(cname);
        let mj_jtitle = mj.get("job_title").and_then(|v| v.as_str()).unwrap_or(jtitle);
        matched_companies.insert(format!("{mj_cname}·{mj_jtitle}"));
        if job_id > 0 && !matched_job_ids.contains(&job_id) {
            matched_job_ids.push(job_id);
        }
        let changed_this_round = is_new_record
            || next_msgs != prev_msgs
            || status_advance
            || unread_count != prev_unread
            || (!next_plat_stage.is_empty() && next_plat_stage != prev_stage);

        // Account-level messages carry no job association or delivery proof.
        if plat == "nowcoder" && ext_id == NOWCODER_CENTER {
            if changed_this_round {
                updated_job_ids.push(job_id);
            }
            continue;
        }

        let existing_log = existing_logs
            .iter()
            .find(|l| l.get("job_id").and_then(|v| v.as_i64()) == Some(job_id));
        let detail_text = format!(
            "从{}同步：{}{}{}",
            platform_label(&plat),
            if !recruiter_name.is_empty() { recruiter_name } else if !next_plat_stage.is_empty() { next_plat_stage } else { "动态更新" },
            if hr_replied { "（HR已回复）" } else { "" },
            if last_msg.is_empty() { String::new() } else { format!(" · 「{}」", last_msg.chars().take(48).collect::<String>()) }
        );
        if existing_log.is_none() {
            let _ = db.insert_delivery_log(&json!({
                "job_id": job_id,
                "company_name": mj_cname,
                "job_title": mj_jtitle,
                "track_key": "primary",
                "profile_id": profile_id,
                "platform": plat,
                "action": if plat == "boss" { "BOSS_HISTORY_SYNC" } else { "PLATFORM_SYNC" },
                "greeting_text": last_msg,
                "text_sent": next_status != "DRAFT",
                "image_sent": false,
                "image_status": "NONE",
                "status": if next_status == "DRAFT" { "DRAFT" } else { "SENT" },
                "detail": detail_text,
            }));
            synced_count += 1;
            if job_id > 0 && !updated_job_ids.contains(&job_id) {
                updated_job_ids.push(job_id);
            }
        } else {
            updated_count += 1;
            if changed_this_round && job_id > 0 && !updated_job_ids.contains(&job_id) {
                updated_job_ids.push(job_id);
            }
        }

        let mut emit_evt = |event_type: &str, sig: &str, summary: String, historical: bool| {
            // full_history is an archive/backfill pass: never emit active
            // notification events at all.
            if full_history {
                return;
            }
            let dkey = make_dedup_key(&[&plat, &job_id.to_string(), event_type, sig]);
            let mut payload = json!({
                "platform": plat,
                "platform_label": platform_label(&plat),
                "status": next_status,
                "platform_stage": next_plat_stage,
                "platform_stage_key": item["platform_stage_key"],
                "recruiter_name": recruiter_name,
                "unread_count": unread_count,
                "contextComplete": thread["contextComplete"] == true,
                "truncated": thread["contextComplete"] != true,
                "reason": thread["reason"],
                "autoReplyAllowed": false,
                "sync_mode": effective_sync_mode,
            });
            if historical {
                payload["historical"] = json!(true);
            }
            let mut evt = json!({
                "platform": plat,
                "profile_id": profile_id,
                "job_id": job_id,
                "event_type": event_type,
                "dedup_key": dkey,
                "company_name": mj_cname,
                "job_title": mj_jtitle,
                "summary": summary,
                "payload": payload,
            });
            if historical {
                evt["notified"] = json!(true);
            }
            if let Some(id) = db.insert_sync_event_with_id(&evt).unwrap_or(None) {
                evt["id"] = json!(id);
                if !historical {
                    new_events.push(evt);
                }
            }
        };

        if detailed {
            for msg in incoming.iter() {
                let text = msg["text"].as_str().unwrap_or("");
                let msg_date = msg.get("msg_date").and_then(Value::as_str).unwrap_or("");
                let msg_historical = !msg_date.is_empty() && msg_date < today.as_str();
                let msg_sig = if let Some(id) = real_msg_id(msg) {
                    format!("id:{id}")
                } else {
                    let sender = msg
                        .get("sender")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_ascii_uppercase();
                    let prefix: String = chat_norm_cmp_text(msg).chars().take(64).collect();
                    format!("{sender}:{prefix}:{msg_date}")
                };
                let sig = format!("{profile_id}:{ext_id}:{msg_sig}");
                emit_evt(
                    "NEW_REPLY",
                    &sig,
                    format!("【BOSS】{mj_cname} · {mj_jtitle} {}：{}",
                        if msg["kind"] == "resume_request" { "索要简历" } else { "收到新回复" }, text),
                    msg_historical,
                );
            }
            if thread["contextComplete"] != true && incoming.is_empty() && (unread_count > 0 || is_new_record) {
                let sig = format!(
                    "{ext_id}:{}:{}:{}",
                    last_msg.chars().take(40).collect::<String>(),
                    unread_count,
                    thread["reason"]
                );
                emit_evt(
                    "CHECK_HISTORY",
                    &sig,
                    format!("【BOSS】{mj_cname} · {mj_jtitle} 会话未核全，需人工查看。列表预览：{last_msg}"),
                    item_historical,
                );
            }
        }
        if next_status == "INTERVIEW" && (is_new_record || prev_status != "INTERVIEW" || next_plat_stage != prev_stage) {
            emit_evt(
                "INTERVIEW_INVITE",
                &format!("{next_plat_stage}:{}", last_msg.chars().take(40).collect::<String>()),
                format!("【{}】{} · {} 收到面试/笔试进展（{}）", platform_label(&plat), mj_cname, mj_jtitle, next_plat_stage),
                item_historical,
            );
        } else if !detailed && next_msgs.len() > prev_msgs.len() && last_sender == "HR" {
            let list_msg_id = item
                .get("last_msg_id")
                .or_else(|| item.get("msg_id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let sig = if let Some(id) = list_msg_id {
                format!("{profile_id}:{ext_id}:id:{id}")
            } else {
                let prefix: String = clean_chat_text_for_display(last_msg)
                    .chars()
                    .filter(|c| !c.is_whitespace())
                    .take(64)
                    .collect();
                let date = list_time_parsed.msg_date.clone().unwrap_or_default();
                format!(
                    "{profile_id}:{ext_id}:{}:{}:{}",
                    last_sender.to_ascii_uppercase(),
                    prefix,
                    date
                )
            };
            emit_evt(
                "NEW_REPLY",
                &sig,
                format!("【{}】{} · {} 收到新回复：{}", platform_label(&plat), mj_cname, mj_jtitle, last_msg.chars().take(70).collect::<String>()),
                item_historical,
            );
        } else if item["platform_stage_key"]=="INTERESTED" && (is_new_record || next_plat_stage!=prev_stage) {
            emit_evt(
                "HR_CONTACT",
                next_plat_stage,
                format!("【{}】{mj_cname} · {mj_jtitle} HR 有意向",platform_label(&plat)),
                item_historical,
            );
        } else if unread_count > prev_unread || (plat == "zhaopin" && is_new_record && unread_count > 0) {
            emit_evt(
                "UNREAD_INCREASED",
                &format!("{prev_unread}->{unread_count}"),
                format!("【{}】{} 未读消息增加至 {} 条", platform_label(&plat), mj_cname, unread_count),
                item_historical,
            );
        } else if !next_plat_stage.is_empty() && next_plat_stage != prev_stage && !is_new_record {
            emit_evt(
                "STAGE_CHANGE",
                &format!("{prev_stage}->{next_plat_stage}"),
                format!("【{}】{} · {} 进度变更为「{}」", platform_label(&plat), mj_cname, mj_jtitle, next_plat_stage),
                item_historical,
            );
        }
    }

    json!({
        "syncedCount": synced_count,
        "updatedCount": updated_count,
        "matchedCompanies": matched_companies.into_iter().collect::<Vec<_>>(),
        "matchedJobIds": matched_job_ids,
        "updatedJobIds": updated_job_ids,
        "newEvents": new_events,
    })
}

const NOWCODER_CENTER: &str = "nowcoder:message-center";

pub(crate) fn is_message_center(job: &Value) -> bool {
    job["platform"] == "nowcoder" && job["external_id"] == NOWCODER_CENTER
}

pub(crate) fn sync_script(plat: &str) -> Option<&'static str> {
    match plat {
        "boss" => Some(SYNC_BOSS_CHATS_JS),
        "zhaopin" => Some(SYNC_ZHAOPIN_JS),
        "job51" => Some(SYNC_JOB51_JS),
        "nowcoder" => Some(SYNC_NOWCODER_JS),
        "liepin" => Some(SYNC_LIEPIN_JS),
        "email163" => Some(SYNC_EMAIL163_JS),
        _ => None,
    }
}

pub(crate) fn sync_args(
    profile: &str, mode: &str, stored: &Value, request: &Value, hand_off: bool,
) -> Value {
    let last = request.get("lastCursor").filter(|v| !v.is_null()).unwrap_or(stored);
    let cursor = request.get("cursor").filter(|v| !v.is_null())
        .or_else(|| last.get("cursor")).unwrap_or(last);
    json!({
        "profileId": profile,
        "mode": mode,
        "maxItems": if mode == "full_history" { 300 } else { 60 },
        "lastCursor": last,
        "cursor": cursor,
        "targetCompany": request["targetCompany"].as_str().unwrap_or("").trim(),
        "targetJobUrl": request["targetJobUrl"].as_str().unwrap_or("").trim(),
        "handOffOnVerify": hand_off
    })
}

// List/inbox URLs saved for navigation cannot identify a particular job. With
// those placeholders the scripts must search by company, then Rust checks IDs.
pub(crate) fn single_chat_args(job: &Value, profile: &str, stored: &Value, body: &Value) -> Value {
    let mode = match body["syncMode"].as_str().or_else(|| body["mode"].as_str()) {
        Some("incremental") => "incremental",
        _ => "full_history",
    };
    let mut args = sync_args(profile, mode, stored, body, true);
    let url = job["job_url"].as_str().unwrap_or("").trim();
    let detail = match url.split(['?', '#']).next().unwrap_or("").trim_end_matches('/') {
        "https://www.zhipin.com/web/geek/chat" | "https://i.zhaopin.com/im"
        | "https://we.51job.com/pc/my/chat" | "https://i.51job.com/userset/my_apply.php"
        | "https://c.liepin.com/job/record/apply" | "https://www.nowcoder.com/jobs/mine/deliver"
        | "https://mail.163.com" => "",
        _ => url,
    };
    args["targetCompany"] = job["company_name"].clone();
    args["targetJobUrl"] = json!(detail);
    args["targetJobTitle"] = job["job_title"].clone();
    args["targetExternalId"] = job["external_id"].clone();
    if is_message_center(job) {
        // The script only reads the account message center on untargeted runs.
        args["targetCompany"] = json!("");
        args["targetJobUrl"] = json!("");
    }
    args
}

fn sync_rows<'a>(platform: &str, result: &'a Value) -> &'a [Value] {
    let key = match platform {
        "boss" => "chats",
        "email163" => "inbox",
        _ => "items",
    };
    result[key].as_array().map(Vec::as_slice).unwrap_or_default()
}

fn normalize_row(platform: &str, row: &Value) -> Option<Value> {
    Some(match platform {
        "boss" => normalize_boss_chat_item(row),
        "zhaopin" => normalize_zhaopin_item(row),
        "job51" => normalize_job51_item(row),
        "nowcoder" => normalize_nowcoder_item(row),
        "liepin" => normalize_liepin_item(row),
        "email163" => return classify_recruit_email(row),
        _ => return None,
    })
}

fn mail_preview(item: &Value) -> Value {
    json!({"sender":"HR", "text":item["last_msg"], "time":item["last_msg_at"]})
}

pub(crate) fn single_chat_messages(job: &Value, result: &Value) -> (Vec<Value>, bool) {
    let platform = job["platform"].as_str().unwrap_or("");
    let target = job["external_id"].as_str().unwrap_or("");
    if is_message_center(job) {
        let rows = result["messages"].as_array().cloned().unwrap_or_default();
        return (rows, false);
    }
    let target_id = target.strip_prefix(&format!("{platform}:")).unwrap_or(target);
    let mut messages = Vec::new();
    let mut complete = result["contextComplete"] != false;
    for row in sync_rows(platform, result) {
        let Some(item) = normalize_row(platform, row) else { continue };
        let id = item["external_id"].as_str().unwrap_or("");
        let raw_id = id.strip_prefix(&format!("{platform}:")).unwrap_or(id);
        let matched = if !target_id.is_empty() && !raw_id.is_empty() {
            target_id == raw_id
        } else {
            item["company_name"] == job["company_name"] && item["job_title"] == job["job_title"]
                && job["company_name"].as_str().is_some_and(|s| !s.is_empty())
                && job["job_title"].as_str().is_some_and(|s| !s.is_empty())
        };
        if !matched { continue; }
        let thread = if row["thread"].is_object() { &row["thread"] } else { row };
        if let Some(rows) = thread["messages"].as_array().filter(|a| !a.is_empty()) {
            messages.extend_from_slice(rows);
            complete &= thread["contextComplete"] != false && thread["historyComplete"] != false;
        } else if platform == "email163" {
            messages.push(mail_preview(&item));
            complete = false; // The inbox exposes summaries only.
        }
    }
    // Nowcoder's message center is account-wide, never a specific job thread.
    if platform != "nowcoder" && sync_rows(platform, result).is_empty() {
        let thread = if result["thread"].is_object() { &result["thread"] } else { result };
        if let Some(rows) = thread["messages"].as_array() {
            messages.extend_from_slice(rows);
            complete &= thread["contextComplete"] != false;
        }
    }
    complete &= !messages.is_empty();
    (messages, complete)
}

pub async fn sync_platforms<F>(
    db: &Database,
    slots: &SlotManager,
    platforms: &[String],
    mode: &str,
    profile_id_opt: Option<&str>,
    skip_broken: bool,
    on_log: F,
) -> Value
where
    F: FnMut(&str),
{
    sync_platforms_with_mode(
        db,
        slots,
        platforms,
        mode,
        "incremental",
        profile_id_opt,
        skip_broken,
        on_log,
    )
    .await
}

pub async fn sync_platforms_with_mode<F>(
    db: &Database,
    slots: &SlotManager,
    platforms: &[String],
    mode: &str,
    sync_mode: &str,
    profile_id_opt: Option<&str>,
    skip_broken: bool,
    on_log: F,
) -> Value
where
    F: FnMut(&str),
{
    sync_platforms_for_request(db, slots, platforms, mode, sync_mode, profile_id_opt,
        skip_broken, &Value::Null, on_log).await
}

pub(crate) async fn sync_platforms_for_request<F>(
    db: &Database,
    slots: &SlotManager,
    platforms: &[String],
    mode: &str,
    sync_mode: &str,
    profile_id_opt: Option<&str>,
    skip_broken: bool,
    request: &Value,
    mut on_log: F,
) -> Value
where
    F: FnMut(&str),
{
    let active_profile = profile_id_opt.map(String::from).unwrap_or_else(|| db.active_profile_id());
    let Ok(ref db) = db.for_profile(&active_profile) else {
        return json!({"ok":false,"status":"INVALID_PROFILE"});
    };
    let settings = db.get_settings();
    let custom_bin = settings.get("ego_browser_path").map(|s| s.as_str()).unwrap_or("");
    let sync_mode = if sync_mode == "full_history" {
        "full_history"
    } else {
        "incremental"
    };
    let hand_off_on_verify = mode != "scheduled";
    let kind = if mode == "scheduled" { "PATROL" } else { "INTERACTIVE" };
    let target_list: Vec<String> = if platforms.is_empty() {
        PLATFORM_DEFS.iter().map(|d| d.platform.to_string()).collect()
    } else {
        platforms.iter().map(|p| normalize_platform(p)).collect()
    };

    let states = db.get_platform_sync_states_for_profile(&active_profile);
    let mut platform_results = Map::new();
    let mut skipped_broken: Vec<Value> = Vec::new();


    struct PlatformSyncJob {
        plat: String,
        prof: String,
        scope: String,
        label: String,
        script: &'static str,
        args: Value,
    }

    let mut pending_jobs: Vec<PlatformSyncJob> = Vec::new();
    for plat in target_list {
        let state_row = states
            .iter()
            .find(|s| s.get("platform").and_then(|v| v.as_str()) == Some(&plat));
        let breaker_active = state_row
            .and_then(|s| s.get("breaker_active"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        if state_row.is_some_and(|s| s["enabled"] == false) {
            platform_results.insert(plat.clone(), json!({"status":"DISABLED"}));
            continue;
        }
        if skip_broken && breaker_active {
            let reason = state_row
                .and_then(|s| s.get("breaker_reason"))
                .and_then(|v| v.as_str())
                .unwrap_or("今日已触发安全验证");
            skipped_broken.push(json!({ "platform": plat, "reason": reason }));
            platform_results.insert(
                plat.clone(),
                json!({ "status": "SKIPPED_BROKEN", "message": reason }),
            );
            continue;
        }

        let prof = state_row
            .and_then(|s| s.get("profile_id"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(&active_profile)
            .to_string();
        let last_cursor = state_row
            .and_then(|s| s.get("last_cursor"))
            .cloned()
            .unwrap_or_else(|| json!({}));
        let Some(script) = sync_script(&plat) else { continue };
        let mut args = sync_args(&prof, sync_mode, &last_cursor, request, hand_off_on_verify);
        if plat == "nowcoder" {
            args["deliverUrl"] = json!(settings.get("nowcoder_deliver_url").map(String::as_str)
                .unwrap_or("https://www.nowcoder.com/jobs/mine/deliver"));
        }

        // Keep Boss bound to the account scope (serial with Boss patrol/deliver), while allowing
        // independent platforms to run concurrently under SlotManager's global Semaphore(2).
        let scope = if plat == "boss" {
            prof.clone()
        } else {
            format!("{plat}:{prof}")
        };
        let label = format!("只读同步 {}", platform_label(&plat));
        pending_jobs.push(PlatformSyncJob {
            plat,
            prof,
            scope,
            label,
            script,
            args,
        });
    }

    let (log_tx, mut log_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    let work_fut = async {
        let futs = pending_jobs.into_iter().map(|job| {
            let tx = log_tx.clone();
            async move {
                let _ = tx.send(format!("正在同步【{}】...", platform_label(&job.plat)));
                let sync_start = now_iso();
                let run_res = run_ego_script_in_slot(
                    slots,
                    &job.scope,
                    &job.label,
                    kind,
                    custom_bin,
                    job.script,
                    job.args,
                    75,
                    |l| {
                        let _ = tx.send(l.to_string());
                    },
                )
                .await;

                let (parsed, aborted) = match run_res {
                    Ok((_combined, _, true)) => (Err("任务已取消".to_string()), true),
                    Ok((_, true, false)) => (Err("同步超时".into()),false),
                    Ok((combined, false, false)) => (parse_marked_json(&combined), false),
                    Err(e) => (Err(e), false),
                };
                (job.plat, job.prof, sync_start, parsed, aborted)
            }
        });
        let outcomes = futures_util::future::join_all(futs).await;
        drop(log_tx);
        outcomes
    };
    let drain_fut = async {
        while let Some(line) = log_rx.recv().await {
            on_log(&line);
        }
    };
    let (outcomes, ()) = futures_util::join!(work_fut, drain_fut);

    apply_sync_results_with_mode(db, mode, sync_mode, platform_results, skipped_broken, outcomes)
}

type SyncOutcome=(String,String,String,Result<Value,String>,bool);

fn apply_sync_results(db:&Database,mode:&str,platform_results:Map<String,Value>,skipped_broken:Vec<Value>,outcomes:Vec<SyncOutcome>)->Value {
    apply_sync_results_with_mode(db, mode, "incremental", platform_results, skipped_broken, outcomes)
}

fn apply_sync_results_with_mode(
    db: &Database,
    mode: &str,
    sync_mode: &str,
    mut platform_results: Map<String, Value>,
    skipped_broken: Vec<Value>,
    outcomes: Vec<SyncOutcome>,
) -> Value {
    let today=crate::db::today_date_str();
    let mut all_new_events: Vec<Value> = Vec::new();
    let mut all_updated_job_ids: Vec<i64> = Vec::new();
    for (plat, prof, sync_start, parsed, aborted) in outcomes {
        if aborted {
            platform_results.insert(
                plat.clone(),
                json!({ "status": "ABORTED", "message": "同步已取消" }),
            );
            continue;
        }
        match parsed {
            Ok(res) => {
                let status = res.get("status").and_then(|v| v.as_str()).unwrap_or("ERROR");
                // A page that is merely not ready (still loading, or the browser was busy) is not
                // an auth failure: skip this round without tripping the daily breaker.
                if classify_sync_status(status) == "SKIP" {
                    let msg = res
                        .get("message")
                        .and_then(|v| v.as_str())
                        .unwrap_or("页面未就绪，本轮跳过");
                    let _ = db.update_platform_sync_state_for(
                        &prof,
                        &plat,
                        &json!({ "status": status, "last_sync_at": sync_start, "last_summary": { "skipped": msg } }),
                    );
                    platform_results.insert(plat.clone(), json!({ "status": status, "message": msg }));
                    continue;
                }
                if classify_sync_status(status) == "BREAKER" {
                    let msg = res
                        .get("message")
                        .and_then(|v| v.as_str())
                        .unwrap_or("需要登录或安全验证");
                    let _ = db.update_platform_sync_state_for(
                        &prof,
                        &plat,
                        &json!({
                            "status": status,
                            "breaker_date": today,
                            "breaker_reason": msg,
                            "last_sync_at": sync_start,
                        }),
                    );
                    // Record the trip once per platform/day/status, matching the Node engine.
                    let mut brk_evt = json!({
                        "platform": plat,
                        "profile_id": prof,
                        "job_id": Value::Null,
                        "event_type": "BREAKER_TRIPPED",
                        "dedup_key": format!("breaker:{plat}:{today}:{status}"),
                        "company_name": platform_label(&plat),
                        "job_title": if status == "AUTH_EXPIRED" { "登录态失效" } else { "安全验证触发" },
                        "summary": format!("【{}】{}（已单平台熔断，不影响其他平台）", platform_label(&plat), msg),
                        "payload": {
                            "platform": plat,
                            "status": status,
                            "url": res.get("url").cloned().unwrap_or(json!("")),
                            "taskSpaceId": res.get("taskSpaceId").cloned().unwrap_or(Value::Null),
                        }
                    });
                    if let Some(id) = db.insert_sync_event_with_id(&brk_evt).unwrap_or(None) {
                        brk_evt["id"]=json!(id);
                        all_new_events.push(brk_evt);
                    }
                    platform_results.insert(
                        plat.clone(),
                        json!({
                            "status": status,
                            "message": msg,
                            "taskSpaceId": res.get("taskSpaceId").cloned().unwrap_or(Value::Null),
                            "url": res.get("url").cloned().unwrap_or(json!("")),
                        }),
                    );
                    continue;
                }
                if status != "OK" {
                    let msg = res.get("message").and_then(|v| v.as_str()).unwrap_or("同步失败");
                    let _ = db.update_platform_sync_state_for(
                        &prof,
                        &plat,
                        &json!({ "status": "ERROR", "last_sync_at": sync_start, "last_summary": { "error": msg } }),
                    );
                    platform_results.insert(plat.clone(), json!({ "status": "ERROR", "message": msg }));
                    continue;
                }

                let mut normalized_items: Vec<Value> = sync_rows(&plat, &res)
                    .iter()
                    .enumerate()
                    .filter_map(|(idx, row)| {
                        normalize_row(&plat, row).map(|mut item| {
                            let has_order = item
                                .get("list_order")
                                .and_then(Value::as_i64)
                                .is_some();
                            if !has_order {
                                item["list_order"] = json!(idx as i64);
                            }
                            item
                        })
                    })
                    .collect();
                if plat == "nowcoder" && res["messages"].as_array().is_some_and(|a| !a.is_empty()) {
                    normalized_items.push(json!({
                        "platform":"nowcoder", "external_id":NOWCODER_CENTER,
                        "company_name":"牛客消息中心", "job_title":"未关联岗位的站内消息",
                        "mapped_status":"NEW", "messages":res["messages"],
                        "list_order": normalized_items.len() as i64,
                        "external_meta":{"source":"message_center"}
                    }));
                }

                let rec = reconcile_platform_items_with_mode(
                    db,
                    &plat,
                    &normalized_items,
                    &prof,
                    sync_mode,
                );
                if let Some(evts) = rec.get("newEvents").and_then(|v| v.as_array()) {
                    all_new_events.extend(evts.clone());
                }
                if let Some(ids) = rec.get("updatedJobIds").and_then(|v| v.as_array()) {
                    for idv in ids {
                        if let Some(jid) = idv.as_i64() {
                            if !all_updated_job_ids.contains(&jid) {
                                all_updated_job_ids.push(jid);
                            }
                        }
                    }
                }

                let fetched = normalized_items.len();
                let synced = rec.get("syncedCount").and_then(|v| v.as_u64()).unwrap_or(0);
                let updated = rec.get("updatedCount").and_then(|v| v.as_u64()).unwrap_or(0);
                let new_ev_cnt = rec
                    .get("newEvents")
                    .and_then(|v| v.as_array())
                    .map(|a| a.len())
                    .unwrap_or(0);

                let prev_cursor = db
                    .get_platform_sync_states_for_profile(&prof)
                    .into_iter()
                    .find(|s| s.get("platform").and_then(Value::as_str) == Some(plat.as_str()))
                    .and_then(|s| s.get("last_cursor").cloned())
                    .unwrap_or_else(|| json!({}));
                let last_cursor = merge_cursor_state(&prev_cursor, &res);

                if let Err(message) = db.update_platform_sync_state_for(
                    &prof,
                    &plat,
                    &json!({
                        "status": "OK",
                        "breaker_date": "",
                        "breaker_reason": "",
                        "last_sync_at": sync_start,
                        "last_ok_at": now_iso(),
                        "last_cursor": last_cursor,
                        "last_summary": { "fetched": fetched, "syncedCount": synced, "updatedCount": updated, "newEventsCount": new_ev_cnt,
                            "message":res["message"],"warnings":res["warnings"],"applyCount":res["applyCount"],"chatCount":res["chatCount"] }
                    }),
                ) {
                    platform_results.insert(plat.clone(), json!({"status":"ERROR","message":message}));
                    continue;
                }

                platform_results.insert(
                    plat.clone(),
                    json!({
                        "status": "OK",
                        "fetched": fetched,
                        "message":res["message"],"warnings":res["warnings"],
                        "applyCount":res["applyCount"],"chatCount":res["chatCount"],
                        "syncedCount": synced,
                        "updatedCount": updated,
                        "new_events": new_ev_cnt,
                        "last_cursor": last_cursor,
                    }),
                );
            }
            Err(e) => {
                let _ = db.update_platform_sync_state_for(
                    &prof,
                    &plat,
                    &json!({ "status": "ERROR", "last_sync_at": sync_start, "last_summary": { "error": e.clone() } }),
                );
                platform_results.insert(plat.clone(), json!({ "status": "ERROR", "message": e }));
            }
        }
    }

    json!({
        "ok": true,
        "mode": mode,
        "changed": !all_new_events.is_empty(),
        "new_events": all_new_events,
        "updated_job_ids": all_updated_job_ids,
        "skipped_broken": skipped_broken,
        "platform_results": platform_results,
        "platforms_status": db.get_platform_sync_states(),
    })
}


#[cfg(test)]
mod v2_tests {
    use super::*;

    #[test]
    fn message_center_and_inbox_summaries_are_profile_scoped_and_idempotent() {
        let dir = std::env::temp_dir().join(format!("or-inbox-{}", rand::random::<u64>()));
        let db = Database::open_in_dir(&dir).unwrap();
        let job = json!({"job_id":"321","company_name":"星河智造","job_title":"测试开发工程师"});
        for time in ["09:00", "10:00", "10:00"] {
            let nc = json!({"status":"OK","mode":"incremental","messageCenter":{"available":true},
                "items":[job],"messages":[{"sender":"HR","text":"未关联消息","time":time}],
                "cursor":{"offset":2},"hasMore":false,"historyComplete":false});
            let mail = json!({"status":"OK","mode":"full_history","inbox":[
                {"sender":"星河智造","subject":"测试开发工程师","snippet":"请查收","date":time},
                {"sender":"其他","subject":"账单","date":time}
            ],"cursor":{"page":3},"hasMore":true,"historyComplete":false});
            let outcomes = [("nowcoder",nc),("email163",mail)].into_iter().map(|(p, result)|
                (p.into(),"Profile 1".into(),now_iso(),Ok(result),false)).collect();
            let r = apply_sync_results(&db,"scheduled",Map::new(),vec![],outcomes);
            let cursor = &r["platform_results"]["nowcoder"]["last_cursor"];
            assert_eq!(cursor["hasMore"],false);
            assert_eq!(cursor["historyComplete"],false);
            assert_eq!(r["platform_results"]["email163"]["fetched"],1);
        }
        drop(db);
        let db = Database::open_in_dir(&dir).unwrap();
        let center = db.match_platform_chat("nowcoder",NOWCODER_CENTER,"","").unwrap();
        assert_eq!(center["filter_status"],"CHAT_ONLY");
        assert_eq!(db.get_funnel_stats(None)["A"]["total"],2);
        assert_eq!(center["chat_messages"].as_array().unwrap().len(),2);
        assert_eq!(db.match_platform_chat("nowcoder","nowcoder:321","","").unwrap()["chat_messages"], json!([]));
        assert!(db.list_delivery_logs_for_profile("Profile 1",100).iter().all(|l|l["job_id"] != center["id"]));
        assert!(db.match_platform_chat_for_profile("nowcoder",NOWCODER_CENTER,"","","Profile 2").is_none());
        let mail = db.get_jobs_for_state().into_iter().find(|j|j["platform"]=="email163").unwrap();
        assert_eq!(mail["chat_messages"].as_array().unwrap().len(),2);
        assert_eq!(mail["chat_messages"][1]["time"],"10:00");
        let cursor = db.get_platform_sync_states().into_iter().find(|s|s["platform"]=="email163").unwrap();
        assert_eq!(cursor["last_cursor"]["cursor"]["page"],3);
        assert_eq!(cursor["last_cursor"]["hasMore"],true);
        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn application_only_keeps_conversation_and_clears_stale_breaker() {
        let dir = std::env::temp_dir().join(format!("or-partial-{}", rand::random::<u64>()));
        let db = Database::open_in_dir(&dir).unwrap();
        db.update_platform_sync_state("job51",&json!({"status":"ERROR","breaker_date":"2026-12-22","breaker_reason":"old"})).unwrap();
        let chat = normalize_job51_item(&json!({"source":"chat","job_id":"12345678","company_name":"虚构甲",
            "job_title":"工程师","last_msg":"你好","unread_count":2,"stage_text":"HR回复"}));
        reconcile_platform_items(&db,"job51",&[chat],"Profile 1");
        let row = || db.match_platform_chat("job51","job51:12345678","","").unwrap();
        let before = row();
        assert_eq!(before["status"],"REPLIED");
        let item = json!({"source":"my_apply","job_id":"12345678","company_name":"虚构甲","job_title":"工程师","stage_text":"已申请"});
        let result = apply_sync_results(&db,"scheduled",Map::new(),vec![],vec![("job51".into(),"Profile 1".into(),now_iso(),
            Ok(json!({"status":"OK","items":[item],"warnings":["聊天页未就绪"],"applyCount":1,"chatCount":null})),false)]);
        let after = row();
        for key in ["status","platform_stage","platform_stage_key","boss_unread_count","chat_messages"] {
            assert_eq!(after[key],before[key],"{key}");
        }
        assert_eq!(after["boss_unread_count"],2);
        assert_eq!(result["new_events"],json!([]));
        let sync = db.get_platform_sync_states().into_iter().find(|s|s["platform"]=="job51").unwrap();
        assert_eq!(sync["status"],"OK");
        assert_eq!(sync["breaker_active"],false);
        assert_eq!(sync["breaker_date"],"");
        assert!(!sync["last_ok_at"].as_str().unwrap().is_empty());
        assert_eq!(sync["last_summary"]["warnings"][0],"聊天页未就绪");
        let second = normalize_job51_item(&json!({"source":"my_apply","company_name":"虚构甲",
            "job_title":"工程师","job_id":"23456789","stage_text":"已申请"}));
        reconcile_platform_items(&db,"job51",&[second],"Profile 1");
        let other = db.match_platform_chat("job51","job51:23456789","","").unwrap();
        assert_ne!(row()["id"],other["id"]);
        assert_eq!(row()["boss_unread_count"],2);
        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn application_native_stages_and_job_urls() {
        for (label,key) in [("已查阅","VIEWED"),("感兴趣","INTERESTED"),("邀面试","INTERVIEW"),("已申请","APPLIED")] {
            assert_eq!(normalize_job51_item(&json!({"stage_text":label}))["platform_stage_key"],key);
        }
        for (label,key) in [("已查看","APPLIED"),("已投递","APPLIED"),("暂不合适","REJECTED"),
            ("停止招聘","REJECTED"),("面试邀约","INTERVIEW"),("反馈超时","APPLIED")] {
            let url = "https://www.liepin.com/job/12345678.shtml";
            let item = normalize_liepin_item(&json!({"stage_text":label,"job_id":"12345678","job_url":url}));
            assert_eq!(item["platform_stage_key"],key);
            assert_eq!(item["external_id"],"liepin:12345678");
            assert_eq!(item["job_url"],url);
            assert_eq!(item["external_meta"]["raw_stage"],label);
        }
    }
    #[test]
    fn migration_registry_and_sync_isolation() {
        let dir = std::env::temp_dir().join(format!("or-v2-sync-{}", rand::random::<u64>()));
        let db = Database::open_in_dir(&dir).unwrap();
        assert_eq!(db.get_setting("job_profile_preset").as_deref(), Some("general"));
        assert_eq!(db.get_setting("expected_cities").as_deref(), Some("[]"));
        db.set_setting("reply_sync_interval_min", "15").unwrap();
        let file = db.db_path.clone();
        drop(db);
        rusqlite::Connection::open(file)
            .unwrap()
            .execute("DELETE FROM platform_sync_state WHERE platform='liepin'", [])
            .unwrap();
        let db = Database::open_in_dir(&dir).unwrap();
        assert_eq!(db.get_setting("reply_sync_interval_min").as_deref(), Some("15"));
        assert_eq!(crate::reply_sync_targets(&db).len(), 6);
        let meta = platform_native_meta();
        let expected = [
            (
                "all",
                "ALL PENDING_REPLY UNREAD CHATTING INTERVIEW EXCHANGED REJECTED DRAFT",
            ),
            (
                "boss",
                "ALL NEW_GREET CHATTING EXCHANGED INTERVIEW NOT_INTERESTED UNREAD",
            ),
            (
                "zhaopin",
                "ALL APPLIED VIEWED INTERESTED CHATTING INTERVIEW REJECTED",
            ),
            (
                "job51",
                "ALL APPLIED VIEWED INTERESTED CHATTING INTERVIEW REJECTED",
            ),
            (
                "nowcoder",
                "ALL APPLIED SCREENING PASSED_SCREEN WRITTEN_TEST INTERVIEW OFFER REJECTED",
            ),
            ("liepin", "ALL APPLIED CHATTING REPLIED INTERVIEW REJECTED"),
            ("email163", "ALL REPLIED WRITTEN_TEST INTERVIEW REJECTED"),
            ("official", "ALL NEW APPLIED INTERVIEW REJECTED"),
        ];
        assert_eq!(meta.as_array().unwrap().len(), expected.len());
        for (p, keys) in expected {
            let def = meta
                .as_array()
                .unwrap()
                .iter()
                .find(|d| d["platform"] == p)
                .unwrap();
            let stages = def["stages"].as_array().unwrap();
            assert_eq!(
                stages
                    .iter()
                    .map(|s| s["key"].as_str().unwrap())
                    .collect::<Vec<_>>()
                    .join(" "),
                keys
            );
            for s in stages {
                assert!(["label", "tone", "desc"]
                    .iter()
                    .all(|k| s[k].as_str().is_some_and(|v| !v.is_empty())));
            }
        }
        let (boss,_)=db.upsert_job(&json!({"platform":"boss","external_id":"abc","company_name":"虚构江海","job_title":"产品经理"})).unwrap();
        let item = json!({"company_name":"虚构江海","job_title":"产品经理","job_id":"88","last_sender":"HR","last_msg":"有空聊聊吗"});
        let apply = || {
            apply_sync_results(
                &db,
                "scheduled",
                Map::new(),
                vec![],
                vec![
                    (
                        "zhaopin".into(),
                        "Profile 1".into(),
                        now_iso(),
                        Ok(json!({"status":"AUTH_EXPIRED"})),
                        false,
                    ),
                    (
                        "job51".into(),
                        "Profile 1".into(),
                        now_iso(),
                        Ok(json!({"status":"NOT_READY"})),
                        false,
                    ),
                    (
                        "liepin".into(),
                        "Profile 1".into(),
                        now_iso(),
                        Ok(json!({"status":"OK","items":[item]})),
                        false,
                    ),
                ],
            )
        };
        let result = apply();
        assert_eq!(result["platform_results"]["liepin"]["status"], "OK");
        assert_eq!(result["new_events"].as_array().unwrap().len(), 2);
        assert!(result["new_events"]
            .as_array()
            .unwrap()
            .iter()
            .all(|v| v["id"].is_number()));
        assert_eq!(apply()["new_events"], json!([]));
        assert!(!crate::reply_sync_targets(&db).contains(&"zhaopin".into()));
        assert!(crate::reply_sync_targets(&db).contains(&"job51".into()));
        let id = result["updated_job_ids"][0].as_i64().unwrap();
        assert_ne!(id, boss);
        let row = db.get_job_by_id(id).unwrap();
        assert_eq!(row["platform_stage_key"], "REPLIED");
        assert_eq!(row["platform_stage"], "猎头/HR回复");
        assert_eq!(db.get_job_by_id(boss).unwrap()["platform_stage"], "");
        let next = normalize_liepin_item(
            &json!({"company_name":"虚构江海","job_title":"产品经理","job_id":"88","stage_text":"面试推荐"}),
        );
        reconcile_platform_items(&db, "liepin", &[next], "Profile 1");
        assert_eq!(
            db.get_job_by_id(id).unwrap()["external_meta"]["native_stage"],
            "INTERVIEW"
        );
        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }
}


#[cfg(test)]
mod chat_merge_acceptance_tests {
    use super::*;

    #[test]
    fn same_text_at_different_times_is_preserved_but_true_dup_removed() {
        let existing = vec![
            json!({"id":"m1","sender":"HR","time":"09:00","text":"好的"}),
        ];
        let incoming = vec![
            json!({"id":"m1","sender":"HR","time":"09:00","text":"好的"}),
            json!({"id":"m2","sender":"HR","time":"09:05","text":"好的"}),
            json!({"id":"m3","sender":"HR","time":"09:05","text":"好的"}),
        ];
        let merged = merge_chat_messages(&existing, &incoming);
        assert_eq!(merged.len(), 2, "{merged:?}");
        assert_eq!(merged[1]["id"], "m2");
    }

    #[test]
    fn periodic_legacy_cycle_and_preview_noise_collapse() {
        let a = json!({"sender":"HR","time":"最新","text":"在吗"});
        let b = json!({"sender":"HR","time":"最新","text":"岗位在急招"});
        let c = json!({"sender":"HR","time":"最新","text":"方便发简历吗"});
        let mut dirty = Vec::new();
        for _ in 0..20 { dirty.extend([a.clone(), b.clone(), c.clone()]); }
        let merged = merge_chat_messages(&dirty, &[]);
        assert_eq!(merged.len(), 3, "{merged:?}");
        // Preview bubble with dirty time prefix merges with clean bubble instead of appending.
        let clean_prev = vec![json!({"sender":"HR","time":"10:00","text":"你好啊"})];
        let merged2 = merge_chat_messages(&clean_prev, &[json!({"sender":"HR","time":"最新","text":"昨天 14:36\n你好啊\n已读"})]);
        assert_eq!(merged2.len(), 1, "{merged2:?}");
        assert_eq!(merged2[0]["text"], "你好啊");
    }

    #[test]
    fn overlap_stitch_handles_both_scroll_directions_and_unknown_time_upgrade() {
        let e1 = vec![json!({"sender":"ME","time":"10:00","text":"1"}), json!({"sender":"HR","time":"10:01","text":"2"})];
        let i1 = vec![json!({"sender":"HR","time":"09:59","text":"0"}), json!({"sender":"ME","time":"10:00","text":"1"})];
        assert_eq!(merge_chat_messages(&e1, &i1).len(), 3);
        let i2 = vec![json!({"sender":"HR","time":"10:01","text":"2"}), json!({"sender":"ME","time":"10:02","text":"3"})];
        assert_eq!(merge_chat_messages(&e1, &i2).len(), 3);
        // Unknown-time preview replaced in place by concrete-time bubble.
        let prev = vec![json!({"sender":"HR","time":"最新","text":"新回复","preview":true})];
        let inc = vec![json!({"id":"m9","sender":"HR","time":"1798427000000","text":"新回复","preview":false})];
        let m = merge_chat_messages(&prev, &inc);
        assert_eq!(m.len(), 1);
        assert_eq!(m[0]["time"], "1798427000000");
        assert_eq!(m[0]["preview"], false);
    }
}
