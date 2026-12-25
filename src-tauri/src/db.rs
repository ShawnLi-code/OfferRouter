use chrono::{Local, SecondsFormat, Utc};
use regex::Regex;
use rusqlite::{params, types::Value as SqlValue, Connection, OptionalExtension};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use crate::matcher::is_voice_outbound_job;

#[path = "protected_settings.rs"]
mod protected_settings;

pub const DEFAULT_DAILY_LIMIT: i64 = 150;
pub const DEFAULT_PROFILE_ID: &str = "Profile 1";

pub const DEFAULT_FOLLOWUP_PROMPT: &str = "\
你正在帮求职者在招聘平台上回复 HR 或技术面试官。请严格遵守以下原则：\n\
1. 说人话、像真人在招聘平台或微信上打字聊天：语气自然平和、口语化、每条 35～95 字；严禁书面总结腔和套话（不要写“独立负责…落地”“统筹…生态”“闭环赋能”“三言两语聊不细”等 AI 味表达），禁止使用 • 列表符号或省略号截断。\n\
2. 严格基于候选人【真实简历】回复，严禁硬往不相关的经历上靠：\n\
   - 对方问到的方向如果简历里有真实做过，挑最贴合的 1 件事/工具用大白话讲清楚具体做了啥、做了多久，不夸大年限或职责；\n\
   - 如果对方问的技术栈或业务经验在简历里很少或没写，必须坦诚说自己这块做得少、平时主要负责哪块，再顺带提一句思路相通可快速上手，并反问岗位日常工作占比，绝对不能硬吹“这块实战很多”。\n\
3. 看懂对话上下文：如果最后一条已经是求职者自己发出的回复或图片简历，不要再重复回答上一个问题，改为提醒先等对方看消息，仅提供 3 条轻量跟进或确认岗位细节的备选。\n\
4. 输出 3 套不同角度的回复：方案1 直奔主题对标真实经历；方案2 补充细节或反问确认岗位实际情况；方案3 简短口语版（30～55字）。";

pub struct PlatformDef {
    pub platform: &'static str,
    pub label: &'static str,
    pub short_label: &'static str,
}

pub const PLATFORM_DEFS: &[PlatformDef] = &[
    PlatformDef {
        platform: "boss",
        label: "Boss直聘",
        short_label: "Boss",
    },
    PlatformDef {
        platform: "zhaopin",
        label: "智联招聘",
        short_label: "智联",
    },
    PlatformDef {
        platform: "job51",
        label: "前程无忧 51job",
        short_label: "51job",
    },
    PlatformDef {
        platform: "nowcoder",
        label: "牛客网",
        short_label: "牛客",
    },
    PlatformDef {
        platform: "email163",
        label: "163邮箱 / ATS",
        short_label: "163邮箱",
    },
];

pub fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub fn is_timestamp_fresh(timestamp: &str, max_age_secs: i64) -> bool {
    let Ok(ts) = chrono::DateTime::parse_from_rfc3339(timestamp.trim()) else {
        return false;
    };
    let age = Utc::now().signed_duration_since(ts.with_timezone(&Utc));
    age.num_seconds() >= 0 && age.num_seconds() <= max_age_secs
}

pub fn today_date_str() -> String {
    Local::now().format("%Y-%m-%d").to_string()
}

pub fn sanitize_mojibake_query(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "未知来源".to_string();
    }
    if !trimmed.contains('\u{FFFD}') && !trimmed.contains('Ö') && !trimmed.contains('ò') {
        return trimmed.to_string();
    }
    let low = trimmed.to_lowercase();
    if low.starts_with("python") {
        return "Python自动化测试".to_string();
    }
    if low.starts_with("ai") {
        if trimmed.contains('Ӧ') || trimmed.contains('ò') || trimmed.contains('Ö') {
            return "AI应用测试".to_string();
        }
        if trimmed.contains('Թ') || trimmed.contains('ʦ') {
            return "AI测试工程师".to_string();
        }
        return "AI测试".to_string();
    }
    "历史归档词".to_string()
}

pub fn normalize_company_name(name: &str) -> String {
    static RE_PARENS: OnceLock<Regex> = OnceLock::new();
    static RE_SUFFIX: OnceLock<Regex> = OnceLock::new();
    static RE_WS: OnceLock<Regex> = OnceLock::new();

    let re_parens = RE_PARENS.get_or_init(|| Regex::new(r"[\(（][^)）]{1,16}[\)）]").unwrap());
    let re_suffix = RE_SUFFIX.get_or_init(|| {
        Regex::new(r"(股份有限公司|有限责任公司|集团有限公司|信息技术有限公司|网络科技有限公司|科技有限公司|软件科技有限公司|有限公司|集团|股份|科技|信息|网络)$").unwrap()
    });
    let re_ws = RE_WS.get_or_init(|| Regex::new(r"[\s·•.\-_]+").unwrap());

    let mut s = name.trim().to_string();
    if s.is_empty() {
        return String::new();
    }
    s = re_parens.replace_all(&s, "").to_string();
    for _ in 0..3 {
        let next = re_suffix.replace(&s, "").to_string();
        if next == s {
            break;
        }
        s = next;
    }
    re_ws.replace_all(&s, "").to_lowercase()
}

pub fn resolve_data_dir() -> PathBuf {
    if let Ok(env_dir) = std::env::var("OFFERROUTER_DATA_DIR")
        .or_else(|_| std::env::var("BOSS_ROUTER_DATA_DIR"))
    {
        let trimmed = env_dir.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }

    if let Ok(cwd) = std::env::current_dir() {
        let local_data = cwd.join("data");
        if local_data.join("router.db").exists() {
            return local_data;
        }
        if let Some(parent) = cwd.parent() {
            let parent_data = parent.join("data");
            if parent_data.join("router.db").exists() {
                return parent_data;
            }
        }
        if cwd.join("package.json").exists() && cwd.join("src-tauri").exists() {
            return cwd.join("data");
        }
    }

    dirs::data_local_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("OfferRouter")
        .join("data")
}

pub fn parse_json_str(raw: Option<String>, fallback: Value) -> Value {
    match raw {
        Some(s) if !s.trim().is_empty() => serde_json::from_str(&s).unwrap_or(fallback),
        _ => fallback,
    }
}

pub fn parse_json_str_ref(raw: &str, fallback: Value) -> Value {
    if raw.trim().is_empty() {
        fallback
    } else {
        serde_json::from_str(raw).unwrap_or(fallback)
    }
}

fn merged_external_meta(job: &Value) -> Value {
    let mut meta = job
        .get("external_meta")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    if let Some(tags) = job.get("welfare_tags").and_then(|v| v.as_array()) {
        let cleaned: Vec<Value> = tags
            .iter()
            .filter_map(|v| v.as_str().map(str::trim))
            .filter(|s| !s.is_empty())
            .map(|s| json!(s))
            .collect();
        if !cleaned.is_empty() {
            meta.insert("welfare_tags".to_string(), Value::Array(cleaned));
        }
    }
    if let Some(hint) = job
        .get("work_time_hint")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        meta.insert("work_time_hint".to_string(), json!(hint));
    }
    Value::Object(meta)
}

pub struct Database {
    conn: Mutex<Connection>,
    pub data_dir: PathBuf,
    pub pdf_dir: PathBuf,
    pub resume_assets_dir: PathBuf,
    pub db_path: PathBuf,
}

#[derive(Debug, Clone, Default)]
pub struct JobFilter {
    pub zone: String,
    pub status: String,
    pub track: String,
    pub filter_status: String,
    pub city: String,
    pub platform: String,
    pub favorite_only: bool,
    pub voice_only: bool,
    pub search: String,
    pub salary_min_k: i64,
    pub max_commute_min: i64,
    pub limit: usize,
}

impl Database {
    pub fn open_default() -> Result<Self, String> {
        let data_dir = resolve_data_dir();
        let db_path = std::env::var("ROUTER_DB_PATH")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| data_dir.join("router.db"));
        Self::open_at(data_dir, db_path)
    }

    pub fn open_at(data_dir: PathBuf, db_path: PathBuf) -> Result<Self, String> {
        let pdf_dir = data_dir.join("pdfs");
        let resume_assets_dir = data_dir.join("resume-assets");
        fs::create_dir_all(&data_dir).map_err(|e| format!("create data_dir failed: {e}"))?;
        fs::create_dir_all(&pdf_dir).map_err(|e| format!("create pdf_dir failed: {e}"))?;
        fs::create_dir_all(&resume_assets_dir)
            .map_err(|e| format!("create resume_assets_dir failed: {e}"))?;
        if let Some(parent) = db_path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("create db parent failed: {e}"))?;
        }

        let conn = Connection::open(&db_path).map_err(|e| format!("open sqlite failed: {e}"))?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA cache_size = -16000;
             PRAGMA temp_store = MEMORY;
             PRAGMA mmap_size = 67108864;
             PRAGMA foreign_keys = ON;",
        )
        .map_err(|e| format!("pragma failed: {e}"))?;

        let db = Self {
            conn: Mutex::new(conn),
            data_dir,
            pdf_dir,
            resume_assets_dir,
            db_path,
        };
        db.init_schema()?;
        db.seed_defaults()?;
        db.migrate_single_account_v1()?;
        db.migrate_universal_offerrouter_v1()?;
        db.repair_legacy_mojibake_and_indexes()?;
        db.seed_platform_sync_states()?;
        Ok(db)
    }

    fn repair_legacy_mojibake_and_indexes(&self) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        let _ = conn.execute_batch(
            "CREATE INDEX IF NOT EXISTS idx_jobs_filter_updated ON jobs(filter_status, updated_at DESC);
             CREATE INDEX IF NOT EXISTS idx_jobs_norm_company ON jobs(normalized_company);
             CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
             CREATE INDEX IF NOT EXISTS idx_logs_created ON delivery_logs(created_at DESC);",
        );
        // Clean historical GBK-as-UTF8 mojibake query strings safely without touching job content
        let mut stmt = conn
            .prepare("SELECT DISTINCT matched_query FROM jobs WHERE matched_query LIKE '%\u{FFFD}%'")
            .map_err(|e| e.to_string())?;
        let bad_queries: Vec<String> = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?
            .filter_map(Result::ok)
            .collect();
        drop(stmt);
        for q in bad_queries {
            let fixed = sanitize_mojibake_query(&q);
            let _ = conn.execute(
                "UPDATE jobs SET matched_query = ?1 WHERE matched_query = ?2",
                params![fixed, q],
            );
        }
        Ok(())
    }

    pub fn draft_settings(dir: &Path) -> Result<HashMap<String, String>, String> {
        let conn = rusqlite::Connection::open_with_flags(
            dir.join("router.db"), rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        ).map_err(|e| e.to_string())?;
        let mut stmt = conn.prepare("SELECT key,value FROM settings WHERE key IN
            ('llm_base_url','llm_api_key','llm_model','greeting_prompt','followup_reply_prompt')")
            .map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], |row| {
            let key: String = row.get(0)?;
            let value = protected_settings::decode(&key, row.get(1)?);
            Ok((key, value))
        }).map_err(|e| e.to_string())?;
        rows.collect::<rusqlite::Result<_>>().map_err(|e| e.to_string())
    }

    pub fn open_in_dir(dir: &Path) -> Result<Self, String> {
        Self::open_at(dir.to_path_buf(), dir.join("router.db"))
    }

    fn init_schema(&self) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS settings (
              key TEXT PRIMARY KEY,
              value TEXT NOT NULL,
              updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS account_tracks (
              track_key TEXT PRIMARY KEY,
              track_label TEXT NOT NULL,
              profile_id TEXT NOT NULL,
              profile_name TEXT NOT NULL,
              resume_strategy TEXT NOT NULL,
              daily_limit INTEGER NOT NULL DEFAULT 150,
              breaker_date TEXT DEFAULT '',
              breaker_reason TEXT DEFAULT '',
              updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS resumes (
              track_key TEXT PRIMARY KEY,
              source TEXT NOT NULL DEFAULT 'manual',
              candidate_name TEXT NOT NULL DEFAULT '',
              years_label TEXT NOT NULL DEFAULT '',
              summary TEXT NOT NULL DEFAULT '',
              skills_json TEXT NOT NULL DEFAULT '[]',
              experiences_json TEXT NOT NULL DEFAULT '[]',
              projects_json TEXT NOT NULL DEFAULT '[]',
              education_json TEXT NOT NULL DEFAULT '[]',
              raw_text TEXT NOT NULL DEFAULT '',
              synced_at TEXT,
              updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS company_intel (
              company_name TEXT PRIMARY KEY,
              normalized_company TEXT NOT NULL DEFAULT '',
              query TEXT NOT NULL,
              search_status TEXT NOT NULL,
              hit_background_check INTEGER NOT NULL DEFAULT 0,
              matched_vendors_json TEXT NOT NULL DEFAULT '[]',
              matched_signals_json TEXT NOT NULL DEFAULT '[]',
              snippets_json TEXT NOT NULL DEFAULT '[]',
              registered_name TEXT NOT NULL DEFAULT '',
              credit_json TEXT NOT NULL DEFAULT '{}',
              reputation_json TEXT NOT NULL DEFAULT '{}',
              summary TEXT NOT NULL DEFAULT '',
              company_report_json TEXT NOT NULL DEFAULT '{}',
              searched_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS blacklist_companies (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              company_name TEXT NOT NULL,
              normalized_root TEXT NOT NULL UNIQUE,
              reason TEXT NOT NULL DEFAULT '手动拉黑',
              created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS jobs (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              external_id TEXT UNIQUE,
              job_title TEXT NOT NULL,
              company_name TEXT NOT NULL,
              normalized_company TEXT NOT NULL DEFAULT '',
              scale TEXT NOT NULL DEFAULT '',
              financing TEXT NOT NULL DEFAULT '',
              industry TEXT NOT NULL DEFAULT '',
              city TEXT NOT NULL DEFAULT '',
              recruiter_title TEXT NOT NULL DEFAULT '',
              recruiter_name TEXT NOT NULL DEFAULT '',
              recruiter_active TEXT NOT NULL DEFAULT '',
              salary_range TEXT NOT NULL DEFAULT '',
              experience_req TEXT NOT NULL DEFAULT '',
              education_req TEXT NOT NULL DEFAULT '',
              jd_text TEXT NOT NULL DEFAULT '',
              company_intro TEXT NOT NULL DEFAULT '',
              job_url TEXT NOT NULL DEFAULT '',
              source_profile_id TEXT NOT NULL DEFAULT '',
              parsed_json TEXT NOT NULL DEFAULT '{}',
              risk_score INTEGER NOT NULL DEFAULT 10,
              zone TEXT NOT NULL DEFAULT 'GREEN',
              recommended_track TEXT NOT NULL DEFAULT '常规直投',
              manual_track TEXT,
              assigned_profile_id TEXT,
              evidence_json TEXT NOT NULL DEFAULT '[]',
              intel_summary TEXT NOT NULL DEFAULT '',
              match_score INTEGER NOT NULL DEFAULT 0,
              match_json TEXT NOT NULL DEFAULT '{}',
              intel_json TEXT NOT NULL DEFAULT '{}',
              tailored_resume_json TEXT NOT NULL DEFAULT '{}',
              matched_query TEXT NOT NULL DEFAULT '',
              apply_advice TEXT NOT NULL DEFAULT 'REVISE_FIRST',
              filter_status TEXT NOT NULL DEFAULT 'PASS',
              filter_reason TEXT NOT NULL DEFAULT '',
              work_address TEXT NOT NULL DEFAULT '',
              area_district TEXT NOT NULL DEFAULT '',
              longitude REAL,
              latitude REAL,
              customer_brand TEXT NOT NULL DEFAULT '',
              commute_json TEXT NOT NULL DEFAULT '{}',
              custom_greeting TEXT NOT NULL DEFAULT '',
              status TEXT NOT NULL DEFAULT 'NEW',
              notes TEXT NOT NULL DEFAULT '',
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS delivery_logs (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
              company_name TEXT NOT NULL,
              normalized_company TEXT NOT NULL DEFAULT '',
              track_key TEXT NOT NULL,
              profile_id TEXT NOT NULL,
              action TEXT NOT NULL,
              greeting_text TEXT NOT NULL DEFAULT '',
              status TEXT NOT NULL,
              detail TEXT NOT NULL DEFAULT '',
              created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS patrol_runs (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              run_date TEXT NOT NULL,
              mode TEXT NOT NULL DEFAULT 'PATROL',
              profiles_json TEXT NOT NULL DEFAULT '[]',
              keywords_json TEXT NOT NULL DEFAULT '[]',
              planned_quota INTEGER NOT NULL DEFAULT 0,
              scanned_count INTEGER NOT NULL DEFAULT 0,
              new_count INTEGER NOT NULL DEFAULT 0,
              kept_count INTEGER NOT NULL DEFAULT 0,
              filtered_count INTEGER NOT NULL DEFAULT 0,
              status TEXT NOT NULL DEFAULT 'OK',
              summary TEXT NOT NULL DEFAULT '',
              details_json TEXT NOT NULL DEFAULT '[]',
              started_at TEXT NOT NULL,
              finished_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS platform_sync_state (
              platform TEXT PRIMARY KEY,
              label TEXT NOT NULL,
              profile_id TEXT NOT NULL DEFAULT 'Profile 1',
              enabled INTEGER NOT NULL DEFAULT 1,
              status TEXT NOT NULL DEFAULT 'IDLE',
              breaker_date TEXT NOT NULL DEFAULT '',
              breaker_reason TEXT NOT NULL DEFAULT '',
              last_sync_at TEXT NOT NULL DEFAULT '',
              last_ok_at TEXT NOT NULL DEFAULT '',
              last_cursor_json TEXT NOT NULL DEFAULT '{}',
              last_summary_json TEXT NOT NULL DEFAULT '{}',
              updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS sync_events (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              platform TEXT NOT NULL,
              job_id INTEGER REFERENCES jobs(id) ON DELETE SET NULL,
              event_type TEXT NOT NULL,
              dedup_key TEXT NOT NULL UNIQUE,
              company_name TEXT NOT NULL DEFAULT '',
              job_title TEXT NOT NULL DEFAULT '',
              summary TEXT NOT NULL DEFAULT '',
              payload_json TEXT NOT NULL DEFAULT '{}',
              notified INTEGER NOT NULL DEFAULT 0,
              created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS event_email_log (
              event_id INTEGER PRIMARY KEY,
              event_type TEXT NOT NULL DEFAULT '',
              job_id INTEGER,
              status TEXT NOT NULL DEFAULT 'PENDING',
              error TEXT NOT NULL DEFAULT '',
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL
            );
            "#,
        )
        .map_err(|e| format!("create schema failed: {e}"))?;

        let migrations = [
            ("account_tracks", "breaker_date", "TEXT DEFAULT ''"),
            ("account_tracks", "breaker_reason", "TEXT DEFAULT ''"),
            ("jobs", "normalized_company", "TEXT NOT NULL DEFAULT ''"),
            ("jobs", "recruiter_active", "TEXT NOT NULL DEFAULT ''"),
            ("jobs", "company_intro", "TEXT NOT NULL DEFAULT ''"),
            ("jobs", "matched_query", "TEXT NOT NULL DEFAULT ''"),
            ("jobs", "apply_advice", "TEXT NOT NULL DEFAULT 'REVISE_FIRST'"),
            ("company_intel", "registered_name", "TEXT NOT NULL DEFAULT ''"),
            ("company_intel", "normalized_company", "TEXT NOT NULL DEFAULT ''"),
            ("company_intel", "credit_json", "TEXT NOT NULL DEFAULT '{}'"),
            ("company_intel", "reputation_json", "TEXT NOT NULL DEFAULT '{}'"),
            ("company_intel", "company_report_json", "TEXT NOT NULL DEFAULT '{}'"),
            ("jobs", "filter_status", "TEXT NOT NULL DEFAULT 'PASS'"),
            ("jobs", "filter_reason", "TEXT NOT NULL DEFAULT ''"),
            ("jobs", "work_address", "TEXT NOT NULL DEFAULT ''"),
            ("jobs", "area_district", "TEXT NOT NULL DEFAULT ''"),
            ("jobs", "longitude", "REAL"),
            ("jobs", "latitude", "REAL"),
            ("jobs", "customer_brand", "TEXT NOT NULL DEFAULT ''"),
            ("jobs", "commute_json", "TEXT NOT NULL DEFAULT '{}'"),
            ("jobs", "chat_messages_json", "TEXT NOT NULL DEFAULT '[]'"),
            ("jobs", "boss_unread_count", "INTEGER NOT NULL DEFAULT 0"),
            ("jobs", "boss_stage", "TEXT NOT NULL DEFAULT ''"),
            ("jobs", "is_favorite", "INTEGER NOT NULL DEFAULT 0"),
            ("jobs", "platform", "TEXT NOT NULL DEFAULT 'boss'"),
            ("jobs", "platform_stage", "TEXT NOT NULL DEFAULT ''"),
            ("jobs", "external_meta_json", "TEXT NOT NULL DEFAULT '{}'"),
            ("jobs", "last_synced_at", "TEXT NOT NULL DEFAULT ''"),
            ("jobs", "intel_json", "TEXT NOT NULL DEFAULT '{}'"),
            ("delivery_logs", "normalized_company", "TEXT NOT NULL DEFAULT ''"),
            ("delivery_logs", "job_title", "TEXT NOT NULL DEFAULT ''"),
            ("delivery_logs", "text_sent", "INTEGER NOT NULL DEFAULT 0"),
            ("delivery_logs", "image_sent", "INTEGER NOT NULL DEFAULT 0"),
            ("delivery_logs", "image_status", "TEXT NOT NULL DEFAULT 'NONE'"),
            ("delivery_logs", "platform", "TEXT NOT NULL DEFAULT 'boss'"),
            ("delivery_logs", "proof_json", "TEXT NOT NULL DEFAULT '{}'"),
            ("delivery_logs", "hr_key", "TEXT NOT NULL DEFAULT ''"),
        ];

        for (table, col, def_sql) in migrations {
            Self::ensure_column(&conn, table, col, def_sql)?;
        }

        crate::job_sections::migrate(&conn).map_err(|e| format!("job sections: {e}"))?;
        conn.execute_batch(
            r#"
            CREATE INDEX IF NOT EXISTS idx_jobs_platform_status ON jobs(platform, status);
            CREATE INDEX IF NOT EXISTS idx_jobs_norm_company ON jobs(normalized_company);
            CREATE INDEX IF NOT EXISTS idx_company_intel_norm ON company_intel(normalized_company);
            CREATE INDEX IF NOT EXISTS idx_delivery_logs_platform_status ON delivery_logs(platform, status);
            CREATE INDEX IF NOT EXISTS idx_sync_events_notified ON sync_events(notified, created_at);
            "#,
        )
        .map_err(|e| format!("create indexes failed: {e}"))?;

        Ok(())
    }

    fn ensure_column(
        conn: &Connection,
        table: &str,
        col: &str,
        def_sql: &str,
    ) -> Result<(), String> {
        let mut stmt = conn
            .prepare(&format!("PRAGMA table_info({})", table))
            .map_err(|e| e.to_string())?;
        let existing: HashSet<String> = stmt
            .query_map([], |row| row.get::<_, String>(1))
            .map_err(|e| e.to_string())?
            .filter_map(Result::ok)
            .collect();
        if !existing.contains(col) {
            conn.execute(&format!("ALTER TABLE {} ADD COLUMN {} {};", table, col, def_sql), [])
                .map_err(|e| format!("alter table {table}.{col} failed: {e}"))?;
        }
        Ok(())
    }

    fn seed_defaults(&self) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        let now = now_iso();
        let default_settings = [
            ("active_profile_id", DEFAULT_PROFILE_ID),
            ("job_profile_preset", "general"),
            ("job_profile_key", "general"),
            ("company_risk_mode", "balanced"),
            ("onboarding_completed", "false"),
            ("filter_exclude_off_domain", "true"),
            ("custom_include_keywords", ""),
            ("custom_exclude_keywords", ""),
            ("custom_smart_tags", "[]"),
            ("user_quick_greetings", "[]"),
            ("ego_browser_path", ""),
            ("search_query", ""),
            ("search_city", "100010000"),
            ("search_city_name", "全国"),
            ("expected_cities", "[]"),
            ("scrape_max_jobs", "5"),
            ("min_hr_active", "week"),
            ("delay_min_ms", "4500"),
            ("delay_max_ms", "8500"),
            ("auto_web_search", "true"),
            ("auto_ai_enrich_on_scrape", "false"),
            ("commute_mode", "transit"),
            ("auto_check_update", "true"),
            ("github_repo", "ShawnLi-code/OfferRouter"),
            ("llm_base_url", "https://api.deepseek.com/v1"),
            ("llm_model", "deepseek-chat"),
            ("llm_api_key", ""),
            ("followup_reply_prompt", DEFAULT_FOLLOWUP_PROMPT),
            ("primary_resume_track", "A"),
            ("scan_mode", "single"),
            ("filter_exclude_intern", "true"),
            ("filter_exclude_non_qa", "false"),
            ("filter_exclude_remote", "false"),
            ("boss_native_filter", "true"),
            ("boss_salary_filter", ""),
            ("filter_min_salary_k", "0"),
            ("target_salary_min_k", "0"),
            ("target_salary_max_k", "0"),
            ("filter_exp_mode", "all"),
            ("experience_mode", "all"),
            ("home_address", ""),
            ("home_city", ""),
            ("amap_api_key", ""),
            ("deliver_auto_send", "true"),
            ("deliver_send_image", "true"),
            ("daily_check_enabled", "true"),
            ("daily_check_time", "09:30"),
            ("last_daily_check_date", ""),
            ("last_daily_check_summary", ""),
            ("reply_sync_enabled", "false"),
            ("reply_sync_interval_min", "15"),
            ("reply_sync_mode", "incremental"),
            ("reply_sync_active_hours", "09:00-21:30"),
            ("last_reply_sync_at", ""),
            ("last_reply_sync_summary", ""),
            ("watchlist_keywords", "[]"),
            ("app_version", env!("CARGO_PKG_VERSION")),
        ];

        for (k, v) in default_settings {
            conn.execute(
                "INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3)",
                params![k, v, now],
            )
            .map_err(|e| e.to_string())?;
        }

        // Auto-migrate legacy repository slug to renamed ShawnLi-code/OfferRouter
        conn.execute(
            "UPDATE settings SET value = 'ShawnLi-code/OfferRouter', updated_at = ?1 WHERE key = 'github_repo' AND value = 'ShawnLi-code/boss-ai-router'",
            params![now],
        )
        .ok();
        conn.execute(
            "UPDATE settings SET value = 'balanced', updated_at = ?1 WHERE key = 'company_risk_mode' AND value = 'strict_bgcheck'",
            params![now],
        )
        .ok();

        conn.execute(
            "INSERT OR IGNORE INTO account_tracks (track_key, track_label, profile_id, profile_name, resume_strategy, daily_limit, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params!["A", "主账号投递", DEFAULT_PROFILE_ID, "默认账号", "auto", DEFAULT_DAILY_LIMIT, now],
        )
        .map_err(|e| e.to_string())?;

        conn.execute(
            "INSERT OR IGNORE INTO resumes (track_key, source, candidate_name, years_label, summary, skills_json, experiences_json, projects_json, education_json, raw_text, updated_at)
             VALUES (?1, 'manual', '', '', '', '[]', '[]', '[]', '[]', '', ?2)",
            params!["A", now],
        )
        .map_err(|e| e.to_string())?;

        Ok(())
    }

    fn migrate_single_account_v1(&self) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        let done: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'single_account_migration_v1'",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let legacy_done: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'single_account_180_v1'",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let now = now_iso();
        // Keep job_profile_key aligned with job_profile_preset on upgraded legacy DBs
        if let Ok(Some(preset)) = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'job_profile_preset'",
                [],
                |row| row.get::<_, String>(0),
            )
            .optional()
        {
            if !preset.trim().is_empty() {
                conn.execute(
                    "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('job_profile_key', ?1, ?2)",
                    params![preset, now],
                )
                .ok();
            }
        }
        if done.as_deref() == Some("done") {
            let cap_migrated: Option<String> = conn
                .query_row(
                    "SELECT value FROM settings WHERE key = 'boss_limit_150_v1'",
                    [],
                    |r| r.get(0),
                )
                .optional()
                .unwrap_or(None);
            if cap_migrated.as_deref() != Some("done") {
                conn.execute(
                    "UPDATE account_tracks SET daily_limit = 150, updated_at = ?1 WHERE daily_limit > 150",
                    params![now],
                )
                .map_err(|e| e.to_string())?;
                conn.execute(
                    "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('boss_limit_150_v1', 'done', ?1)",
                    params![now],
                )
                .map_err(|e| e.to_string())?;
            }
            return Ok(());
        }
        // Never overwrite manual_track with recommended_track routing advice strings;
        // preserve explicit user overrides ('A'/'B') and NULL defaults.
        if legacy_done.as_deref() != Some("true") {
            conn.execute(
                "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('single_account_180_v1', 'true', ?1)",
                params![now],
            )
            .ok();
        }
        conn.execute(
            "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('single_account_migration_v1', 'done', ?1)",
            params![now],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    fn migrate_universal_offerrouter_v1(&self) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        let done: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'universal_migration_v1'",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if done.as_deref() == Some("done") {
            return Ok(());
        }
        let now = now_iso();
        let job_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM jobs", [], |r| r.get(0))
            .unwrap_or(0);
        let resume_nonempty: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM resumes WHERE TRIM(raw_text) != '' OR TRIM(summary) != ''",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0);
        if job_count > 0 || resume_nonempty > 0 {
            conn.execute(
                "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('onboarding_completed', 'true', ?1)",
                params![now],
            )
            .ok();
        }
        conn.execute(
            "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('universal_migration_v1', 'done', ?1)",
            params![now],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    fn seed_platform_sync_states(&self) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        let now = now_iso();
        // Clean up any stale email_163 row in favor of email163
        conn.execute("UPDATE jobs SET platform = 'email163' WHERE platform = 'email_163'", []).ok();
        conn.execute("UPDATE delivery_logs SET platform = 'email163' WHERE platform = 'email_163'", []).ok();
        conn.execute("UPDATE sync_events SET platform = 'email163' WHERE platform = 'email_163'", []).ok();
        conn.execute("DELETE FROM platform_sync_state WHERE platform = 'email_163'", []).ok();

        let active_profile: String = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'active_profile_id'",
                [],
                |r| r.get(0),
            )
            .unwrap_or_else(|_| DEFAULT_PROFILE_ID.to_string());

        for def in PLATFORM_DEFS {
            conn.execute(
                "INSERT OR IGNORE INTO platform_sync_state (platform, label, profile_id, enabled, status, updated_at)
                 VALUES (?1, ?2, ?3, 1, 'IDLE', ?4)",
                params![def.platform, def.label, active_profile, now],
            )
            .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    pub fn get_settings(&self) -> HashMap<String, String> {
        let conn = self.conn.lock().unwrap();
        let mut map = HashMap::new();
        if let Ok(mut stmt) = conn.prepare("SELECT key, value FROM settings") {
            if let Ok(rows) = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))) {
                for r in rows.flatten() {
                    map.insert(r.0.clone(), protected_settings::decode(&r.0, r.1));
                }
            }
        }
        map
    }

    pub fn get_setting(&self, key: &str) -> Option<String> {
        let conn = self.conn.lock().unwrap();
        conn.query_row("SELECT value FROM settings WHERE key = ?1", params![key], |row| {
            row.get(0)
        })
        .optional()
        .unwrap_or(None)
        .map(|value| protected_settings::decode(key, value))
    }

    pub fn set_setting(&self, key: &str, value: &str) -> Result<(), String> {
        let value = protected_settings::encode(key, value)?;
        let conn = self.conn.lock().unwrap();
        let now = now_iso();
        conn.execute(
            "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3)",
            params![key, value, now],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn set_settings_map(&self, patch: &Map<String, Value>) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        let now = now_iso();
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        for (k, v) in patch {
            let val_str = match v {
                Value::String(s) => s.clone(),
                Value::Bool(b) => if *b { "true".to_string() } else { "false".to_string() },
                Value::Number(n) => n.to_string(),
                Value::Null => String::new(),
                other => other.to_string(),
            };
            let val_str = protected_settings::encode(k, &val_str)?;
            tx.execute(
                "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3)",
                params![k, val_str, now],
            )
            .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())
    }

    pub fn get_tracks(&self) -> Vec<Value> {
        let conn = self.conn.lock().unwrap();
        let today = today_date_str();
        let mut tracks = Vec::new();
        let Ok(mut stmt) = conn.prepare(
            "SELECT track_key, track_label, profile_id, profile_name, resume_strategy, daily_limit, breaker_date, breaker_reason, updated_at FROM account_tracks ORDER BY track_key",
        ) else {
            return tracks;
        };
        let rows = stmt
            .query_map([], |row| {
                let profile_id: String = row.get(2)?;
                let breaker_date: String = row.get::<_, Option<String>>(6)?.unwrap_or_default();
                let breaker_reason: String = row.get::<_, Option<String>>(7)?.unwrap_or_default();
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    profile_id,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, i64>(5)?,
                    breaker_date,
                    breaker_reason,
                    row.get::<_, String>(8)?,
                ))
            })
            .ok();

        if let Some(rows) = rows {
            for r in rows.flatten() {
                let today_sent: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM delivery_logs WHERE profile_id = ?1 AND status IN ('DELIVERED', 'SENT') AND substr(created_at, 1, 10) = ?2",
                        params![r.2, today],
                        |row| row.get(0),
                    )
                    .unwrap_or(0);
                let breaker_active = r.6 == today && !r.7.is_empty();
                tracks.push(json!({
                    "track_key": r.0,
                    "track_label": r.1,
                    "profile_id": r.2,
                    "profile_name": r.3,
                    "resume_strategy": r.4,
                    "daily_limit": r.5,
                    "breaker_date": r.6,
                    "breaker_reason": r.7,
                    "breaker_active": breaker_active,
                    "today_sent": today_sent,
                    "remaining": (r.5 - today_sent).max(0),
                    "updated_at": r.8
                }));
            }
        }
        tracks
    }

    pub fn upsert_track(&self, payload: &Value) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        let now = now_iso();
        let track_key = payload
            .get("track_key")
            .and_then(|v| v.as_str())
            .unwrap_or("primary");
        let track_label = payload
            .get("track_label")
            .and_then(|v| v.as_str())
            .unwrap_or("主账号投递");
        let profile_id = payload
            .get("profile_id")
            .and_then(|v| v.as_str())
            .unwrap_or(DEFAULT_PROFILE_ID);
        let profile_name = payload
            .get("profile_name")
            .and_then(|v| v.as_str())
            .unwrap_or("默认账号");
        let resume_strategy = payload
            .get("resume_strategy")
            .and_then(|v| v.as_str())
            .unwrap_or("auto");
        let daily_limit = payload
            .get("daily_limit")
            .and_then(|v| v.as_i64())
            .unwrap_or(DEFAULT_DAILY_LIMIT);

        conn.execute(
            "INSERT OR REPLACE INTO account_tracks (track_key, track_label, profile_id, profile_name, resume_strategy, daily_limit, breaker_date, breaker_reason, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6,
               COALESCE((SELECT breaker_date FROM account_tracks WHERE track_key = ?1), ''),
               COALESCE((SELECT breaker_reason FROM account_tracks WHERE track_key = ?1), ''),
               ?7)",
            params![track_key, track_label, profile_id, profile_name, resume_strategy, daily_limit, now],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn set_track_breaker(&self, profile_id: &str, reason: &str) {
        let conn = self.conn.lock().unwrap();
        let today = today_date_str();
        let now = now_iso();
        conn.execute(
            "UPDATE account_tracks SET breaker_date = ?1, breaker_reason = ?2, updated_at = ?3 WHERE profile_id = ?4",
            params![today, reason, now, profile_id],
        )
        .ok();
    }

    pub fn clear_track_breaker(&self, profile_id: Option<&str>) {
        let conn = self.conn.lock().unwrap();
        let now = now_iso();
        if let Some(pid) = profile_id {
            conn.execute(
                "UPDATE account_tracks SET breaker_date = '', breaker_reason = '', updated_at = ?1 WHERE profile_id = ?2",
                params![now, pid],
            )
            .ok();
        } else {
            conn.execute(
                "UPDATE account_tracks SET breaker_date = '', breaker_reason = '', updated_at = ?1",
                params![now],
            )
            .ok();
        }
    }

    pub fn count_today_deliveries(&self, profile_id: &str) -> i64 {
        let conn = self.conn.lock().unwrap();
        let today = today_date_str();
        conn.query_row(
            "SELECT COUNT(*) FROM delivery_logs
             WHERE profile_id = ?1
               AND COALESCE(NULLIF(platform, ''), 'boss') = 'boss'
               AND status IN ('DELIVERED', 'SENT')
               AND action NOT IN ('BOSS_HISTORY_SYNC', 'PLATFORM_SYNC', 'PLATFORM_IMPORT', 'EMAIL_DRAFT_IMPORT', 'BOSS_ALREADY_CONTACTED')
               AND substr(created_at, 1, 10) = ?2",
            params![profile_id, today],
            |r| r.get(0),
        )
        .unwrap_or(0)
    }

    pub fn count_today_deliveries_by_platform(&self, profile_id: &str) -> HashMap<String, i64> {
        let conn = self.conn.lock().unwrap();
        let today = today_date_str();
        let mut out = HashMap::new();
        if let Ok(mut stmt) = conn.prepare(
            "SELECT COALESCE(NULLIF(platform, ''), 'boss') AS plat, COUNT(*)
             FROM delivery_logs
             WHERE profile_id = ?1
               AND status IN ('DELIVERED', 'SENT')
               AND action NOT IN ('BOSS_HISTORY_SYNC', 'PLATFORM_SYNC', 'PLATFORM_IMPORT', 'EMAIL_DRAFT_IMPORT', 'BOSS_ALREADY_CONTACTED')
               AND substr(created_at, 1, 10) = ?2
             GROUP BY plat",
        ) {
            if let Ok(rows) = stmt.query_map(params![profile_id, today], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
            }) {
                for (plat, cnt) in rows.flatten() {
                    out.insert(plat, cnt);
                }
            }
        }
        out
    }

    pub fn default_platform_daily_limit(platform: &str) -> i64 {
        match platform {
            "boss" => DEFAULT_DAILY_LIMIT,
            "zhaopin" => 50,
            "job51" => 40,
            "nowcoder" => 30,
            "liepin" => 40,
            "official" => 0,
            _ => 50,
        }
    }

    pub fn max_safe_platform_daily_limit(platform: &str) -> i64 {
        match platform {
            "boss" => DEFAULT_DAILY_LIMIT,
            "zhaopin" => 100,
            "job51" => 80,
            "nowcoder" => 60,
            "liepin" => 80,
            "official" => 0,
            _ => 100,
        }
    }

    pub fn get_platform_daily_limits(&self) -> HashMap<String, i64> {
        let settings = self.get_settings();
        let tracks = self.get_tracks();
        let boss_track_limit = tracks
            .first()
            .and_then(|t| t.get("daily_limit"))
            .and_then(|v| v.as_i64())
            .unwrap_or(DEFAULT_DAILY_LIMIT);

        let mut limits = HashMap::new();
        for p in ["boss", "zhaopin", "job51", "nowcoder", "liepin", "official"] {
            limits.insert(p.to_string(), Self::default_platform_daily_limit(p));
        }
        limits.insert("boss".to_string(), boss_track_limit.clamp(1, DEFAULT_DAILY_LIMIT));

        if let Some(raw) = settings.get("platform_daily_limits") {
            if let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(raw) {
                for (k, v) in obj {
                    if let Some(n) = v.as_i64() {
                        let max_cap = Self::max_safe_platform_daily_limit(&k);
                        let val = if max_cap == 0 { 0 } else { n.clamp(1, max_cap) };
                        limits.insert(k, val);
                    }
                }
            }
        }
        limits
    }

    pub fn get_resume(&self, track_key: &str) -> Option<Value> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT track_key, source, candidate_name, years_label, summary, skills_json, experiences_json, projects_json, education_json, raw_text, synced_at, updated_at
             FROM resumes WHERE track_key = ?1",
            params![track_key],
            |row| {
                let skills = parse_json_str(row.get(5).ok(), json!([]));
                let experiences = parse_json_str(row.get(6).ok(), json!([]));
                let projects = parse_json_str(row.get(7).ok(), json!([]));
                let education = parse_json_str(row.get(8).ok(), json!([]));
                Ok(json!({
                    "track_key": row.get::<_, String>(0)?,
                    "source": row.get::<_, String>(1)?,
                    "candidate_name": row.get::<_, String>(2)?,
                    "years_label": row.get::<_, String>(3)?,
                    "summary": row.get::<_, String>(4)?,
                    "skills": skills,
                    "experiences": experiences,
                    "projects": projects,
                    "education": education,
                    "raw_text": row.get::<_, String>(9)?,
                    "synced_at": row.get::<_, Option<String>>(10)?,
                    "updated_at": row.get::<_, String>(11)?
                }))
            },
        )
        .optional()
        .unwrap_or(None)
    }

    pub fn get_all_resumes(&self) -> Vec<Value> {
        let conn = self.conn.lock().unwrap();
        let mut out = Vec::new();
        let Ok(mut stmt) = conn.prepare(
            "SELECT track_key, source, candidate_name, years_label, summary, skills_json, experiences_json, projects_json, education_json, raw_text, synced_at, updated_at FROM resumes ORDER BY track_key",
        ) else {
            return out;
        };
        if let Ok(rows) = stmt.query_map([], |row| {
            Ok(json!({
                "track_key": row.get::<_, String>(0)?,
                "source": row.get::<_, String>(1)?,
                "candidate_name": row.get::<_, String>(2)?,
                "years_label": row.get::<_, String>(3)?,
                "summary": row.get::<_, String>(4)?,
                "skills": parse_json_str(row.get(5).ok(), json!([])),
                "experiences": parse_json_str(row.get(6).ok(), json!([])),
                "projects": parse_json_str(row.get(7).ok(), json!([])),
                "education": parse_json_str(row.get(8).ok(), json!([])),
                "raw_text": row.get::<_, String>(9)?,
                "synced_at": row.get::<_, Option<String>>(10)?,
                "updated_at": row.get::<_, String>(11)?
            }))
        }) {
            for r in rows.flatten() {
                out.push(r);
            }
        }
        out
    }

    pub fn get_primary_resume(&self) -> Value {
        self.get_resume("A")
            .or_else(|| self.get_resume("primary"))
            .or_else(|| self.get_all_resumes().into_iter().next())
            .unwrap_or_else(|| {
                json!({
                    "track_key": "A",
                    "source": "manual",
                    "candidate_name": "",
                    "years_label": "",
                    "summary": "",
                    "skills": [],
                    "experiences": [],
                    "projects": [],
                    "education": [],
                    "raw_text": ""
                })
            })
    }

    pub fn upsert_resume(&self, track_key: &str, data: &Value) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        let now = now_iso();
        let source = data.get("source").and_then(|v| v.as_str()).unwrap_or("manual");
        let candidate_name = data
            .get("candidate_name")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let years_label = data
            .get("years_label")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let summary = data.get("summary").and_then(|v| v.as_str()).unwrap_or("");
        let skills_json = serde_json::to_string(data.get("skills").unwrap_or(&json!([])))
            .unwrap_or_else(|_| "[]".to_string());
        let experiences_json =
            serde_json::to_string(data.get("experiences").unwrap_or(&json!([])))
                .unwrap_or_else(|_| "[]".to_string());
        let projects_json = serde_json::to_string(data.get("projects").unwrap_or(&json!([])))
            .unwrap_or_else(|_| "[]".to_string());
        let education_json = serde_json::to_string(data.get("education").unwrap_or(&json!([])))
            .unwrap_or_else(|_| "[]".to_string());
        let raw_text = data.get("raw_text").and_then(|v| v.as_str()).unwrap_or("");
        let synced_at = data.get("synced_at").and_then(|v| v.as_str());

        conn.execute(
            "INSERT OR REPLACE INTO resumes (track_key, source, candidate_name, years_label, summary, skills_json, experiences_json, projects_json, education_json, raw_text, synced_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            params![
                track_key,
                source,
                candidate_name,
                years_label,
                summary,
                skills_json,
                experiences_json,
                projects_json,
                education_json,
                raw_text,
                synced_at,
                now
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn get_company_intel(&self, company_name: &str) -> Option<Value> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT company_name, query, search_status, hit_background_check, matched_vendors_json, matched_signals_json, snippets_json, registered_name, credit_json, reputation_json, summary, searched_at, normalized_company, company_report_json
             FROM company_intel WHERE company_name = ?1",
            params![company_name],
            |row| {
                Ok(json!({
                    "company_name": row.get::<_, String>(0)?,
                    "query": row.get::<_, String>(1)?,
                    "search_status": row.get::<_, String>(2)?,
                    "hit_background_check": row.get::<_, i64>(3)? != 0,
                    "matched_vendors": parse_json_str(row.get(4).ok(), json!([])),
                    "matched_signals": parse_json_str(row.get(5).ok(), json!([])),
                    "snippets": parse_json_str(row.get(6).ok(), json!([])),
                    "registered_name": row.get::<_, String>(7)?,
                    "credit": parse_json_str(row.get(8).ok(), json!({})),
                    "reputation": parse_json_str(row.get(9).ok(), json!({})),
                    "summary": row.get::<_, String>(10)?,
                    "searched_at": row.get::<_, String>(11)?,
                    "normalized_company": row.get::<_, String>(12)?,
                    "company_report": parse_json_str(row.get(13).ok(), json!({}))
                }))
            },
        )
        .optional()
        .unwrap_or(None)
    }

    pub fn get_all_company_intel_map(&self) -> HashMap<String, Value> {
        let conn = self.conn.lock().unwrap();
        let mut map = HashMap::new();
        let Ok(mut stmt) = conn.prepare(
            "SELECT company_name, query, search_status, hit_background_check, matched_vendors_json, matched_signals_json, snippets_json, registered_name, credit_json, reputation_json, summary, searched_at, normalized_company, company_report_json FROM company_intel",
        ) else {
            return map;
        };
        if let Ok(rows) = stmt.query_map([], |row| {
            let cname: String = row.get(0)?;
            let val = json!({
                "company_name": cname,
                "query": row.get::<_, String>(1)?,
                "search_status": row.get::<_, String>(2)?,
                "hit_background_check": row.get::<_, i64>(3)? != 0,
                "matched_vendors": parse_json_str(row.get(4).ok(), json!([])),
                "matched_signals": parse_json_str(row.get(5).ok(), json!([])),
                "snippets": parse_json_str(row.get(6).ok(), json!([])),
                "registered_name": row.get::<_, String>(7)?,
                "credit": parse_json_str(row.get(8).ok(), json!({})),
                "reputation": parse_json_str(row.get(9).ok(), json!({})),
                "summary": row.get::<_, String>(10)?,
                "searched_at": row.get::<_, String>(11)?,
                "normalized_company": row.get::<_, String>(12)?,
                "company_report": parse_json_str(row.get(13).ok(), json!({}))
            });
            Ok((cname, val))
        }) {
            for r in rows.flatten() {
                map.insert(r.0, r.1);
            }
        }
        map
    }

    pub fn upsert_company_intel(&self, data: &Value) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        let now = now_iso();
        let cname = data
            .get("company_name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if cname.is_empty() {
            return Ok(());
        }
        let normalized = data
            .get("normalized_company")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| normalize_company_name(cname));
        conn.execute(
            "INSERT INTO company_intel (company_name, query, search_status, hit_background_check, matched_vendors_json, matched_signals_json, snippets_json, registered_name, credit_json, reputation_json, summary, searched_at, normalized_company, company_report_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
             ON CONFLICT(company_name) DO UPDATE SET
               query = excluded.query,
               search_status = excluded.search_status,
               hit_background_check = excluded.hit_background_check,
               matched_vendors_json = excluded.matched_vendors_json,
               matched_signals_json = excluded.matched_signals_json,
               snippets_json = excluded.snippets_json,
               registered_name = excluded.registered_name,
               credit_json = excluded.credit_json,
               reputation_json = excluded.reputation_json,
               summary = excluded.summary,
               searched_at = excluded.searched_at,
               normalized_company = CASE WHEN excluded.normalized_company != '' THEN excluded.normalized_company ELSE company_intel.normalized_company END,
               company_report_json = CASE WHEN excluded.company_report_json NOT IN ('{}', '') THEN excluded.company_report_json ELSE company_intel.company_report_json END",
            params![
                cname,
                data.get("query").and_then(|v| v.as_str()).unwrap_or(cname),
                data.get("search_status").and_then(|v| v.as_str()).unwrap_or("OK"),
                if data.get("hit_background_check").and_then(|v| v.as_bool()).unwrap_or(false) { 1i64 } else { 0i64 },
                serde_json::to_string(data.get("matched_vendors").unwrap_or(&json!([]))).unwrap_or_else(|_| "[]".to_string()),
                serde_json::to_string(data.get("matched_signals").unwrap_or(&json!([]))).unwrap_or_else(|_| "[]".to_string()),
                serde_json::to_string(data.get("snippets").unwrap_or(&json!([]))).unwrap_or_else(|_| "[]".to_string()),
                data.get("registered_name").and_then(|v| v.as_str()).unwrap_or(""),
                serde_json::to_string(data.get("credit").unwrap_or(&json!({}))).unwrap_or_else(|_| "{}".to_string()),
                serde_json::to_string(data.get("reputation").unwrap_or(&json!({}))).unwrap_or_else(|_| "{}".to_string()),
                data.get("summary").and_then(|v| v.as_str()).unwrap_or(""),
                data.get("searched_at").and_then(|v| v.as_str()).unwrap_or(&now),
                normalized,
                serde_json::to_string(data.get("company_report").unwrap_or(&json!({}))).unwrap_or_else(|_| "{}".to_string()),
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn get_fresh_company_report(&self, normalized_company: &str, max_age_secs: i64) -> Option<Value> {
        let key = normalized_company.trim();
        if key.is_empty() {
            return None;
        }
        let conn = self.conn.lock().unwrap();
        let found: Option<(String, String)> = conn
            .query_row(
                "SELECT company_report_json, searched_at
                 FROM company_intel
                 WHERE normalized_company = ?1 AND company_report_json NOT IN ('{}', '')
                 ORDER BY searched_at DESC LIMIT 1",
                params![key],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()
            .unwrap_or(None);
        found.and_then(|(raw, searched_at)| {
            if !is_timestamp_fresh(&searched_at, max_age_secs) {
                return None;
            }
            let report = parse_json_str(Some(raw), json!({}));
            if report.as_object().map(|o| o.is_empty()).unwrap_or(true) {
                None
            } else {
                Some(report)
            }
        })
    }

    pub fn list_blacklist(&self) -> Vec<Value> {
        let conn = self.conn.lock().unwrap();
        let mut out = Vec::new();
        let Ok(mut stmt) = conn.prepare(
            "SELECT id, company_name, normalized_root, reason, created_at FROM blacklist_companies ORDER BY id DESC",
        ) else {
            return out;
        };
        if let Ok(rows) = stmt.query_map([], |row| {
            Ok(json!({
                "id": row.get::<_, i64>(0)?,
                "company_name": row.get::<_, String>(1)?,
                "normalized_root": row.get::<_, String>(2)?,
                "reason": row.get::<_, String>(3)?,
                "created_at": row.get::<_, String>(4)?
            }))
        }) {
            for r in rows.flatten() {
                out.push(r);
            }
        }
        out
    }

    pub fn get_blacklist_map(&self) -> HashMap<String, Value> {
        let mut map = HashMap::new();
        for item in self.list_blacklist() {
            if let Some(root) = item.get("normalized_root").and_then(|v| v.as_str()) {
                map.insert(root.to_string(), item);
            }
        }
        map
    }

    pub fn add_blacklist(&self, company_name: &str, reason: &str) -> Result<Value, String> {
        let cname = company_name.trim();
        if cname.is_empty() {
            return Err("公司名不能为空".to_string());
        }
        let norm = normalize_company_name(cname);
        let root = if norm.is_empty() { cname.to_lowercase() } else { norm };
        let conn = self.conn.lock().unwrap();
        let now = now_iso();
        conn.execute(
            "INSERT OR IGNORE INTO blacklist_companies (company_name, normalized_root, reason, created_at) VALUES (?1, ?2, ?3, ?4)",
            params![cname, root, reason, now],
        )
        .map_err(|e| e.to_string())?;
        if !root.is_empty() {
            conn.execute(
                "UPDATE jobs SET zone = 'RED', risk_score = 95, updated_at = ?1 WHERE normalized_company = ?2 OR company_name = ?3",
                params![now, root, cname],
            )
            .ok();
        }
        Ok(json!({ "ok": true, "company_name": cname, "normalized_root": root }))
    }

    pub fn remove_blacklist(&self, id: i64) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM blacklist_companies WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    fn row_to_job(row: &rusqlite::Row) -> rusqlite::Result<Value> {
        let parsed = parse_json_str(row.get(18).ok(), json!({}));
        let evidence = parse_json_str(row.get(24).ok(), json!([]));
        let match_val = parse_json_str(row.get(27).ok(), json!({}));
        let tailored = parse_json_str(row.get(28).ok(), json!({}));
        let commute = parse_json_str(row.get(38).ok(), json!({}));
        let chat_messages = parse_json_str(row.get(43).ok(), json!([]));
        let external_meta = parse_json_str(row.get(48).ok(), json!({}));
        let intel_json = parse_json_str(row.get(53).ok(), json!({}));
        let welfare_tags = external_meta
            .get("welfare_tags")
            .cloned()
            .unwrap_or(json!([]));
        let work_time_hint = external_meta
            .get("work_time_hint")
            .cloned()
            .unwrap_or(json!(""));

        Ok(json!({
            "id": row.get::<_, i64>(0)?,
            "external_id": row.get::<_, Option<String>>(1)?,
            "job_title": row.get::<_, String>(2)?,
            "company_name": row.get::<_, String>(3)?,
            "normalized_company": row.get::<_, String>(4)?,
            "scale": row.get::<_, String>(5)?,
            "financing": row.get::<_, String>(6)?,
            "industry": row.get::<_, String>(7)?,
            "city": row.get::<_, String>(8)?,
            "recruiter_title": row.get::<_, String>(9)?,
            "recruiter_name": row.get::<_, String>(10)?,
            "recruiter_active": row.get::<_, String>(11)?,
            "salary_range": row.get::<_, String>(12)?,
            "experience_req": row.get::<_, String>(13)?,
            "education_req": row.get::<_, String>(14)?,
            "jd_text": row.get::<_, String>(15)?,
            "company_intro": row.get::<_, String>(16)?,
            "job_url": row.get::<_, String>(17)?,
            "source_profile_id": row.get::<_, String>(19)?,
            "parsed": parsed,
            "risk_score": row.get::<_, i64>(20)?,
            "zone": row.get::<_, String>(21)?,
            "recommended_track": row.get::<_, String>(22)?,
            "manual_track": row.get::<_, Option<String>>(23)?,
            "evidence": evidence,
            "intel_summary": row.get::<_, String>(25)?,
            "match_score": row.get::<_, i64>(26)?,
            "match": match_val,
            "tailored_resume": tailored,
            "matched_query": row.get::<_, String>(29)?,
            "apply_advice": row.get::<_, String>(30)?,
            "filter_status": row.get::<_, String>(31)?,
            "filter_reason": row.get::<_, String>(32)?,
            "work_address": row.get::<_, String>(33)?,
            "area_district": row.get::<_, String>(34)?,
            "longitude": row.get::<_, Option<f64>>(35)?,
            "latitude": row.get::<_, Option<f64>>(36)?,
            "customer_brand": row.get::<_, String>(37)?,
            "commute": commute,
            "custom_greeting": row.get::<_, String>(39)?,
            "status": row.get::<_, String>(40)?,
            "notes": row.get::<_, String>(41)?,
            "assigned_profile_id": row.get::<_, Option<String>>(42)?,
            "chat_messages": chat_messages,
            "boss_unread_count": row.get::<_, i64>(44)?,
            "boss_stage": row.get::<_, String>(45)?,
            "is_favorite": row.get::<_, i64>(46)? != 0,
            "platform": row.get::<_, String>(47)?,
            "platform_stage": row.get::<_, String>(49)?,
            "external_meta": external_meta,
            "welfare_tags": welfare_tags,
            "work_time_hint": work_time_hint,
            "last_synced_at": row.get::<_, String>(50)?,
            "created_at": row.get::<_, String>(51)?,
            "updated_at": row.get::<_, String>(52)?,
            "intel_json": intel_json,
            "jd_body": row.get::<_, Option<String>>(54)?,
            "customer_scale": row.get::<_, String>(55)?,
            "customer_address": row.get::<_, String>(56)?,
        }))
    }

    const JOB_SELECT_COLS: &'static str = "
        id, external_id, job_title, company_name, normalized_company, scale, financing, industry, city,
        recruiter_title, recruiter_name, recruiter_active, salary_range, experience_req, education_req,
        jd_text, company_intro, job_url, parsed_json, source_profile_id, risk_score, zone, recommended_track,
        manual_track, evidence_json, intel_summary, match_score, match_json, tailored_resume_json, matched_query,
        apply_advice, filter_status, filter_reason, work_address, area_district, longitude, latitude,
        customer_brand, commute_json, custom_greeting, status, notes, assigned_profile_id,
        chat_messages_json, boss_unread_count, boss_stage, is_favorite, platform, external_meta_json,
        platform_stage, last_synced_at, created_at, updated_at, intel_json, jd_body, customer_scale, customer_address
    ";

    pub fn get_job_by_id(&self, id: i64) -> Option<Value> {
        let conn = self.conn.lock().unwrap();
        let sql = format!("SELECT {} FROM jobs WHERE id = ?1", Self::JOB_SELECT_COLS);
        conn.query_row(&sql, params![id], Self::row_to_job)
            .optional()
            .unwrap_or(None)
    }

    pub fn get_jobs(&self, filter: &JobFilter) -> Vec<Value> {
        let conn = self.conn.lock().unwrap();
        let sql = format!(
            "SELECT {} FROM jobs ORDER BY match_score DESC, id DESC",
            Self::JOB_SELECT_COLS
        );
        let mut all = Vec::new();
        if let Ok(mut stmt) = conn.prepare(&sql) {
            if let Ok(rows) = stmt.query_map([], Self::row_to_job) {
                for r in rows.flatten() {
                    all.push(r);
                }
            }
        }
        Self::filter_jobs_vec(all, filter, false)
    }

    /// Lightweight projection for `/api/state`: skips reading & deserializing heavy columns
    /// (`company_intro`, `parsed_json`, `evidence_json`, full `tailored_resume_json`, full `intel_json`)
    /// so loading thousands of jobs takes milliseconds instead of hundreds of milliseconds.
    pub fn get_jobs_for_state(&self) -> Vec<Value> {
        let conn = self.conn.lock().unwrap();
        let sql = "
            SELECT
                id, external_id, job_title, company_name, normalized_company, scale, financing, industry, city,
                recruiter_title, recruiter_name, recruiter_active, salary_range, experience_req, education_req,
                jd_text, job_url, source_profile_id, risk_score, zone, recommended_track,
                manual_track, match_score, match_json, matched_query, apply_advice, filter_status, filter_reason,
                work_address, area_district, commute_json, status, notes, assigned_profile_id,
                chat_messages_json, boss_unread_count, boss_stage, is_favorite, platform, external_meta_json,
                platform_stage, last_synced_at, created_at, updated_at,
                CASE WHEN tailored_resume_json LIKE '%image_delivery%' THEN COALESCE(json_extract(tailored_resume_json, '$.image_delivery'), 'NONE') ELSE 'NONE' END,
                CASE WHEN intel_json LIKE '%\"company_report\"%' THEN 1 ELSE 0 END, customer_brand, customer_address
            FROM jobs
            ORDER BY match_score DESC, id DESC
        ";
        let mut out = Vec::new();
        let Ok(mut stmt) = conn.prepare(sql) else {
            return out;
        };
        let Ok(rows) = stmt.query_map([], |row| {
            let match_raw: String = row.get::<_, Option<String>>(23)?.unwrap_or_default();
            let match_val = if match_raw.len() > 2 {
                parse_json_str_ref(&match_raw, json!({}))
            } else {
                json!({})
            };
            let comm_raw: String = row.get::<_, Option<String>>(30)?.unwrap_or_default();
            let commute = if comm_raw.len() > 2 {
                parse_json_str_ref(&comm_raw, json!({}))
            } else {
                json!({})
            };
            let chat_raw: String = row.get::<_, Option<String>>(34)?.unwrap_or_default();
            let chat_messages = if chat_raw.len() > 2 {
                parse_json_str_ref(&chat_raw, json!([]))
            } else {
                json!([])
            };
            let meta_raw: String = row.get::<_, Option<String>>(39)?.unwrap_or_default();
            let external_meta = if meta_raw.len() > 2 {
                parse_json_str_ref(&meta_raw, json!({}))
            } else {
                json!({})
            };
            let welfare_tags = external_meta
                .get("welfare_tags")
                .cloned()
                .unwrap_or_else(|| json!([]));
            let work_time_hint = external_meta
                .get("work_time_hint")
                .cloned()
                .unwrap_or_else(|| json!(""));
            let image_delivery: String = row.get::<_, Option<String>>(44)?.unwrap_or_else(|| "NONE".to_string());
            let company_report_ready: bool = row.get::<_, i64>(45).unwrap_or(0) != 0;

            Ok(json!({
                "id": row.get::<_, i64>(0)?,
                "external_id": row.get::<_, Option<String>>(1)?,
                "job_title": row.get::<_, String>(2)?,
                "company_name": row.get::<_, String>(3)?,
                "normalized_company": row.get::<_, String>(4)?,
                "scale": row.get::<_, String>(5)?,
                "financing": row.get::<_, String>(6)?,
                "industry": row.get::<_, String>(7)?,
                "city": row.get::<_, String>(8)?,
                "recruiter_title": row.get::<_, String>(9)?,
                "recruiter_name": row.get::<_, String>(10)?,
                "recruiter_active": row.get::<_, String>(11)?,
                "salary_range": row.get::<_, String>(12)?,
                "experience_req": row.get::<_, String>(13)?,
                "education_req": row.get::<_, String>(14)?,
                "jd_text": row.get::<_, String>(15)?,
                "job_url": row.get::<_, String>(16)?,
                "source_profile_id": row.get::<_, String>(17)?,
                "risk_score": row.get::<_, i64>(18)?,
                "zone": row.get::<_, String>(19)?,
                "recommended_track": row.get::<_, String>(20)?,
                "manual_track": row.get::<_, Option<String>>(21)?,
                "match_score": row.get::<_, i64>(22)?,
                "match": match_val,
                "matched_query": row.get::<_, String>(24)?,
                "apply_advice": row.get::<_, String>(25)?,
                "filter_status": row.get::<_, String>(26)?,
                "filter_reason": row.get::<_, String>(27)?,
                "work_address": row.get::<_, String>(28)?,
                "area_district": row.get::<_, String>(29)?,
                "commute": commute,
                "status": row.get::<_, String>(31)?,
                "notes": row.get::<_, String>(32)?,
                "assigned_profile_id": row.get::<_, Option<String>>(33)?,
                "chat_messages": chat_messages,
                "boss_unread_count": row.get::<_, i64>(35)?,
                "boss_stage": row.get::<_, String>(36)?,
                "is_favorite": row.get::<_, i64>(37)? != 0,
                "platform": row.get::<_, String>(38)?,
                "external_meta": external_meta,
                "welfare_tags": welfare_tags,
                "work_time_hint": work_time_hint,
                "platform_stage": row.get::<_, String>(40)?,
                "last_synced_at": row.get::<_, String>(41)?,
                "created_at": row.get::<_, String>(42)?,
                "updated_at": row.get::<_, String>(43)?,
                "tailored_resume": { "image_delivery": image_delivery },
                "company_report_ready": company_report_ready,
                "customer_brand": row.get::<_, String>(46)?,
                "customer_address": row.get::<_, String>(47)?,
            }))
        }) else {
            return out;
        };
        for r in rows.flatten() {
            out.push(r);
        }
        out
    }

    fn filter_jobs_vec(mut jobs: Vec<Value>, filter: &JobFilter, ignore_city: bool) -> Vec<Value> {
        let search_lc = filter.search.trim().to_lowercase();
        let zone_f = filter.zone.trim();
        let status_f = filter.status.trim();
        let filter_status_f = filter.filter_status.trim();
        let track_f = filter.track.trim();
        let city_f = filter.city.trim();
        let platform_f = filter.platform.trim();

        jobs.retain(|j| {
            if !zone_f.is_empty() && zone_f != "ALL" {
                if j.get("zone").and_then(|v| v.as_str()).unwrap_or("") != zone_f {
                    return false;
                }
            }
            if !status_f.is_empty() && status_f != "ALL" {
                let st = j.get("status").and_then(|v| v.as_str()).unwrap_or("");
                if status_f == "CONTACTED_ALL" {
                    if !matches!(st, "PREPARED" | "DELIVERED" | "CONTACTED" | "REPLIED" | "INTERVIEW") {
                        return false;
                    }
                } else if st != status_f {
                    return false;
                }
            }
            if !filter_status_f.is_empty() && filter_status_f != "ALL" {
                let fs = j.get("filter_status").and_then(|v| v.as_str()).unwrap_or("PASS");
                if fs != filter_status_f {
                    return false;
                }
            }
            if !track_f.is_empty() && track_f != "ALL" {
                let t = j
                    .get("manual_track")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .or_else(|| j.get("recommended_track").and_then(|v| v.as_str()))
                    .unwrap_or("");
                if t != track_f {
                    return false;
                }
            }
            if !platform_f.is_empty() && platform_f != "ALL" {
                if j.get("platform").and_then(|v| v.as_str()).unwrap_or("boss") != platform_f {
                    return false;
                }
            }
            if filter.favorite_only && !j.get("is_favorite").and_then(|v| v.as_bool()).unwrap_or(false) {
                return false;
            }
            if filter.voice_only && !is_voice_outbound_job(j) {
                return false;
            }
            if !ignore_city && !city_f.is_empty() && city_f != "ALL" {
                let c = j.get("city").and_then(|v| v.as_str()).unwrap_or("");
                if !c.contains(city_f) {
                    return false;
                }
            }
            if filter.salary_min_k > 0 {
                let sal = j.get("salary_range").and_then(|v| v.as_str()).unwrap_or("");
                if let Some(max_k) = crate::matcher::parse_salary_range_k(sal).max {
                    if max_k < filter.salary_min_k as f64 {
                        return false;
                    }
                }
            }
            if filter.max_commute_min > 0 {
                if let Some(mins) = j
                    .get("commute")
                    .and_then(|c| c.get("minutes"))
                    .and_then(|v| v.as_i64())
                {
                    if mins > filter.max_commute_min {
                        return false;
                    }
                }
            }
            if !search_lc.is_empty() {
                let hay = format!(
                    "{} {} {} {} {} {}",
                    j.get("job_title").and_then(|v| v.as_str()).unwrap_or(""),
                    j.get("company_name").and_then(|v| v.as_str()).unwrap_or(""),
                    j.get("city").and_then(|v| v.as_str()).unwrap_or(""),
                    j.get("matched_query").and_then(|v| v.as_str()).unwrap_or(""),
                    j.get("jd_text").and_then(|v| v.as_str()).unwrap_or(""),
                    j.get("notes").and_then(|v| v.as_str()).unwrap_or(""),
                )
                .to_lowercase();
                if !hay.contains(&search_lc) {
                    return false;
                }
            }
            true
        });

        if filter.limit > 0 && jobs.len() > filter.limit {
            jobs.truncate(filter.limit);
        }
        jobs
    }

    pub fn upsert_job(&self, job: &Value) -> Result<(i64, bool), String> {
        let conn = self.conn.lock().unwrap();
        let now = now_iso();

        let ext_id = job
            .get("external_id")
            .and_then(|v| v.as_str())
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(String::from);
        let job_title = job.get("job_title").and_then(|v| v.as_str()).unwrap_or("").trim();
        let company_name = job.get("company_name").and_then(|v| v.as_str()).unwrap_or("").trim();
        let norm_company = {
            let explicit = job
                .get("normalized_company")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if explicit.is_empty() {
                normalize_company_name(company_name)
            } else {
                explicit.to_string()
            }
        };
        let platform = job
            .get("platform")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("boss");

        let existing_id: Option<i64> = if let Some(ref eid) = ext_id {
            conn.query_row("SELECT id FROM jobs WHERE external_id = ?1", params![eid], |r| r.get(0))
                .optional()
                .unwrap_or(None)
        } else {
            None
        }
        .or_else(|| {
            if !norm_company.is_empty() && !job_title.is_empty() {
                conn.query_row(
                    "SELECT id FROM jobs WHERE normalized_company = ?1 AND lower(trim(job_title)) = lower(trim(?2)) AND platform = ?3 LIMIT 1",
                    params![norm_company, job_title, platform],
                    |r| r.get(0),
                )
                .optional()
                .unwrap_or(None)
            } else {
                None
            }
        });

        let parsed_json = serde_json::to_string(job.get("parsed").unwrap_or(&json!({}))).unwrap_or_else(|_| "{}".to_string());
        let evidence_json = serde_json::to_string(job.get("evidence").unwrap_or(&json!([]))).unwrap_or_else(|_| "[]".to_string());
        let match_json = serde_json::to_string(job.get("match").unwrap_or(&json!({}))).unwrap_or_else(|_| "{}".to_string());
        let tailored_json = serde_json::to_string(job.get("tailored_resume").unwrap_or(&json!({}))).unwrap_or_else(|_| "{}".to_string());
        let commute_json = serde_json::to_string(job.get("commute").unwrap_or(&json!({}))).unwrap_or_else(|_| "{}".to_string());
        let external_meta_json = serde_json::to_string(&merged_external_meta(job)).unwrap_or_else(|_| "{}".to_string());
        let intel_json = serde_json::to_string(
            job.get("intel_json")
                .or_else(|| job.get("intel"))
                .unwrap_or(&json!({})),
        )
        .unwrap_or_else(|_| "{}".to_string());

        let s = |k: &str| job.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();

        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        let result = if let Some(id) = existing_id {
            conn.execute(
                "UPDATE jobs SET
                    external_id = COALESCE(?1, external_id),
                    job_title = CASE WHEN ?2 != '' THEN ?2 ELSE job_title END,
                    company_name = CASE WHEN ?3 != '' THEN ?3 ELSE company_name END,
                    normalized_company = CASE WHEN ?4 != '' THEN ?4 ELSE normalized_company END,
                    scale = CASE WHEN ?5 != '' THEN ?5 ELSE scale END,
                    financing = CASE WHEN ?6 != '' THEN ?6 ELSE financing END,
                    industry = CASE WHEN ?7 != '' THEN ?7 ELSE industry END,
                    city = CASE WHEN ?8 != '' THEN ?8 ELSE city END,
                    recruiter_title = CASE WHEN ?9 != '' THEN ?9 ELSE recruiter_title END,
                    recruiter_name = CASE WHEN ?10 != '' THEN ?10 ELSE recruiter_name END,
                    recruiter_active = CASE WHEN ?11 != '' THEN ?11 ELSE recruiter_active END,
                    salary_range = CASE WHEN ?12 != '' THEN ?12 ELSE salary_range END,
                    experience_req = CASE WHEN ?13 != '' THEN ?13 ELSE experience_req END,
                    education_req = CASE WHEN ?14 != '' THEN ?14 ELSE education_req END,
                    jd_text = CASE WHEN length(?15) > length(jd_text) THEN ?15 ELSE jd_text END,
                    company_intro = CASE WHEN length(?16) > length(company_intro) THEN ?16 ELSE company_intro END,
                    job_url = CASE WHEN ?17 != '' THEN ?17 ELSE job_url END,
                    parsed_json = CASE WHEN ?18 != '{}' THEN ?18 ELSE parsed_json END,
                    risk_score = ?19,
                    zone = ?20,
                    recommended_track = ?21,
                    evidence_json = ?22,
                    intel_summary = CASE WHEN ?23 != '' THEN ?23 ELSE intel_summary END,
                    match_score = ?24,
                    match_json = ?25,
                    tailored_resume_json = ?26,
                    matched_query = CASE WHEN ?27 != '' THEN ?27 ELSE matched_query END,
                    apply_advice = ?28,
                    filter_status = CASE WHEN filter_status = 'MANUAL_KEPT' THEN 'MANUAL_KEPT' ELSE ?29 END,
                    filter_reason = CASE WHEN filter_status = 'MANUAL_KEPT' THEN filter_reason ELSE ?30 END,
                    work_address = CASE WHEN ?31 != '' THEN ?31 ELSE work_address END,
                    area_district = CASE WHEN ?32 != '' THEN ?32 ELSE area_district END,
                    longitude = COALESCE(?33, longitude),
                    latitude = COALESCE(?34, latitude),
                    customer_brand = CASE WHEN ?35 != '' THEN ?35 ELSE customer_brand END,
                    commute_json = CASE WHEN ?36 != '{}' THEN ?36 ELSE commute_json END,
                    platform = ?37,
                    platform_stage = CASE WHEN ?38 != '' THEN ?38 ELSE platform_stage END,
                    external_meta_json = CASE WHEN ?39 != '{}' THEN ?39 ELSE external_meta_json END,
                    intel_json = CASE WHEN ?42 != '{}' THEN ?42 ELSE intel_json END,
                    last_synced_at = CASE WHEN ?40 != '' THEN ?40 ELSE last_synced_at END,
                    updated_at = ?41
                 WHERE id = ?43",
                params![
                    ext_id,
                    job_title,
                    company_name,
                    norm_company,
                    s("scale"),
                    s("financing"),
                    s("industry"),
                    s("city"),
                    s("recruiter_title"),
                    s("recruiter_name"),
                    s("recruiter_active"),
                    s("salary_range"),
                    s("experience_req"),
                    s("education_req"),
                    s("jd_text"),
                    s("company_intro"),
                    s("job_url"),
                    parsed_json,
                    job.get("risk_score").and_then(|v| v.as_i64()).unwrap_or(10),
                    job.get("zone").and_then(|v| v.as_str()).unwrap_or("GREEN"),
                    job.get("recommended_track").and_then(|v| v.as_str()).unwrap_or("常规直投"),
                    evidence_json,
                    s("intel_summary"),
                    job.get("match_score").and_then(|v| v.as_i64()).unwrap_or(0),
                    match_json,
                    tailored_json,
                    s("matched_query"),
                    job.get("apply_advice").and_then(|v| v.as_str()).unwrap_or("REVISE_FIRST"),
                    job.get("filter_status").and_then(|v| v.as_str()).unwrap_or("PASS"),
                    s("filter_reason"),
                    s("work_address"),
                    s("area_district"),
                    job.get("longitude").and_then(|v| v.as_f64()),
                    job.get("latitude").and_then(|v| v.as_f64()),
                    s("customer_brand"),
                    commute_json,
                    platform,
                    s("platform_stage"),
                    external_meta_json,
                    s("last_synced_at"),
                    now,
                    intel_json,
                    id,
                ],
            )
            .map_err(|e| format!("update job failed: {e}"))?;
            (id, false)
        } else {
            conn.execute(
                "INSERT INTO jobs (
                    external_id, job_title, company_name, normalized_company, scale, financing, industry, city,
                    recruiter_title, recruiter_name, recruiter_active, salary_range, experience_req, education_req,
                    jd_text, company_intro, job_url, source_profile_id, parsed_json, risk_score, zone, recommended_track,
                    manual_track, assigned_profile_id, evidence_json, intel_summary, match_score, match_json,
                    tailored_resume_json, matched_query, apply_advice, filter_status, filter_reason, work_address,
                    area_district, longitude, latitude, customer_brand, commute_json, custom_greeting, status, notes,
                    is_favorite, platform, platform_stage, external_meta_json, last_synced_at, created_at, updated_at
                    , intel_json
                ) VALUES (
                    ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8,
                    ?9, ?10, ?11, ?12, ?13, ?14,
                    ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22,
                    ?23, ?24, ?25, ?26, ?27, ?28,
                    ?29, ?30, ?31, ?32, ?33, ?34,
                    ?35, ?36, ?37, ?38, ?39, ?40, ?41, ?42,
                    ?43, ?44, ?45, ?46, ?47, ?48, ?49, ?50
                )",
                params![
                    ext_id,
                    job_title,
                    company_name,
                    norm_company,
                    s("scale"),
                    s("financing"),
                    s("industry"),
                    s("city"),
                    s("recruiter_title"),
                    s("recruiter_name"),
                    s("recruiter_active"),
                    s("salary_range"),
                    s("experience_req"),
                    s("education_req"),
                    s("jd_text"),
                    s("company_intro"),
                    s("job_url"),
                    s("source_profile_id"),
                    parsed_json,
                    job.get("risk_score").and_then(|v| v.as_i64()).unwrap_or(10),
                    job.get("zone").and_then(|v| v.as_str()).unwrap_or("GREEN"),
                    job.get("recommended_track").and_then(|v| v.as_str()).unwrap_or("常规直投"),
                    job.get("manual_track").and_then(|v| v.as_str()),
                    job.get("assigned_profile_id").and_then(|v| v.as_str()),
                    evidence_json,
                    s("intel_summary"),
                    job.get("match_score").and_then(|v| v.as_i64()).unwrap_or(0),
                    match_json,
                    tailored_json,
                    s("matched_query"),
                    job.get("apply_advice").and_then(|v| v.as_str()).unwrap_or("REVISE_FIRST"),
                    job.get("filter_status").and_then(|v| v.as_str()).unwrap_or("PASS"),
                    s("filter_reason"),
                    s("work_address"),
                    s("area_district"),
                    job.get("longitude").and_then(|v| v.as_f64()),
                    job.get("latitude").and_then(|v| v.as_f64()),
                    s("customer_brand"),
                    commute_json,
                    s("custom_greeting"),
                    job.get("status").and_then(|v| v.as_str()).unwrap_or("NEW"),
                    s("notes"),
                    if job.get("is_favorite").and_then(|v| v.as_bool()).unwrap_or(false) { 1i64 } else { 0i64 },
                    platform,
                    s("platform_stage"),
                    external_meta_json,
                    s("last_synced_at"),
                    now,
                    now,
                    intel_json,
                ],
            )
            .map_err(|e| format!("insert job failed: {e}"))?;
            (conn.last_insert_rowid(), true)
        };
        crate::job_sections::refresh(&tx, result.0).map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(result)
    }

    pub fn update_job_fields(&self, id: i64, patch: &Map<String, Value>) -> Result<Option<Value>, String> {
        {
            let conn = self.conn.lock().unwrap();
            let now = now_iso();
            let allowed_str = [
                "manual_track",
                "recommended_track",
                "zone",
                "custom_greeting",
                "status",
                "notes",
                "assigned_profile_id",
                "filter_status",
                "filter_reason",
                "work_address",
                "area_district",
                "customer_brand",
                "intel_summary",
                "apply_advice",
                "boss_stage",
                "platform_stage",
                "last_synced_at",
                "jd_text",
                "company_intro",
                "recruiter_active",
            ];
            let mut sets = vec!["updated_at = ?".to_string()];
            let mut vals: Vec<SqlValue> = vec![SqlValue::Text(now)];

            for (k, v) in patch {
                if allowed_str.contains(&k.as_str()) {
                    sets.push(format!("{} = ?", k));
                    match v {
                        Value::Null => vals.push(SqlValue::Null),
                        Value::String(s) => vals.push(SqlValue::Text(s.clone())),
                        other => vals.push(SqlValue::Text(other.to_string())),
                    }
                } else if k == "risk_score" || k == "match_score" || k == "boss_unread_count" {
                    sets.push(format!("{} = ?", k));
                    vals.push(SqlValue::Integer(v.as_i64().unwrap_or(0)));
                } else if k == "is_favorite" {
                    sets.push("is_favorite = ?".to_string());
                    let b = v.as_bool().unwrap_or_else(|| v.as_i64().unwrap_or(0) != 0);
                    vals.push(SqlValue::Integer(if b { 1 } else { 0 }));
                } else if k == "longitude" || k == "latitude" {
                    sets.push(format!("{} = ?", k));
                    if let Some(f) = v.as_f64() {
                        vals.push(SqlValue::Real(f));
                    } else {
                        vals.push(SqlValue::Null);
                    }
                } else if k == "evidence" {
                    sets.push("evidence_json = ?".to_string());
                    vals.push(SqlValue::Text(serde_json::to_string(v).unwrap_or_else(|_| "[]".into())));
                } else if k == "match" {
                    sets.push("match_json = ?".to_string());
                    vals.push(SqlValue::Text(serde_json::to_string(v).unwrap_or_else(|_| "{}".into())));
                } else if k == "intel" || k == "intel_json" {
                    sets.push("intel_json = ?".to_string());
                    vals.push(SqlValue::Text(serde_json::to_string(v).unwrap_or_else(|_| "{}".into())));
                } else if k == "tailored_resume" {
                    sets.push("tailored_resume_json = ?".to_string());
                    vals.push(SqlValue::Text(serde_json::to_string(v).unwrap_or_else(|_| "{}".into())));
                } else if k == "commute" {
                    sets.push("commute_json = ?".to_string());
                    vals.push(SqlValue::Text(serde_json::to_string(v).unwrap_or_else(|_| "{}".into())));
                } else if k == "chat_messages" {
                    sets.push("chat_messages_json = ?".to_string());
                    vals.push(SqlValue::Text(serde_json::to_string(v).unwrap_or_else(|_| "[]".into())));
                }
            }

            vals.push(SqlValue::Integer(id));
            let sql = format!("UPDATE jobs SET {} WHERE id = ?", sets.join(", "));
            let params_ref: Vec<&dyn rusqlite::ToSql> =
                vals.iter().map(|v| v as &dyn rusqlite::ToSql).collect();
            let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
            tx.execute(&sql, params_ref.as_slice())
                .map_err(|e| format!("update_job_fields failed: {e}"))?;
            if patch.contains_key("jd_text") {
                crate::job_sections::refresh(&tx, id).map_err(|e| e.to_string())?;
            }
            tx.commit().map_err(|e| e.to_string())?;
        }
        Ok(self.get_job_by_id(id))
    }

    pub fn batch_set_favorite(&self, ids: &[i64], is_favorite: bool) -> Result<usize, String> {
        let conn = self.conn.lock().unwrap();
        let now = now_iso();
        let fav_int = if is_favorite { 1i64 } else { 0i64 };
        let mut count = 0usize;
        for &id in ids {
            count += conn
                .execute(
                    "UPDATE jobs SET is_favorite = ?1, updated_at = ?2 WHERE id = ?3",
                    params![fav_int, now, id],
                )
                .unwrap_or(0);
        }
        Ok(count)
    }

    pub fn batch_override_filter(&self, ids: &[i64], filter_status: &str) -> Result<usize, String> {
        let conn = self.conn.lock().unwrap();
        let now = now_iso();
        let mut count = 0usize;
        for &id in ids {
            count += conn
                .execute(
                    "UPDATE jobs SET filter_status = ?1, updated_at = ?2 WHERE id = ?3",
                    params![filter_status, now, id],
                )
                .unwrap_or(0);
        }
        Ok(count)
    }

    fn insert_delivery_log_on(conn: &Connection, log: &Value, now: &str) -> Result<i64, String> {
        let job_id = log.get("job_id").and_then(|v| v.as_i64()).unwrap_or(0);
        let company_name = log.get("company_name").and_then(|v| v.as_str()).unwrap_or("");
        let norm_company = {
            let n = log.get("normalized_company").and_then(|v| v.as_str()).unwrap_or("");
            if n.is_empty() { normalize_company_name(company_name) } else { n.to_string() }
        };
        let track_key = log.get("track_key").and_then(|v| v.as_str()).unwrap_or("primary");
        let profile_id = log.get("profile_id").and_then(|v| v.as_str()).unwrap_or(DEFAULT_PROFILE_ID);
        let action = log.get("action").and_then(|v| v.as_str()).unwrap_or("GREET");
        let greeting_text = log.get("greeting_text").and_then(|v| v.as_str()).unwrap_or("");
        let status = log.get("status").and_then(|v| v.as_str()).unwrap_or("SENT");
        let detail = log.get("detail").and_then(|v| v.as_str()).unwrap_or("");
        let job_title = log.get("job_title").and_then(|v| v.as_str()).unwrap_or("");
        let text_sent = if log.get("text_sent").and_then(|v| v.as_bool()).unwrap_or(false) { 1i64 } else { 0i64 };
        let image_sent = if log.get("image_sent").and_then(|v| v.as_bool()).unwrap_or(false) { 1i64 } else { 0i64 };
        let image_status = log.get("image_status").and_then(|v| v.as_str()).unwrap_or("NONE");
        let platform = log.get("platform").and_then(|v| v.as_str()).unwrap_or("boss");
        let proof_json = serde_json::to_string(log.get("proof").unwrap_or(&json!({}))).unwrap_or_else(|_| "{}".into());
        let hr_key = log
            .get("hr_key")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| {
                log.get("proof")
                    .and_then(|p| p.get("hr_key"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string()
            });

        conn.execute(
            "INSERT INTO delivery_logs (job_id, company_name, normalized_company, track_key, profile_id, action, greeting_text, status, detail, job_title, text_sent, image_sent, image_status, platform, proof_json, hr_key, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)",
            params![
                job_id, company_name, norm_company, track_key, profile_id, action, greeting_text, status, detail,
                job_title, text_sent, image_sent, image_status, platform, proof_json, hr_key, now
            ],
        )
        .map_err(|e| format!("insert_delivery_log failed: {e}"))?;
        Ok(conn.last_insert_rowid())
    }

    pub fn insert_delivery_log(&self, log: &Value) -> Result<i64, String> {
        let conn = self.conn.lock().unwrap();
        let now = now_iso();
        Self::insert_delivery_log_on(&conn, log, &now)
    }

    pub fn list_delivery_logs(&self, limit: usize) -> Vec<Value> {
        let conn = self.conn.lock().unwrap();
        let mut out = Vec::new();
        let Ok(mut stmt) = conn.prepare(
            "SELECT id, job_id, company_name, normalized_company, track_key, profile_id, action, greeting_text, status, detail, job_title, text_sent, image_sent, image_status, platform, proof_json, created_at
             FROM delivery_logs ORDER BY id DESC LIMIT ?1",
        ) else {
            return out;
        };
        if let Ok(rows) = stmt.query_map(params![limit as i64], |row| {
            Ok(json!({
                "id": row.get::<_, i64>(0)?,
                "job_id": row.get::<_, i64>(1)?,
                "company_name": row.get::<_, String>(2)?,
                "normalized_company": row.get::<_, String>(3)?,
                "track_key": row.get::<_, String>(4)?,
                "profile_id": row.get::<_, String>(5)?,
                "action": row.get::<_, String>(6)?,
                "greeting_text": row.get::<_, String>(7)?,
                "status": row.get::<_, String>(8)?,
                "detail": row.get::<_, String>(9)?,
                "job_title": row.get::<_, String>(10)?,
                "text_sent": row.get::<_, i64>(11)? != 0,
                "image_sent": row.get::<_, i64>(12)? != 0,
                "image_status": row.get::<_, String>(13)?,
                "platform": row.get::<_, String>(14)?,
                "proof": parse_json_str(row.get(15).ok(), json!({})),
                "created_at": row.get::<_, String>(16)?,
            }))
        }) {
            for r in rows.flatten() {
                out.push(r);
            }
        }
        out
    }

    /// 按岗位、公司、HR（哈希）查非草稿投递记录；仅返回判定所需字段，不回传招呼原文。
    pub fn find_greeting_conflict(
        &self,
        job_id: i64,
        company_name: &str,
        hr_key: &str,
        include_draft: bool,
    ) -> Option<Value> {
        let conn = self.conn.lock().unwrap();
        let company = company_name.trim();
        let norm = normalize_company_name(company);
        let hr = hr_key.trim();
        let status_clause = if include_draft { "1=1" } else { "status != 'DRAFT'" };
        let sql = format!(
            "SELECT id, job_id, status, action, profile_id, created_at,
                    CASE WHEN job_id = ?1 THEN 'job'
                         WHEN (?2 != '' AND normalized_company = ?2) OR (?3 != '' AND company_name = ?3) THEN 'company'
                         ELSE 'hr' END AS scope
             FROM delivery_logs
             WHERE {status_clause}
               AND (job_id = ?1
                 OR (?2 != '' AND normalized_company = ?2)
                 OR (?3 != '' AND company_name = ?3)
                 OR (?4 != '' AND hr_key = ?4))
             ORDER BY CASE WHEN job_id = ?1 THEN 0
                           WHEN (?2 != '' AND normalized_company = ?2) OR (?3 != '' AND company_name = ?3) THEN 1
                           ELSE 2 END, id DESC
             LIMIT 1"
        );
        conn.query_row(&sql, params![job_id, norm, company, hr], |row| {
            Ok(json!({
                "id": row.get::<_, i64>(0)?,
                "job_id": row.get::<_, i64>(1)?,
                "status": row.get::<_, String>(2)?,
                "action": row.get::<_, String>(3)?,
                "profile_id": row.get::<_, String>(4)?,
                "created_at": row.get::<_, String>(5)?,
                "scope": row.get::<_, String>(6)?,
            }))
        })
        .optional()
        .unwrap_or(None)
    }

    fn normalize_first_greeting_image_fields(
        image_sent: bool,
        image_status: &str,
        allow_unknown_status: bool,
    ) -> Result<(&'static str, i64), String> {
        let status = image_status.trim();
        match (image_sent, status) {
            (true, "SENT") => Ok(("SENT", 1)),
            (false, "NONE") => Ok(("NONE", 0)),
            (false, "UNKNOWN") if allow_unknown_status => Ok(("UNKNOWN", 0)),
            _ => Err("图片回执字段不一致，拒绝写入".into()),
        }
    }

    /// 自动首招呼仅在脚本核实 SENT 后调用：事务更新岗位为已沟通，并把待确认记录改为真实原文/时间。
    pub fn commit_first_greeting_sent(
        &self,
        job_id: i64,
        log_id: i64,
        profile_id: &str,
        greeting_text: &str,
        hr_key: &str,
        detail: &str,
    ) -> Result<Value, String> {
        self.commit_first_greeting_sent_with_image(
            job_id,
            log_id,
            profile_id,
            greeting_text,
            hr_key,
            detail,
            false,
            "NONE",
        )
    }

    /// 自动首招呼事务回写：同时持久化真实图片发送结果（true/SENT 或 false/NONE）。
    pub fn commit_first_greeting_sent_with_image(
        &self,
        job_id: i64,
        log_id: i64,
        profile_id: &str,
        greeting_text: &str,
        hr_key: &str,
        detail: &str,
        image_sent: bool,
        image_status: &str,
    ) -> Result<Value, String> {
        let text = greeting_text.trim();
        if text.is_empty() {
            return Err("首招呼原文为空，拒绝写入送达".into());
        }
        let (image_status, image_sent_flag) =
            Self::normalize_first_greeting_image_fields(image_sent, image_status, false)?;
        let conn = self.conn.lock().unwrap();
        let now = now_iso();
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        let job_updated = tx
            .execute(
                "UPDATE jobs SET
                    status = CASE WHEN status IN ('REPLIED', 'INTERVIEW') THEN status ELSE 'DELIVERED' END,
                    platform_stage = CASE WHEN platform_stage = '' THEN '已沟通' ELSE platform_stage END,
                    boss_stage = CASE WHEN boss_stage = '' THEN 'CHATTING' ELSE boss_stage END,
                    custom_greeting = CASE WHEN custom_greeting = '' THEN ?1 ELSE custom_greeting END,
                    assigned_profile_id = ?2,
                    updated_at = ?3
                 WHERE id = ?4",
                params![text, profile_id, now, job_id],
            )
            .map_err(|e| format!("commit_first_greeting_sent job failed: {e}"))?;
        if job_updated != 1 {
            return Err("首招呼回写失败：岗位不存在".into());
        }
        let proof = json!({
            "source": "auto_greet",
            "hr_key": hr_key,
            "outcome": "SENT",
        });
        let proof_json = serde_json::to_string(&proof).unwrap_or_else(|_| "{}".into());
        let log_updated = tx
            .execute(
                "UPDATE delivery_logs
                 SET status = 'SENT', greeting_text = ?1, text_sent = 1, image_sent = ?8, image_status = ?9,
                     detail = ?2, hr_key = ?3, proof_json = ?4, created_at = ?5
                 WHERE id = ?6 AND job_id = ?7 AND action = 'FIRST_GREETING' AND status = 'PENDING'",
                params![text, detail, hr_key, proof_json, now, log_id, job_id, image_sent_flag, image_status],
            )
            .map_err(|e| format!("commit_first_greeting_sent log failed: {e}"))?;
        if log_updated != 1 {
            return Err("首招呼回写失败：待确认记录不存在或已变化".into());
        }
        tx.commit()
            .map_err(|e| format!("commit_first_greeting_sent commit failed: {e}"))?;
        Ok(json!({
            "job_id": job_id,
            "log_id": log_id,
            "status": "SENT",
            "image_sent": image_sent,
            "image_status": image_status,
            "sent_at": now,
        }))
    }

    /// 未确认回执：不改岗位状态，不写入原文，仅把待确认记录锁成 UNKNOWN 以阻止直接重发。
    pub fn mark_first_greeting_unknown(
        &self,
        job_id: i64,
        log_id: i64,
        hr_key: &str,
        detail: &str,
    ) -> Result<(), String> {
        self.mark_first_greeting_unknown_with_image(job_id, log_id, hr_key, detail, false, "NONE")
    }

    /// 未确认回执（含真实图片状态）：保留锁并持久化 image_sent/image_status，阻止直接重发。
    pub fn mark_first_greeting_unknown_with_image(
        &self,
        job_id: i64,
        log_id: i64,
        hr_key: &str,
        detail: &str,
        image_sent: bool,
        image_status: &str,
    ) -> Result<(), String> {
        let (image_status, image_sent_flag) =
            Self::normalize_first_greeting_image_fields(image_sent, image_status, true)?;
        let conn = self.conn.lock().unwrap();
        let proof = json!({
            "source": "auto_greet",
            "hr_key": hr_key,
            "outcome": "UNKNOWN",
        });
        let proof_json = serde_json::to_string(&proof).unwrap_or_else(|_| "{}".into());
        let changed = conn
            .execute(
                "UPDATE delivery_logs
                 SET status = 'UNKNOWN', greeting_text = '', text_sent = 0, image_sent = ?1, image_status = ?2,
                     detail = ?3, hr_key = ?4, proof_json = ?5
                 WHERE id = ?6 AND job_id = ?7 AND action = 'FIRST_GREETING' AND status = 'PENDING'",
                params![image_sent_flag, image_status, detail, hr_key, proof_json, log_id, job_id],
            )
            .map_err(|e| format!("mark_first_greeting_unknown failed: {e}"))?;
        if changed != 1 {
            return Err("未找到待确认的首招呼记录".into());
        }
        Ok(())
    }

    pub fn insert_patrol_run(&self, run: &Value) -> Result<i64, String> {
        let conn = self.conn.lock().unwrap();
        let now = now_iso();
        let today = today_date_str();
        conn.execute(
            "INSERT INTO patrol_runs (run_date, mode, profiles_json, keywords_json, planned_quota, scanned_count, new_count, kept_count, filtered_count, status, summary, details_json, started_at, finished_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            params![
                run.get("run_date").and_then(|v| v.as_str()).unwrap_or(&today),
                run.get("mode").and_then(|v| v.as_str()).unwrap_or("PATROL"),
                serde_json::to_string(run.get("profiles").unwrap_or(&json!([]))).unwrap_or_else(|_| "[]".into()),
                serde_json::to_string(run.get("keywords").unwrap_or(&json!([]))).unwrap_or_else(|_| "[]".into()),
                run.get("planned_quota").and_then(|v| v.as_i64()).unwrap_or(0),
                run.get("scanned_count").and_then(|v| v.as_i64()).unwrap_or(0),
                run.get("new_count").and_then(|v| v.as_i64()).unwrap_or(0),
                run.get("kept_count").and_then(|v| v.as_i64()).unwrap_or(0),
                run.get("filtered_count").and_then(|v| v.as_i64()).unwrap_or(0),
                run.get("status").and_then(|v| v.as_str()).unwrap_or("OK"),
                run.get("summary").and_then(|v| v.as_str()).unwrap_or(""),
                serde_json::to_string(run.get("details").unwrap_or(&json!([]))).unwrap_or_else(|_| "[]".into()),
                run.get("started_at").and_then(|v| v.as_str()).unwrap_or(&now),
                run.get("finished_at").and_then(|v| v.as_str()).unwrap_or(&now),
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(conn.last_insert_rowid())
    }

    pub fn update_patrol_run_summary(&self, id: i64, summary: &str) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE patrol_runs SET summary = ?1 WHERE id = ?2",
            params![summary, id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn list_patrol_runs(&self, limit: usize) -> Vec<Value> {
        let conn = self.conn.lock().unwrap();
        let mut out = Vec::new();
        let Ok(mut stmt) = conn.prepare(
            "SELECT id, run_date, mode, profiles_json, keywords_json, planned_quota, scanned_count, new_count, kept_count, filtered_count, status, summary, details_json, started_at, finished_at
             FROM patrol_runs ORDER BY id DESC LIMIT ?1",
        ) else {
            return out;
        };
        if let Ok(rows) = stmt.query_map(params![limit as i64], |row| {
            Ok(json!({
                "id": row.get::<_, i64>(0)?,
                "run_date": row.get::<_, String>(1)?,
                "mode": row.get::<_, String>(2)?,
                "profiles": parse_json_str(row.get(3).ok(), json!([])),
                "keywords": parse_json_str(row.get(4).ok(), json!([])),
                "planned_quota": row.get::<_, i64>(5)?,
                "scanned_count": row.get::<_, i64>(6)?,
                "new_count": row.get::<_, i64>(7)?,
                "kept_count": row.get::<_, i64>(8)?,
                "filtered_count": row.get::<_, i64>(9)?,
                "status": row.get::<_, String>(10)?,
                "summary": row.get::<_, String>(11)?,
                "details": parse_json_str(row.get(12).ok(), json!([])),
                "started_at": row.get::<_, String>(13)?,
                "finished_at": row.get::<_, String>(14)?,
            }))
        }) {
            for r in rows.flatten() {
                out.push(r);
            }
        }
        out
    }

    pub fn get_scrape_telemetry(&self) -> Value {
        let all_jobs = self.get_jobs_for_state();
        self.get_scrape_telemetry_from_jobs(&all_jobs)
    }

    pub fn get_scrape_telemetry_from_jobs(&self, all_jobs: &[Value]) -> Value {
        let settings = self.get_settings();
        let kws = crate::profiles::parse_keyword_list(
            settings.get("watchlist_keywords").map(|s| s.as_str()).unwrap_or("[]"),
        );
        let max_per_kw = settings
            .get("scrape_max_jobs")
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(5)
            .clamp(1, 25);
        let planned_quota = (kws.len() as i64) * max_per_kw;
        let today = today_date_str();

        let runs = self.list_patrol_runs(50);
        let today_runs: Vec<&Value> = runs
            .iter()
            .filter(|r| r.get("run_date").and_then(|v| v.as_str()) == Some(&today))
            .collect();
        let today_scanned: i64 = today_runs
            .iter()
            .map(|r| r.get("scanned_count").and_then(|v| v.as_i64()).unwrap_or(0))
            .sum();
        let today_patrol_runs: Vec<&&Value> = today_runs
            .iter()
            .filter(|r| r.get("mode").and_then(|v| v.as_str()) == Some("PATROL"))
            .collect();
        let today_patrol_scanned: i64 = today_patrol_runs
            .iter()
            .map(|r| r.get("scanned_count").and_then(|v| v.as_i64()).unwrap_or(0))
            .sum();

        let mut by_day_map: HashMap<String, (i64, i64, i64)> = HashMap::new();
        let mut by_kw_map: HashMap<String, (i64, i64, i64)> = HashMap::new();
        let mut by_day_kw_map: HashMap<String, HashMap<String, (i64, i64, i64)>> = HashMap::new();
        let non_chat_jobs: Vec<&Value> = all_jobs
            .iter()
            .filter(|j| j.get("filter_status").and_then(|v| v.as_str()) != Some("CHAT_ONLY"))
            .collect();

        let mut total_kept = 0i64;
        let mut total_filtered = 0i64;
        let mut salary_ideal_count = 0i64;

        for j in &non_chat_jobs {
            let fs = j.get("filter_status").and_then(|v| v.as_str()).unwrap_or("PASS");
            let is_pass = fs == "PASS";
            if is_pass {
                total_kept += 1;
                if j.pointer("/match/salary_fit/highlighted").and_then(|v| v.as_bool()).unwrap_or(false) {
                    salary_ideal_count += 1;
                }
            } else if fs == "FILTERED" {
                total_filtered += 1;
            }
            let kw_raw = j
                .get("matched_query")
                .and_then(|v| v.as_str())
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .unwrap_or("未知来源");
            let kw = sanitize_mojibake_query(kw_raw);
            let day_key = j
                .get("created_at")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .chars()
                .take(10)
                .collect::<String>();
            if !day_key.is_empty() {
                let entry = by_day_map.entry(day_key.clone()).or_insert((0, 0, 0));
                entry.0 += 1;
                if is_pass { entry.1 += 1; } else if fs == "FILTERED" { entry.2 += 1; }

                let dkw = by_day_kw_map
                    .entry(day_key)
                    .or_default()
                    .entry(kw.clone())
                    .or_insert((0, 0, 0));
                dkw.0 += 1;
                if is_pass { dkw.1 += 1; } else if fs == "FILTERED" { dkw.2 += 1; }
            }
            let k_entry = by_kw_map.entry(kw).or_insert((0, 0, 0));
            k_entry.0 += 1;
            if is_pass { k_entry.1 += 1; } else if fs == "FILTERED" { k_entry.2 += 1; }
        }

        let today_row = by_day_map.get(&today).cloned().unwrap_or((0, 0, 0));
        let mut by_day: Vec<Value> = by_day_map
            .into_iter()
            .map(|(d, (n, k, f))| {
                let mut day_kws: Vec<Value> = by_day_kw_map
                    .remove(&d)
                    .unwrap_or_default()
                    .into_iter()
                    .map(|(kw, (t, kept, filt))| {
                        json!({ "keyword": kw, "total": t, "kept": kept, "filtered": filt })
                    })
                    .collect();
                day_kws.sort_by(|a, b| {
                    b["kept"]
                        .as_i64()
                        .cmp(&a["kept"].as_i64())
                        .then_with(|| b["total"].as_i64().cmp(&a["total"].as_i64()))
                        .then_with(|| a["keyword"].as_str().cmp(&b["keyword"].as_str()))
                });
                let kw_preview: Vec<String> = day_kws
                    .iter()
                    .take(3)
                    .filter_map(|x| x["keyword"].as_str().map(String::from))
                    .collect();
                json!({
                    "run_date": d,
                    "new_count": n,
                    "kept_count": k,
                    "filtered_count": f,
                    "keyword_count": day_kws.len(),
                    "keywords_preview": kw_preview,
                    "keywords": day_kws,
                })
            })
            .collect();
        by_day.sort_by(|a, b| b["run_date"].as_str().cmp(&a["run_date"].as_str()));

        let mut by_keyword: Vec<Value> = by_kw_map
            .into_iter()
            .map(|(kw, (t, k, f))| json!({ "keyword": kw, "total": t, "kept": k, "filtered": f }))
            .collect();
        by_keyword.sort_by(|a, b| b["kept"].as_i64().cmp(&a["kept"].as_i64()));

        let today_ran = settings.get("last_daily_check_date").map(|s| s.as_str()) == Some(today.as_str())
            || !today_patrol_runs.is_empty();
        let quota_filled = today_ran && planned_quota > 0 && today_patrol_scanned >= planned_quota;

        json!({
            "today_date": today,
            "planned_quota": planned_quota,
            "max_per_keyword": max_per_kw,
            "keyword_count": kws.len(),
            "profiles_count": 1,
            "today_ran": today_ran,
            "today_scanned": today_scanned,
            "today_patrol_scanned": today_patrol_scanned,
            "today_quota_filled": quota_filled,
            "today_new_count": today_row.0,
            "today_new_kept": today_row.1,
            "today_new_filtered": today_row.2,
            "total_jobs": non_chat_jobs.len(),
            "total_kept": total_kept,
            "total_filtered": total_filtered,
            "salary_ideal_count": salary_ideal_count,
            "by_day": by_day,
            "by_keyword": by_keyword,
        })
    }

    fn summarize_funnel_subset(subset: &[&Value]) -> Value {
        let total = subset.len();
        let drafts = subset
            .iter()
            .filter(|j| j.get("status").and_then(|v| v.as_str()) == Some("DRAFT"))
            .count();
        let prepared_or_sent = subset
            .iter()
            .filter(|j| {
                matches!(
                    j.get("status").and_then(|v| v.as_str()).unwrap_or(""),
                    "PREPARED" | "DELIVERED" | "CONTACTED" | "REPLIED" | "INTERVIEW" | "REJECTED"
                )
            })
            .count();
        let delivered = subset
            .iter()
            .filter(|j| {
                matches!(
                    j.get("status").and_then(|v| v.as_str()).unwrap_or(""),
                    "DELIVERED" | "CONTACTED" | "REPLIED" | "INTERVIEW" | "REJECTED"
                )
            })
            .count();
        let replied = subset
            .iter()
            .filter(|j| {
                matches!(
                    j.get("status").and_then(|v| v.as_str()).unwrap_or(""),
                    "REPLIED" | "INTERVIEW"
                )
            })
            .count();
        let interviews = subset
            .iter()
            .filter(|j| j.get("status").and_then(|v| v.as_str()) == Some("INTERVIEW"))
            .count();
        let unread = subset
            .iter()
            .filter(|j| j.get("boss_unread_count").and_then(|v| v.as_i64()).unwrap_or(0) > 0)
            .count();
        let reply_rate = if delivered > 0 { ((replied as f64 / delivered as f64) * 100.0).round() as i64 } else { 0 };
        let interview_rate = if delivered > 0 { ((interviews as f64 / delivered as f64) * 100.0).round() as i64 } else { 0 };

        json!({
            "total": total,
            "drafts": drafts,
            "prepared_or_sent": prepared_or_sent,
            "delivered": delivered,
            "replied": replied,
            "interviews": interviews,
            "unread": unread,
            "reply_rate": reply_rate,
            "interview_rate": interview_rate,
        })
    }

    pub fn get_funnel_stats(&self, city_scope_filter: Option<&JobFilter>) -> Value {
        let all_jobs = self.get_jobs_for_state();
        self.get_funnel_stats_from_jobs(&all_jobs, city_scope_filter)
    }

    pub fn get_funnel_stats_from_jobs(&self, all_jobs: &[Value], city_scope_filter: Option<&JobFilter>) -> Value {
        let all_refs: Vec<&Value> = all_jobs.iter().collect();
        let summary = Self::summarize_funnel_subset(&all_refs);

        let by_platform: Vec<Value> = PLATFORM_DEFS
            .iter()
            .map(|def| {
                let sub: Vec<&Value> = all_jobs
                    .iter()
                    .filter(|j| j.get("platform").and_then(|v| v.as_str()).unwrap_or("boss") == def.platform)
                    .collect();
                let mut m = Self::summarize_funnel_subset(&sub);
                m["platform"] = json!(def.platform);
                m["label"] = json!(def.label);
                m["short_label"] = json!(def.short_label);
                m
            })
            .collect();

        let eligible: Vec<&Value> = all_jobs
            .iter()
            .filter(|j| j.get("filter_status").and_then(|v| v.as_str()).unwrap_or("PASS") == "PASS")
            .collect();
        let direct_apply = eligible.iter().filter(|j| j.get("apply_advice").and_then(|v| v.as_str()) == Some("DIRECT_APPLY")).count();
        let revise_first = eligible.iter().filter(|j| j.get("apply_advice").and_then(|v| v.as_str()) == Some("REVISE_FIRST")).count();
        let low_fit = eligible.iter().filter(|j| j.get("apply_advice").and_then(|v| v.as_str()) == Some("LOW_FIT")).count();
        let skipped = eligible
            .iter()
            .filter(|j| j.get("zone").and_then(|v| v.as_str()) == Some("SKIP") || j.get("status").and_then(|v| v.as_str()) == Some("SKIP"))
            .count();

        let mut kept_new = 0usize;
        let mut favorites = 0usize;
        let mut voice_count = 0usize;
        for j in all_jobs {
            let fs = j.get("filter_status").and_then(|v| v.as_str()).unwrap_or("PASS");
            let st = j.get("status").and_then(|v| v.as_str()).unwrap_or("NEW");
            if fs != "FILTERED" {
                if st == "NEW" { kept_new += 1; }
                if j.get("is_favorite").and_then(|v| v.as_bool()).unwrap_or(false) { favorites += 1; }
                if is_voice_outbound_job(j) && matches!(st, "NEW" | "SKIPPED") { voice_count += 1; }
            }
        }

        let mut city_counts: HashMap<String, usize> = HashMap::new();
        let scoped_city_total = if let Some(f) = city_scope_filter {
            let scoped = Self::filter_jobs_vec(all_jobs.to_vec(), f, true);
            for j in &scoped {
                let raw_city = j.get("city").and_then(|v| v.as_str()).unwrap_or("").trim();
                if raw_city.is_empty() { continue; }
                let base = raw_city.split(|c: char| c == '·' || c == ' ' || c == '/').next().unwrap_or(raw_city).trim();
                if !base.is_empty() {
                    *city_counts.entry(base.to_string()).or_insert(0) += 1;
                }
            }
            scoped.len()
        } else {
            let mut cnt = 0usize;
            for j in all_jobs {
                if j.get("filter_status").and_then(|v| v.as_str()).unwrap_or("PASS") == "FILTERED" {
                    continue;
                }
                cnt += 1;
                let raw_city = j.get("city").and_then(|v| v.as_str()).unwrap_or("").trim();
                if raw_city.is_empty() { continue; }
                let base = raw_city.split(|c: char| c == '·' || c == ' ' || c == '/').next().unwrap_or(raw_city).trim();
                if !base.is_empty() {
                    *city_counts.entry(base.to_string()).or_insert(0) += 1;
                }
            }
            cnt
        };
        let mut city_list: Vec<Value> = city_counts
            .into_iter()
            .map(|(city, count)| json!({ "city": city, "count": count }))
            .collect();
        city_list.sort_by(|a, b| b["count"].as_u64().cmp(&a["count"].as_u64()));

        json!({
            "A": summary,
            "by_platform": by_platform,
            "eligible_jobs": eligible.len(),
            "filtered_out": all_jobs.len().saturating_sub(eligible.len()),
            "direct_apply": direct_apply,
            "revise_first": revise_first,
            "low_fit": low_fit,
            "delivered": summary["delivered"],
            "replied": summary["replied"],
            "interviews": summary["interviews"],
            "drafts": summary["drafts"],
            "skipped": skipped,
            "total_jobs": all_jobs.len(),
            "kept_new": kept_new,
            "favorites": favorites,
            "voice_count": voice_count,
            "city_counts": city_list,
            "scoped_city_total": scoped_city_total,
        })
    }

    pub fn get_platform_sync_states(&self) -> Vec<Value> {
        let conn = self.conn.lock().unwrap();
        let today = today_date_str();
        let mut out = Vec::new();
        let Ok(mut stmt) = conn.prepare(
            "SELECT platform, label, profile_id, enabled, status, breaker_date, breaker_reason, last_sync_at, last_ok_at, last_cursor_json, last_summary_json, updated_at FROM platform_sync_state",
        ) else {
            return out;
        };
        if let Ok(rows) = stmt.query_map([], |row| {
            let b_date: String = row.get(5)?;
            let b_reason: String = row.get(6)?;
            Ok(json!({
                "platform": row.get::<_, String>(0)?,
                "label": row.get::<_, String>(1)?,
                "profile_id": row.get::<_, String>(2)?,
                "enabled": row.get::<_, i64>(3)? != 0,
                "status": row.get::<_, String>(4)?,
                "breaker_date": b_date,
                "breaker_reason": b_reason,
                "breaker_active": b_date == today && !b_reason.is_empty(),
                "last_sync_at": row.get::<_, String>(7)?,
                "last_ok_at": row.get::<_, String>(8)?,
                "last_cursor": parse_json_str(row.get(9).ok(), json!({})),
                "last_summary": parse_json_str(row.get(10).ok(), json!({})),
                "updated_at": row.get::<_, String>(11)?,
            }))
        }) {
            for r in rows.flatten() {
                out.push(r);
            }
        }
        out
    }

    pub fn update_platform_sync_state(&self, platform: &str, patch: &Value) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        let now = now_iso();
        // Liepin supports search but has no delivery-sync adapter to seed this row.
        if platform == "liepin" && patch.get("breaker_date").is_some() {
            conn.execute(
                "INSERT OR IGNORE INTO platform_sync_state (platform, label, profile_id, enabled, status, updated_at)
                 VALUES ('liepin', '猎聘', ?1, 0, 'IDLE', ?2)",
                params![patch["profile_id"].as_str().unwrap_or(DEFAULT_PROFILE_ID), now],
            ).map_err(|e| e.to_string())?;
        }
        let mut sets = vec!["updated_at = ?".to_string()];
        let mut vals: Vec<SqlValue> = vec![SqlValue::Text(now)];

        if let Some(obj) = patch.as_object() {
            for (k, v) in obj {
                match k.as_str() {
                    "profile_id" | "status" | "breaker_date" | "breaker_reason" | "last_sync_at"
                    | "last_ok_at" => {
                        sets.push(format!("{} = ?", k));
                        vals.push(SqlValue::Text(v.as_str().unwrap_or("").to_string()));
                    }
                    "enabled" => {
                        sets.push("enabled = ?".to_string());
                        vals.push(SqlValue::Integer(if v.as_bool().unwrap_or(true) { 1 } else { 0 }));
                    }
                    "last_cursor" => {
                        sets.push("last_cursor_json = ?".to_string());
                        vals.push(SqlValue::Text(serde_json::to_string(v).unwrap_or_else(|_| "{}".into())));
                    }
                    "last_summary" => {
                        sets.push("last_summary_json = ?".to_string());
                        vals.push(SqlValue::Text(serde_json::to_string(v).unwrap_or_else(|_| "{}".into())));
                    }
                    _ => {}
                }
            }
        }
        vals.push(SqlValue::Text(platform.to_string()));
        let sql = format!(
            "UPDATE platform_sync_state SET {} WHERE platform = ?",
            sets.join(", ")
        );
        let params_ref: Vec<&dyn rusqlite::ToSql> =
            vals.iter().map(|v| v as &dyn rusqlite::ToSql).collect();
        conn.execute(&sql, params_ref.as_slice())
            .map_err(|e| format!("update_platform_sync_state failed: {e}"))?;
        Ok(())
    }

    pub fn insert_sync_event_with_id(&self, event: &Value) -> Result<Option<i64>, String> {
        let conn = self.conn.lock().unwrap();
        let now = now_iso();
        let changed = conn
            .execute(
                "INSERT OR IGNORE INTO sync_events (platform, job_id, event_type, dedup_key, company_name, job_title, summary, payload_json, notified, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                params![
                    event.get("platform").and_then(|v| v.as_str()).unwrap_or("boss"),
                    event.get("job_id").and_then(|v| v.as_i64()),
                    event.get("event_type").and_then(|v| v.as_str()).unwrap_or("STATUS_CHANGE"),
                    event.get("dedup_key").and_then(|v| v.as_str()).unwrap_or(""),
                    event.get("company_name").and_then(|v| v.as_str()).unwrap_or(""),
                    event.get("job_title").and_then(|v| v.as_str()).unwrap_or(""),
                    event.get("summary").and_then(|v| v.as_str()).unwrap_or(""),
                    serde_json::to_string(event.get("payload").unwrap_or(&json!({}))).unwrap_or_else(|_| "{}".into()),
                    if event.get("notified").and_then(|v| v.as_bool()).unwrap_or(false) { 1i64 } else { 0i64 },
                    now,
                ],
            )
            .map_err(|e| e.to_string())?;
        if changed > 0 {
            Ok(Some(conn.last_insert_rowid()))
        } else {
            Ok(None)
        }
    }

    pub fn insert_sync_event(&self, event: &Value) -> Result<bool, String> {
        Ok(self.insert_sync_event_with_id(event)?.is_some())
    }

    pub fn claim_event_email(
        &self,
        event_id: i64,
        event_type: &str,
        job_id: Option<i64>,
    ) -> Result<bool, String> {
        let conn = self.conn.lock().unwrap();
        let now = now_iso();
        let changed = conn
            .execute(
                "INSERT OR IGNORE INTO event_email_log
                 (event_id, event_type, job_id, status, error, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'PENDING', '', ?4, ?4)",
                params![event_id, event_type, job_id, now],
            )
            .map_err(|e| e.to_string())?;
        Ok(changed > 0)
    }

    pub fn mark_event_emails(&self, event_ids: &[i64], status: &str, error: &str) -> usize {
        let conn = self.conn.lock().unwrap();
        let now = now_iso();
        let mut changed = 0usize;
        for id in event_ids {
            changed += conn
                .execute(
                    "UPDATE event_email_log SET status = ?1, error = ?2, updated_at = ?3 WHERE event_id = ?4",
                    params![status, error, now, id],
                )
                .unwrap_or(0);
        }
        changed
    }

    pub fn list_event_email_log(&self, limit: usize) -> Vec<Value> {
        let conn = self.conn.lock().unwrap();
        let mut out = Vec::new();
        let Ok(mut stmt) = conn.prepare(
            "SELECT event_id, event_type, job_id, status, error, created_at, updated_at
             FROM event_email_log ORDER BY updated_at DESC, event_id DESC LIMIT ?1",
        ) else {
            return out;
        };
        if let Ok(rows) = stmt.query_map(params![limit as i64], |row| {
            Ok(json!({
                "event_id": row.get::<_, i64>(0)?,
                "event_type": row.get::<_, String>(1)?,
                "job_id": row.get::<_, Option<i64>>(2)?,
                "status": row.get::<_, String>(3)?,
                "error": row.get::<_, String>(4)?,
                "created_at": row.get::<_, String>(5)?,
                "updated_at": row.get::<_, String>(6)?,
            }))
        }) {
            for row in rows.flatten() {
                out.push(row);
            }
        }
        out
    }

    pub fn list_sync_events(&self, limit: usize) -> Vec<Value> {
        let conn = self.conn.lock().unwrap();
        let mut out = Vec::new();
        let Ok(mut stmt) = conn.prepare(
            "SELECT id, platform, job_id, event_type, dedup_key, company_name, job_title, summary, payload_json, notified, created_at
             FROM sync_events ORDER BY id DESC LIMIT ?1",
        ) else {
            return out;
        };
        if let Ok(rows) = stmt.query_map(params![limit as i64], |row| {
            Ok(json!({
                "id": row.get::<_, i64>(0)?,
                "platform": row.get::<_, String>(1)?,
                "job_id": row.get::<_, Option<i64>>(2)?,
                "event_type": row.get::<_, String>(3)?,
                "dedup_key": row.get::<_, String>(4)?,
                "company_name": row.get::<_, String>(5)?,
                "job_title": row.get::<_, String>(6)?,
                "summary": row.get::<_, String>(7)?,
                "payload": parse_json_str(row.get(8).ok(), json!({})),
                "notified": row.get::<_, i64>(9)? != 0,
                "created_at": row.get::<_, String>(10)?,
            }))
        }) {
            for r in rows.flatten() {
                out.push(r);
            }
        }
        out
    }

    pub fn pick_best_matched_job_for_chat(
        &self,
        company_name: &str,
        job_title: &str,
    ) -> Option<Value> {
        let norm_c = normalize_company_name(company_name);
        let jobs = self.get_jobs(&JobFilter::default());
        let target_title = job_title.trim().to_lowercase();
        let mut best: Option<(i32, Value)> = None;

        for j in jobs {
            let jc = j.get("normalized_company").and_then(|v| v.as_str()).unwrap_or("");
            let jc_raw = j.get("company_name").and_then(|v| v.as_str()).unwrap_or("");
            let jt = j
                .get("job_title")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_lowercase();
            let mut score = 0i32;
            if !norm_c.is_empty() && (jc == norm_c || jc.contains(&norm_c) || norm_c.contains(jc)) {
                score += 100;
            } else if !company_name.is_empty()
                && (jc_raw.contains(company_name) || company_name.contains(jc_raw))
            {
                score += 60;
            } else {
                continue;
            }
            if !target_title.is_empty() {
                if jt == target_title {
                    score += 50;
                } else if jt.contains(&target_title) || target_title.contains(&jt) {
                    score += 25;
                }
            }
            let status = j.get("status").and_then(|v| v.as_str()).unwrap_or("");
            if matches!(status, "CONTACTED" | "REPLIED" | "INTERVIEW") {
                score += 10;
            }
            if best.as_ref().map(|b| score > b.0).unwrap_or(true) {
                best = Some((score, j));
            }
        }
        best.map(|(_, j)| j)
    }

    pub fn update_job_chat_snapshot(
        &self,
        job_id: i64,
        messages: &Value,
        unread_count: i64,
        boss_stage: &str,
        new_status: Option<&str>,
    ) -> Result<Option<Value>, String> {
        let mut patch = Map::new();
        patch.insert("chat_messages".to_string(), messages.clone());
        patch.insert("boss_unread_count".to_string(), json!(unread_count));
        if !boss_stage.is_empty() {
            patch.insert("boss_stage".to_string(), json!(boss_stage));
        }
        if let Some(st) = new_status {
            patch.insert("status".to_string(), json!(st));
        }
        self.update_job_fields(job_id, &patch)
    }

    pub fn purge_filtered_jobs(&self) -> usize {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM jobs WHERE filter_status = 'FILTERED'", [])
            .unwrap_or(0)
    }

    pub fn delete_job(&self, id: i64) -> bool {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM jobs WHERE id = ?1", params![id])
            .map(|c| c > 0)
            .unwrap_or(false)
    }

    pub fn list_known_external_ids(&self) -> Vec<String> {
        let conn = self.conn.lock().unwrap();
        let mut out = Vec::new();
        if let Ok(mut stmt) = conn.prepare("SELECT external_id FROM jobs WHERE external_id IS NOT NULL AND external_id != ''") {
            if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
                for r in rows.flatten() {
                    out.push(r);
                }
            }
        }
        out
    }

    pub fn get_company_delivery_history(&self, company_name: &str) -> Vec<Value> {
        let norm = normalize_company_name(company_name);
        let logs = self.list_delivery_logs(500);
        logs.into_iter()
            .filter(|l| {
                let nc = l.get("normalized_company").and_then(|v| v.as_str()).unwrap_or("");
                let cn = l.get("company_name").and_then(|v| v.as_str()).unwrap_or("");
                (!norm.is_empty() && nc == norm) || cn == company_name
            })
            .collect()
    }

    pub fn get_company_history_map(&self) -> HashMap<String, Vec<Value>> {
        let logs = self.list_delivery_logs(500);
        let mut map: HashMap<String, Vec<Value>> = HashMap::new();
        for l in logs {
            let st = l.get("status").and_then(|v| v.as_str()).unwrap_or("");
            if !matches!(st, "DELIVERED" | "SENT" | "DRAFT") {
                continue;
            }
            let nc = l.get("normalized_company").and_then(|v| v.as_str()).unwrap_or("");
            let cn = l.get("company_name").and_then(|v| v.as_str()).unwrap_or("");
            let key = if !nc.is_empty() { nc.to_string() } else { cn.to_lowercase() };
            map.entry(key).or_default().push(l);
        }
        map
    }

    pub fn check_blacklisted(&self, company_name: &str) -> Option<Value> {
        let norm = normalize_company_name(company_name);
        for item in self.list_blacklist() {
            let root = item.get("normalized_root").and_then(|v| v.as_str()).unwrap_or("");
            let cname = item.get("company_name").and_then(|v| v.as_str()).unwrap_or("");
            if (!norm.is_empty() && (root == norm || norm.contains(root))) || cname == company_name {
                return Some(item);
            }
        }
        None
    }

    pub fn clear_platform_breaker(&self, platform: &str) {
        let _ = self.update_platform_sync_state(
            platform,
            &json!({
                "status": "IDLE",
                "breaker_date": "",
                "breaker_reason": ""
            }),
        );
    }

    pub fn list_sync_events_filtered(
        &self,
        unnotified_only: bool,
        platform: Option<&str>,
        limit: usize,
    ) -> Vec<Value> {
        self.list_sync_events(limit.max(50))
            .into_iter()
            .filter(|e| {
                if unnotified_only && e.get("notified").and_then(|v| v.as_bool()).unwrap_or(false) {
                    return false;
                }
                if let Some(p) = platform {
                    if !p.is_empty() && e.get("platform").and_then(|v| v.as_str()) != Some(p) {
                        return false;
                    }
                }
                true
            })
            .take(limit)
            .collect()
    }

    pub fn ack_sync_events(&self, ids: &[i64]) -> usize {
        let conn = self.conn.lock().unwrap();
        let mut acked = 0usize;
        for &id in ids {
            acked += conn
                .execute("UPDATE sync_events SET notified = 1 WHERE id = ?1", params![id])
                .unwrap_or(0);
        }
        acked
    }

    pub fn get_resume_image_meta(&self) -> Value {
        let s = self.get_settings();
        let meta_path = self.resume_assets_dir.join("meta.json");
        let meta_json: Value = fs::read_to_string(&meta_path)
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_else(|| json!({}));

        let meta_img_file = meta_json
            .get("image_file")
            .and_then(|v| v.as_str())
            .map(|v| v.trim())
            .filter(|v| !v.is_empty())
            .unwrap_or("");
        let setting_rel = s
            .get("resume_image_path")
            .map(|v| v.trim())
            .filter(|v| !v.is_empty())
            .unwrap_or("");
        let rel = if !setting_rel.is_empty() {
            setting_rel
        } else if !meta_img_file.is_empty() {
            meta_img_file
        } else {
            "resume-image.png"
        };

        let file_path = {
            let p = PathBuf::from(rel);
            if p.is_absolute() {
                p
            } else {
                self.resume_assets_dir.join(rel)
            }
        };
        let exists = file_path.exists();
        let fs_meta = if exists { fs::metadata(&file_path).ok() } else { None };
        let bytes = fs_meta.as_ref().map(|m| m.len()).unwrap_or(0);
        let mtime_iso = fs_meta
            .and_then(|m| m.modified().ok())
            .map(|t| chrono::DateTime::<Utc>::from(t).to_rfc3339_opts(SecondsFormat::Millis, true))
            .unwrap_or_default();

        let source_name = s
            .get("resume_image_source")
            .map(|v| v.trim())
            .filter(|v| !v.is_empty())
            .or_else(|| {
                meta_json
                    .get("source_name")
                    .and_then(|v| v.as_str())
                    .map(|v| v.trim())
                    .filter(|v| !v.is_empty())
            })
            .unwrap_or("");
        let updated_at = s
            .get("resume_image_updated_at")
            .map(|v| v.trim())
            .filter(|v| !v.is_empty())
            .or_else(|| {
                meta_json
                    .get("updated_at")
                    .and_then(|v| v.as_str())
                    .map(|v| v.trim())
                    .filter(|v| !v.is_empty())
            })
            .unwrap_or(mtime_iso.as_str());
        let width = meta_json.get("width").and_then(|v| v.as_u64());
        let height = meta_json.get("height").and_then(|v| v.as_u64());
        let image_file = file_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("resume-image.png");
        let filename = if !source_name.is_empty() {
            source_name
        } else {
            image_file
        };
        let has_pdf = self.resume_assets_dir.join("resume-source.pdf").exists();

        json!({
            "exists": exists,
            "filename": filename,
            "image_file": image_file,
            "filePath": file_path.to_string_lossy().to_string(),
            "source_name": source_name,
            "updated_at": updated_at,
            "bytes": bytes,
            "width": width,
            "height": height,
            "has_pdf": has_pdf,
            "url": if exists { "/api/resume-image" } else { "" },
            "pdf_url": if has_pdf { Value::String("/api/resume-assets/source-pdf".to_string()) } else { Value::Null },
        })
    }

    pub fn save_resume_image_meta(
        &self,
        source_name: &str,
        image_file: &str,
        bytes: u64,
        width: u64,
        height: u64,
    ) -> Value {
        let now = now_iso();
        let _ = self.set_setting("resume_image_path", image_file);
        let _ = self.set_setting("resume_image_source", source_name);
        let _ = self.set_setting("resume_image_updated_at", &now);
        let meta_path = self.resume_assets_dir.join("meta.json");
        let meta_doc = json!({
            "source_name": source_name,
            "image_file": image_file,
            "bytes": bytes,
            "width": if width > 0 { Value::Number(width.into()) } else { Value::Null },
            "height": if height > 0 { Value::Number(height.into()) } else { Value::Null },
            "updated_at": now,
        });
        if let Ok(serialized) = serde_json::to_string_pretty(&meta_doc) {
            let _ = fs::write(&meta_path, serialized);
        }
        self.get_resume_image_meta()
    }
}
