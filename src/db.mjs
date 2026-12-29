import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getJobProfilePreset, parseKeywordList } from "./profiles.mjs";
import { classifyDeliveryLogForHistory, normalizeCompanyCanonical } from "./history-guard.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(__dirname, "..");

function resolveLocalAppDataDir() {
  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(base, "OfferRouter", "data");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "OfferRouter", "data");
  }
  const base = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  return path.join(base, "OfferRouter", "data");
}

function resolveDataDir() {
  const envDir = (process.env.OFFERROUTER_DATA_DIR || process.env.BOSS_ROUTER_DATA_DIR || "").trim();
  if (envDir) return path.resolve(envDir);
  const projectData = path.join(PROJECT_ROOT, "data");
  if (fs.existsSync(path.join(projectData, "router.db"))) return projectData;
  const appData = resolveLocalAppDataDir();
  if (fs.existsSync(path.join(appData, "router.db"))) return appData;
  return projectData;
}

export const DATA_DIR = resolveDataDir();
fs.mkdirSync(DATA_DIR, { recursive: true });

export const PDF_DIR = path.join(DATA_DIR, "pdfs");
fs.mkdirSync(PDF_DIR, { recursive: true });

export const RESUME_ASSETS_DIR = path.join(DATA_DIR, "resume-assets");
fs.mkdirSync(RESUME_ASSETS_DIR, { recursive: true });

export const DB_PATH = process.env.ROUTER_DB_PATH
  ? path.resolve(process.env.ROUTER_DB_PATH)
  : path.join(DATA_DIR, "router.db");
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
export const db = new DatabaseSync(DB_PATH);
db.exec("PRAGMA journal_mode = WAL;");
db.exec("PRAGMA foreign_keys = ON;");

db.exec(`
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
`);

// Schema migration for existing local router.db databases
function ensureColumn(table, col, defSql) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(col)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${defSql};`);
  }
}

ensureColumn("account_tracks", "breaker_date", "TEXT DEFAULT ''");
ensureColumn("account_tracks", "breaker_reason", "TEXT DEFAULT ''");
ensureColumn("jobs", "normalized_company", "TEXT NOT NULL DEFAULT ''");
ensureColumn("jobs", "recruiter_active", "TEXT NOT NULL DEFAULT ''");
ensureColumn("jobs", "company_intro", "TEXT NOT NULL DEFAULT ''");
ensureColumn("jobs", "matched_query", "TEXT NOT NULL DEFAULT ''");
ensureColumn("jobs", "apply_advice", "TEXT NOT NULL DEFAULT 'REVISE_FIRST'");
ensureColumn("company_intel", "registered_name", "TEXT NOT NULL DEFAULT ''");
ensureColumn("company_intel", "credit_json", "TEXT NOT NULL DEFAULT '{}'");
ensureColumn("company_intel", "reputation_json", "TEXT NOT NULL DEFAULT '{}'");
ensureColumn("jobs", "filter_status", "TEXT NOT NULL DEFAULT 'PASS'");
ensureColumn("jobs", "filter_reason", "TEXT NOT NULL DEFAULT ''");
ensureColumn("jobs", "work_address", "TEXT NOT NULL DEFAULT ''");
ensureColumn("jobs", "area_district", "TEXT NOT NULL DEFAULT ''");
ensureColumn("jobs", "longitude", "REAL");
ensureColumn("jobs", "latitude", "REAL");
ensureColumn("jobs", "customer_brand", "TEXT NOT NULL DEFAULT ''");
ensureColumn("jobs", "commute_json", "TEXT NOT NULL DEFAULT '{}'");
ensureColumn("jobs", "chat_messages_json", "TEXT NOT NULL DEFAULT '[]'");
ensureColumn("jobs", "boss_unread_count", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("jobs", "boss_stage", "TEXT NOT NULL DEFAULT ''");
ensureColumn("jobs", "is_favorite", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("jobs", "platform", "TEXT NOT NULL DEFAULT 'boss'");
ensureColumn("jobs", "platform_stage", "TEXT NOT NULL DEFAULT ''");
ensureColumn("jobs", "external_meta_json", "TEXT NOT NULL DEFAULT '{}'");
ensureColumn("jobs", "last_synced_at", "TEXT NOT NULL DEFAULT ''");
ensureColumn("delivery_logs", "normalized_company", "TEXT NOT NULL DEFAULT ''");
ensureColumn("delivery_logs", "job_title", "TEXT NOT NULL DEFAULT ''");
ensureColumn("delivery_logs", "text_sent", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("delivery_logs", "image_sent", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("delivery_logs", "image_status", "TEXT NOT NULL DEFAULT 'NONE'");
ensureColumn("delivery_logs", "platform", "TEXT NOT NULL DEFAULT 'boss'");
ensureColumn("delivery_logs", "proof_json", "TEXT NOT NULL DEFAULT '{}'");

db.exec(`
  CREATE INDEX IF NOT EXISTS idx_jobs_platform_status ON jobs(platform, status);
  CREATE INDEX IF NOT EXISTS idx_jobs_norm_company ON jobs(normalized_company);
  CREATE INDEX IF NOT EXISTS idx_delivery_logs_platform_status ON delivery_logs(platform, status);
  CREATE INDEX IF NOT EXISTS idx_sync_events_notified ON sync_events(notified, created_at);
`);

export const DEFAULT_DAILY_LIMIT = 150;
export const DEFAULT_PROFILE_ID = "Profile 1";
export const PLATFORM_DEFS = [
  { platform: "boss", label: "Boss直聘", short_label: "Boss" },
  { platform: "zhaopin", label: "智联招聘", short_label: "智联" },
  { platform: "job51", label: "前程无忧 51job", short_label: "51job" },
  { platform: "nowcoder", label: "牛客网", short_label: "牛客" },
  { platform: "email163", label: "163邮箱 / ATS", short_label: "163邮箱" },
];
export const VALID_PLATFORMS = new Set([...PLATFORM_DEFS.map((p) => p.platform), "official"]);
export function normalizePlatform(platform = "boss") {
  const p = String(platform || "boss").trim().toLowerCase();
  if (p === "official" || p === "官网" || p === "ats" || p === "网申" || p === "内推") return "official";
  if (p === "liepin" || p === "猎聘" || p === "猎聘网") return "liepin";
  return VALID_PLATFORMS.has(p) ? p : "boss";
}
export function platformLabel(platform = "boss") {
  const p = normalizePlatform(platform);
  if (p === "official") return "官网 / ATS";
  if (p === "liepin") return "猎聘";
  return PLATFORM_DEFS.find((d) => d.platform === p)?.label || p;
}
const now = () => new Date().toISOString();
export const todayStr = (date = new Date()) => {
  const d = date instanceof Date ? date : new Date(date);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
};

export function normalizeCompanyRoot(name = "") {
  let s = String(name || "").trim();
  s = s.replace(/[（(][^）)]*[）)]/g, "");
  s = s.replace(/(?:北京|上海|广州|深圳|杭州|成都|南京|武汉|西安|苏州|长沙|厦门)?(?:分公司|分部|办事处)$/g, "");
  s = s.replace(/(?:股份有限公司|有限责任公司|科技有限公司|信息技术|有限公司|科技公司|科技|集团|子公司|控股|技术|信息|网络|软件|智能|电子|数字|数据)/g, "");
  s = s.replace(/(?:公司|北京|上海|广州|深圳|杭州|成都|南京|武汉|西安|苏州)$/g, "");
  s = s.replace(/[\s·.\-_]/g, "").toLowerCase();
  return s || String(name || "").trim().toLowerCase();
}

// Backfill normalized_company on existing rows cleanly
// Native V2 owns migrations. Never replay V1 backfills or single-account cleanup on it.
function hasColumn(table, column, primary = false) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === column && (!primary || c.pk));
}
const scopedJobs = hasColumn("jobs", "account_profile_id");
const scopedSync = hasColumn("platform_sync_state", "profile_id", true);
const scopedTracks = hasColumn("account_tracks", "profile_id", true);
const scopedResumes = hasColumn("resumes", "profile_id");
const scopedEvents = hasColumn("sync_events", "profile_id");
const scopedBlacklist = hasColumn("blacklist_companies", "profile_id");
const scopedRuns = hasColumn("patrol_runs", "profile_id");
const scopedSettings = hasColumn("profile_settings", "profile_id");
const isV2 = scopedJobs || scopedSync || scopedTracks || scopedSettings || scopedResumes || scopedEvents || scopedBlacklist || scopedRuns;

// Resolve inside SQLite so prepared statements follow account switches.
// A quarantined owner is never a selectable account.
const activeSql = `COALESCE(
  NULLIF(NULLIF((SELECT trim(value) FROM settings WHERE key='active_profile_id'), ''), '__legacy_unknown__'),
  (SELECT CASE WHEN count(DISTINCT trim(profile_id)) = 1 THEN min(trim(profile_id)) END
    FROM account_tracks WHERE track_key='A' AND trim(profile_id) NOT IN ('', '__legacy_unknown__')),
  'Profile 1')`;
function activeProfile() {
  return db.prepare(`SELECT ${activeSql} AS profile`).get().profile;
}
const jobScope = scopedJobs ? `account_profile_id = ${activeSql}` : "1";
const profileScope = `profile_id = ${activeSql}`;
const trackScope = scopedTracks ? profileScope : "1";
const syncScope = scopedSync ? profileScope : "1";
const logScope = scopedJobs ? profileScope : "1";

// Keep aligned with db.rs::is_profile_setting_key.
const profileKeys = new Set(`
  job_profile_preset job_profile_key company_risk_mode watchlist_keywords patrol_keywords
  search_query search_keywords search_city search_city_name expected_cities
  custom_include_keywords custom_exclude_keywords custom_smart_tags user_quick_greetings
  filter_exclude_off_domain filter_exclude_intern filter_exclude_non_qa filter_exclude_remote
  filter_min_salary_k filter_exp_mode experience_mode expected_salary_min_k boss_native_filter
  boss_salary_filter target_salary_min_k target_salary_max_k home_address home_city commute_mode
  deliver_auto_send deliver_send_image scan_mode primary_resume_track platform_daily_limits
  auto_greet_platforms reply_sync_enabled reply_sync_interval_min reply_sync_platforms
  reply_sync_mode reply_sync_active_hours last_reply_sync_at last_reply_sync_summary
  email_notify_mode email_notify_enabled email_smtp_user email_smtp_to email_smtp_host
  email_smtp_provider email_smtp_port email_smtp_security email_ordinary_interval_min
  email_daily_time resume_image_path resume_image_source resume_image_updated_at
`.trim().split(/\s+/));

function backfillV1() {
  db.prepare("SELECT id, company_name FROM jobs WHERE normalized_company = ''").all().forEach((r) => {
    db.prepare("UPDATE jobs SET normalized_company = ? WHERE id = ?").run(normalizeCompanyRoot(r.company_name), r.id);
  });
  db.prepare("SELECT id, company_name FROM delivery_logs WHERE normalized_company = ''").all().forEach((r) => {
    db.prepare("UPDATE delivery_logs SET normalized_company = ? WHERE id = ?").run(normalizeCompanyRoot(r.company_name), r.id);
  });
  db.exec(`
    UPDATE delivery_logs
    SET job_title = COALESCE((SELECT j.job_title FROM jobs j WHERE j.id = delivery_logs.job_id), '')
    WHERE job_title = '';
    UPDATE delivery_logs
    SET text_sent = 1
    WHERE status = 'DELIVERED' AND text_sent = 0 AND action != 'SEND_IMAGE_ONLY';
    UPDATE jobs SET platform = 'boss' WHERE platform = '' OR platform IS NULL;
    UPDATE delivery_logs
    SET platform = COALESCE(NULLIF(platform, ''), (SELECT j.platform FROM jobs j WHERE j.id = delivery_logs.job_id), 'boss')
    WHERE platform = '' OR platform IS NULL;
  `);
}

function seedPlatformSyncStates(profile = DEFAULT_PROFILE_ID) {
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO platform_sync_state (platform, label, profile_id, enabled, status, updated_at)
    VALUES (?, ?, ?, 1, 'IDLE', ?)
  `);
  const ts = now();
  for (const def of PLATFORM_DEFS) {
    stmt.run(def.platform, def.label, profile, ts);
  }
}

function seedDefaults() {
  const existingTracks = db.prepare("SELECT COUNT(*) AS cnt FROM account_tracks").get().cnt;
  if (existingTracks === 0) {
    const insertTrack = db.prepare(`
      INSERT INTO account_tracks (track_key, track_label, profile_id, profile_name, resume_strategy, daily_limit, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    insertTrack.run("A", "主力账号", DEFAULT_PROFILE_ID, "主力账号", "统一主力账号投递与跟进", DEFAULT_DAILY_LIMIT, now());
  }

  const existingResumes = db.prepare("SELECT COUNT(*) AS cnt FROM resumes").get().cnt;
  if (existingResumes === 0) {
    const insertResume = db.prepare(`
      INSERT INTO resumes (track_key, source, candidate_name, years_label, summary, skills_json, experiences_json, projects_json, education_json, raw_text, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertResume.run(
      "A",
      "template",
      "候选人",
      "",
      "请点击“从 Boss 同步最新”读取账号线上简历，或在此手动补充你的项目经历与核心技能。",
      JSON.stringify([]),
      JSON.stringify([]),
      JSON.stringify([]),
      JSON.stringify([]),
      "",
      now()
    );
  }

  const defaultFollowupPrompt = [
    "你正在帮求职者在招聘平台上回复 HR 或技术面试官。请严格遵守以下原则：",
    "1. 说人话、像真人在招聘平台或微信上打字聊天：语气自然平和、口语化、每条 35～95 字；严禁书面总结腔和套话（不要写“独立负责…落地”“统筹…生态”“闭环赋能”“三言两语聊不细”等 AI 味表达），禁止使用 • 列表符号或省略号截断。",
    "2. 严格基于候选人【真实简历】回复，严禁硬往不相关的经历上靠：",
    "   - 对方问到的方向如果简历里有真实做过，挑最贴合的 1 件事/工具用大白话讲清楚具体做了啥、做了多久，不夸大年限或职责；",
    "   - 如果对方问的技术栈或业务经验在简历里很少或没写，必须坦诚说自己这块做得少、平时主要负责哪块，再顺带提一句思路相通可快速上手，并反问岗位日常工作占比，绝对不能硬吹“这块实战很多”。",
    "3. 看懂对话上下文：如果最后一条已经是求职者自己发出的回复或图片简历，不要再重复回答上一个问题，改为提醒先等对方看消息，仅提供 3 条轻量跟进或确认岗位细节的备选。",
    "4. 输出 3 套不同角度的回复：方案1 直奔主题对标真实经历；方案2 补充细节或反问确认岗位实际情况；方案3 简短口语版（30～55字）。",
  ].join("\n");

  const defaultSettings = {
    job_profile_preset: "general",
    company_risk_mode: "balanced",
    onboarding_completed: "false",
    filter_exclude_off_domain: "true",
    custom_include_keywords: "",
    custom_exclude_keywords: "",
    custom_smart_tags: "[]",
    ego_browser_path: "",
    search_query: "",
    search_city: "100010000",
    search_city_name: "全国",
    expected_cities: "[]",
    scrape_max_jobs: "5",
    min_hr_active: "week",
    delay_min_ms: "4500",
    delay_max_ms: "8500",
    auto_web_search: "true",
    auto_check_update: "true",
    github_repo: "ShawnLi-code/OfferRouter",
    llm_base_url: "https://api.deepseek.com/v1",
    llm_model: "deepseek-chat",
    llm_api_key: "",
    followup_reply_prompt: defaultFollowupPrompt,
    primary_resume_track: "A",
    scan_mode: "single",
    filter_exclude_intern: "true",
    filter_exclude_non_qa: "false",
    filter_exclude_remote: "false",
    boss_native_filter: "true",
    boss_salary_filter: "",
    filter_min_salary_k: "0",
    target_salary_min_k: "0",
    target_salary_max_k: "0",
    filter_exp_mode: "all",
    home_address: "",
    home_city: "",
    deliver_auto_send: "true",
    deliver_send_image: "true",
    daily_check_enabled: "true",
    daily_check_time: "09:30",
    last_daily_check_date: "",
    last_daily_check_summary: "",
    watchlist_keywords: "[]",
  };
  const upsertSetting = db.prepare(`
    INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)
  `);
  for (const [k, v] of Object.entries(defaultSettings)) {
    upsertSetting.run(k, v, now());
  }

  // 若旧库此前未配过模型接口（URL 与模型均为空），自动预填通用的 DeepSeek 官方预设
  const llmRows = db.prepare("SELECT key, value FROM settings WHERE key IN ('llm_base_url', 'llm_model', 'llm_api_key', 'followup_reply_prompt')").all();
  const llmMap = Object.fromEntries(llmRows.map((r) => [r.key, r.value]));
  if (!llmMap.llm_base_url && !llmMap.llm_model) {
    db.prepare("UPDATE settings SET value = ?, updated_at = ? WHERE key = 'llm_base_url'").run(defaultSettings.llm_base_url, now());
    db.prepare("UPDATE settings SET value = ?, updated_at = ? WHERE key = 'llm_model'").run(defaultSettings.llm_model, now());
  }
  if (!llmMap.followup_reply_prompt) {
    db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('followup_reply_prompt', ?, ?)").run(defaultFollowupPrompt, now());
  }
}

export const DEFAULT_FOLLOWUP_PROMPT = [
  "你正在帮求职者在招聘平台上回复 HR 或技术面试官。请严格遵守以下原则：",
  "1. 说人话、像真人在招聘平台或微信上打字聊天：语气自然平和、口语化、每条 35～95 字；严禁书面总结腔和套话（不要写“独立负责…落地”“统筹…生态”“闭环赋能”“三言两语聊不细”等 AI 味表达），禁止使用 • 列表符号或省略号截断。",
  "2. 严格基于候选人【真实简历】回复，严禁硬往不相关的经历上靠：",
  "   - 对方问到的方向如果简历里有真实做过，挑最贴合的 1 件事/工具用大白话讲清楚具体做了啥、做了多久，不夸大年限或职责；",
  "   - 如果对方问的技术栈或业务经验在简历里很少或没写，必须坦诚说自己这块做得少、平时主要负责哪块，再顺带提一句思路相通可快速上手，并反问岗位日常工作占比，绝对不能硬吹“这块实战很多”。",
  "3. 看懂对话上下文：如果最后一条已经是求职者自己发出的回复或图片简历，不要再重复回答上一个问题，改为提醒先等对方看消息，仅提供 3 条轻量跟进或确认岗位细节的备选。",
  "4. 输出 3 套不同角度的回复：方案1 直奔主题对标真实经历；方案2 补充细节或反问确认岗位实际情况；方案3 简短口语版（30～55字）。",
].join("\n");

function migrateSingleAccountV1() {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'single_account_180_v1'").get();
  if (row?.value === "true") return;

  const ts = now();
  const trackA = db.prepare("SELECT * FROM account_tracks WHERE track_key = 'A'").get();
  const resolvedProfileId = trackA?.profile_id || DEFAULT_PROFILE_ID;
  if (!trackA) {
    db.prepare(`
      INSERT INTO account_tracks (track_key, track_label, profile_id, profile_name, resume_strategy, daily_limit, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run("A", "主力账号", resolvedProfileId, "主力账号", "统一主力账号投递与跟进", DEFAULT_DAILY_LIMIT, ts);
  } else {
    const nextName = !trackA.profile_name || trackA.profile_name === "账号A (真实版)"
      ? "主力账号"
      : trackA.profile_name;
    const nextLimit = Number(trackA.daily_limit || 0) <= 60 ? DEFAULT_DAILY_LIMIT : Number(trackA.daily_limit);
    db.prepare(`
      UPDATE account_tracks
      SET track_label = '主力账号',
          profile_id = ?,
          profile_name = ?,
          resume_strategy = '统一主力账号投递与跟进',
          daily_limit = ?,
          updated_at = ?
      WHERE track_key = 'A'
    `).run(resolvedProfileId, nextName, nextLimit, ts);
  }

  db.prepare("DELETE FROM account_tracks WHERE track_key != 'A'").run();

  const hasResumeA = db.prepare("SELECT 1 FROM resumes WHERE track_key = 'A'").get();
  if (hasResumeA) {
    db.prepare("DELETE FROM resumes WHERE track_key != 'A'").run();
  }

  db.prepare(`
    UPDATE jobs
    SET assigned_profile_id = ?,
        manual_track = 'A'
    WHERE status IN ('NEW', 'SKIP')
  `).run(resolvedProfileId);

  const upsertSetting = db.prepare(`
    INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `);
  upsertSetting.run("scan_mode", "single", ts);
  upsertSetting.run("primary_resume_track", "A", ts);
  upsertSetting.run("single_account_180_v1", "true", ts);
}

function migrateUniversalOfferRouterV1() {
  const flag = db.prepare("SELECT value FROM settings WHERE key = 'offerrouter_universal_v1'").get();
  if (flag?.value === "true") return;

  const ts = now();
  const upsertSetting = db.prepare(`
    INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `);

  const jobsCount = db.prepare("SELECT COUNT(*) AS cnt FROM jobs").get()?.cnt || 0;
  const nonTplResumes = db.prepare("SELECT COUNT(*) AS cnt FROM resumes WHERE source != 'template'").get()?.cnt || 0;
  const watchRow = db.prepare("SELECT value FROM settings WHERE key = 'watchlist_keywords'").get();
  const queryRow = db.prepare("SELECT value FROM settings WHERE key = 'search_query'").get();
  const watchlist = parseKeywordList(watchRow?.value || "");
  const hasQaHistory = watchlist.some((k) => /测试|评测/.test(k)) || /测试|评测/.test(String(queryRow?.value || ""));
  const isLegacyDb = jobsCount > 0 || nonTplResumes > 0 || hasQaHistory;

  if (isLegacyDb) {
    const qaPreset = getJobProfilePreset("qa_ai");
    upsertSetting.run("onboarding_completed", "true", ts);
    upsertSetting.run("job_profile_preset", "qa_ai", ts);
    upsertSetting.run("company_risk_mode", "strict_bgcheck", ts);
    upsertSetting.run("filter_exclude_off_domain", "true", ts);
    const curTagsRow = db.prepare("SELECT value FROM settings WHERE key = 'custom_smart_tags'").get();
    const curTagsStr = String(curTagsRow?.value || "").trim();
    if (!curTagsStr || curTagsStr === "[]") {
      upsertSetting.run("custom_smart_tags", JSON.stringify(qaPreset.defaultSmartTags), ts);
    }
  } else {
    upsertSetting.run("onboarding_completed", "false", ts);
    upsertSetting.run("job_profile_preset", "general", ts);
    upsertSetting.run("company_risk_mode", "balanced", ts);
  }

  upsertSetting.run("offerrouter_universal_v1", "true", ts);
}

if (!isV2) {
  backfillV1();
  seedDefaults();
  migrateSingleAccountV1();
  migrateUniversalOfferRouterV1();
}
seedPlatformSyncStates(scopedSync ? activeProfile() : DEFAULT_PROFILE_ID);

export function getSettings() {
  const rows = db.prepare("SELECT key, value FROM settings").all();
  const map = {};
  for (const r of rows) {
    if (!scopedSettings || !profileKeys.has(r.key)) map[r.key] = r.value;
  }
  if (isV2) map.active_profile_id = activeProfile();
  if (scopedSettings) {
    const local = db.prepare("SELECT key, value FROM profile_settings WHERE profile_id = ?").all(map.active_profile_id);
    for (const r of local) if (profileKeys.has(r.key)) map[r.key] = r.value;
  }
  return map;
}

export function saveSettings(partial) {
  const stmt = db.prepare(`
    INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `);
  const ts = now();
  const local = scopedSettings && db.prepare(`
    INSERT INTO profile_settings(profile_id, key, value, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(profile_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `);
  if (isV2 && partial.active_profile_id != null) {
    const next = String(partial.active_profile_id).trim();
    if (!next || next === "__legacy_unknown__") throw new Error("Invalid active profile");
    stmt.run("active_profile_id", next, ts);
    if (scopedSync) seedPlatformSyncStates(next);
  }
  const profile = scopedSettings && activeProfile();
  for (const [k, v] of Object.entries(partial)) {
    if (v == null || (isV2 && k === "active_profile_id")) continue;
    if (local && profileKeys.has(k)) local.run(profile, k, String(v), ts);
    else stmt.run(k, String(v), ts);
  }
  return getSettings();
}

export function getAccountTracks() {
  const today = todayStr();
  return db.prepare(`SELECT * FROM account_tracks WHERE ${trackScope} ORDER BY track_key ASC`).all().map((t) => ({
    ...t,
    breaker_active: t.breaker_date === today,
  }));
}

export function updateAccountTrack(trackKey, data) {
  db.prepare(`
    UPDATE account_tracks
    SET profile_id = COALESCE(?, profile_id),
        profile_name = COALESCE(?, profile_name),
        daily_limit = COALESCE(?, daily_limit),
        resume_strategy = COALESCE(?, resume_strategy),
        updated_at = ?
    WHERE track_key = ? AND ${trackScope}
  `).run(
    scopedTracks ? null : data.profile_id ?? null,
    data.profile_name ?? null,
    data.daily_limit ?? null,
    data.resume_strategy ?? null,
    now(),
    trackKey
  );
  return getAccountTracks();
}

export function tripProfileBreaker(profileId, reason = "触发安全验证") {
  db.prepare(`
    UPDATE account_tracks
    SET breaker_date = ?, breaker_reason = ?, updated_at = ?
    WHERE profile_id = ? AND ${trackScope}
  `).run(todayStr(), reason, now(), profileId);
  return getAccountTracks();
}

export function clearTrackBreaker(trackKey) {
  db.prepare(`
    UPDATE account_tracks
    SET breaker_date = '', breaker_reason = '', updated_at = ?
    WHERE track_key = ? AND ${trackScope}
  `).run(now(), trackKey);
  return getAccountTracks();
}

export function isProfileBreakerActive(profileId) {
  const row = db.prepare(`SELECT breaker_date, breaker_reason FROM account_tracks WHERE profile_id = ? AND ${trackScope}`).get(profileId);
  if (!row) return null;
  if (row.breaker_date === todayStr()) {
    return { active: true, reason: row.breaker_reason || "今日曾触发安全验证" };
  }
  return null;
}

export function listPlatformSyncStates() {
  const today = todayStr();
  const rows = db.prepare(`SELECT * FROM platform_sync_state WHERE ${syncScope}`).all();
  const order = new Map(PLATFORM_DEFS.map((d, i) => [d.platform, i]));
  rows.sort((a, b) => (order.get(a.platform) ?? 99) - (order.get(b.platform) ?? 99));
  return rows.map((r) => ({
    ...r,
    enabled: Boolean(r.enabled),
    breaker_active: r.breaker_date === today,
    last_cursor: safeJson(r.last_cursor_json, {}),
    last_summary: safeJson(r.last_summary_json, {}),
  }));
}

export function getPlatformSyncState(platform) {
  const p = normalizePlatform(platform);
  const row = db.prepare(`SELECT * FROM platform_sync_state WHERE platform = ? AND ${syncScope}`).get(p);
  if (!row) return null;
  const today = todayStr();
  return {
    ...row,
    enabled: Boolean(row.enabled),
    breaker_active: row.breaker_date === today,
    last_cursor: safeJson(row.last_cursor_json, {}),
    last_summary: safeJson(row.last_summary_json, {}),
  };
}

export function isPlatformBreakerActive(platform) {
  const p = normalizePlatform(platform);
  const row = db.prepare(`SELECT breaker_date, breaker_reason, status FROM platform_sync_state WHERE platform = ? AND ${syncScope}`).get(p);
  if (!row) return null;
  if (row.breaker_date === todayStr()) {
    return { active: true, platform: p, status: row.status, reason: row.breaker_reason || "今日曾触发登录失效或安全验证" };
  }
  return null;
}

export function updatePlatformSyncState(platform, patch = {}) {
  const p = normalizePlatform(platform);
  const ts = now();
  if (scopedSync) {
    db.prepare(`INSERT OR IGNORE INTO platform_sync_state(platform, label, profile_id, updated_at)
      VALUES (?, ?, ${activeSql}, ?)`).run(p, platformLabel(p), ts);
  }
  db.prepare(`
    UPDATE platform_sync_state
    SET profile_id = COALESCE(?, profile_id),
        enabled = COALESCE(?, enabled),
        status = COALESCE(?, status),
        breaker_date = COALESCE(?, breaker_date),
        breaker_reason = COALESCE(?, breaker_reason),
        last_sync_at = COALESCE(?, last_sync_at),
        last_ok_at = COALESCE(?, last_ok_at),
        last_cursor_json = COALESCE(?, last_cursor_json),
        last_summary_json = COALESCE(?, last_summary_json),
        updated_at = ?
    WHERE platform = ? AND ${syncScope}
  `).run(
    scopedSync ? null : patch.profile_id ?? null,
    patch.enabled !== undefined && patch.enabled !== null ? (patch.enabled ? 1 : 0) : null,
    patch.status ?? null,
    patch.breaker_date ?? null,
    patch.breaker_reason ?? null,
    patch.last_sync_at ?? null,
    patch.last_ok_at ?? null,
    patch.last_cursor !== undefined ? JSON.stringify(patch.last_cursor || {}) : null,
    patch.last_summary !== undefined ? JSON.stringify(patch.last_summary || {}) : null,
    ts,
    p
  );
  return getPlatformSyncState(p);
}

export function tripPlatformBreaker(platform, reason = "触发登录失效或安全验证", status = "VERIFICATION_REQUIRED") {
  const p = normalizePlatform(platform);
  const ts = now();
  return updatePlatformSyncState(p, {
    status,
    breaker_date: todayStr(),
    breaker_reason: reason,
    last_sync_at: ts,
  });
}

export function clearPlatformBreaker(platform) {
  const p = normalizePlatform(platform);
  return updatePlatformSyncState(p, {
    status: "IDLE",
    breaker_date: "",
    breaker_reason: "",
  });
}

export function recordSyncEvent(evt = {}) {
  if (scopedEvents && evt.job_id != null && !getJob(evt.job_id)) {
    throw new Error("Sync event outside active profile");
  }
  const platform = normalizePlatform(evt.platform);
  const dedupKey = String(evt.dedup_key || "").trim();
  if (!dedupKey) throw new Error("sync_event requires non-empty dedup_key");
  const existing = db.prepare(`SELECT * FROM sync_events WHERE ${scopedEvents ? profileScope : "1"} AND dedup_key = ?`).get(dedupKey);
  if (existing) {
    return { inserted: false, event: hydrateSyncEvent(existing) };
  }
  const ts = evt.created_at || now();
  const info = db.prepare(`
    INSERT INTO sync_events (${scopedEvents ? "profile_id," : ""}
      platform, job_id, event_type, dedup_key, company_name, job_title, summary, payload_json, notified, created_at
    ) VALUES (${scopedEvents ? `${activeSql}, ` : ""}?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    platform,
    evt.job_id ?? null,
    evt.event_type || "STAGE_CHANGE",
    dedupKey,
    evt.company_name ?? "",
    evt.job_title ?? "",
    evt.summary ?? "",
    JSON.stringify(evt.payload ?? {}),
    evt.notified ? 1 : 0,
    ts
  );
  const row = db.prepare(`SELECT * FROM sync_events WHERE ${scopedEvents ? profileScope : "1"} AND id = ?`).get(info.lastInsertRowid);
  return { inserted: true, event: hydrateSyncEvent(row) };
}

export function listSyncEvents({ unnotifiedOnly = false, platform = null, limit = 100 } = {}) {
  const conds = scopedEvents ? [profileScope] : [];
  const params = [];
  if (unnotifiedOnly) {
    conds.push("notified = 0");
  }
  if (platform) {
    conds.push("platform = ?");
    params.push(normalizePlatform(platform));
  }
  const whereSql = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  params.push(Math.max(1, Number(limit) || 100));
  return db.prepare(`
    SELECT * FROM sync_events
    ${whereSql}
    ORDER BY id DESC
    LIMIT ?
  `).all(...params).map(hydrateSyncEvent);
}

export function ackSyncEvents(eventIds = []) {
  const ids = Array.isArray(eventIds)
    ? eventIds.map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0)
    : [];
  if (ids.length === 0) return 0;
  const placeholders = ids.map(() => "?").join(", ");
  const info = db.prepare(`UPDATE sync_events SET notified = 1 WHERE ${scopedEvents ? profileScope : "1"} AND id IN (${placeholders})`).run(...ids);
  return info.changes || 0;
}

function hydrateSyncEvent(row) {
  return {
    ...row,
    notified: Boolean(row.notified),
    payload: safeJson(row.payload_json, {}),
  };
}

export function listBlacklist() {
  return db.prepare(`SELECT * FROM blacklist_companies WHERE ${scopedBlacklist ? profileScope : "1"} ORDER BY id DESC`).all();
}

export function addBlacklistCompanies(names = [], reason = "手动拉黑") {
  const stmt = db.prepare(`
    INSERT INTO blacklist_companies (${scopedBlacklist ? "profile_id," : ""}company_name, normalized_root, reason, created_at)
    VALUES (${scopedBlacklist ? `${activeSql}, ` : ""}?, ?, ?, ?)
    ON CONFLICT(normalized_root${scopedBlacklist ? ", profile_id" : ""}) DO UPDATE SET reason = excluded.reason
  `);
  const ts = now();
  let added = 0;
  for (const raw of names) {
    const clean = String(raw || "").trim();
    if (!clean) continue;
    const root = normalizeCompanyRoot(clean);
    if (!root) continue;
    stmt.run(clean, root, reason, ts);
    added++;
  }
  return { added, items: listBlacklist() };
}

export function removeBlacklistCompany(id) {
  db.prepare(`DELETE FROM blacklist_companies WHERE ${scopedBlacklist ? profileScope : "1"} AND id = ?`).run(id);
  return listBlacklist();
}

export function checkBlacklisted(companyName) {
  const root = normalizeCompanyRoot(companyName);
  if (!root) return null;
  const rows = db.prepare(`SELECT * FROM blacklist_companies WHERE ${scopedBlacklist ? profileScope : "1"}`).all();
  return rows.find((r) => r.normalized_root === root || root.includes(r.normalized_root) || r.normalized_root.includes(root)) || null;
}

export function createBlacklistLookup() {
  const rows = listBlacklist();
  const exactMap = new Map();
  for (const r of rows) {
    if (r.normalized_root) exactMap.set(r.normalized_root, r);
  }
  return (companyName, preNormalizedRoot = "") => {
    if (rows.length === 0 || (scopedBlacklist && rows[0].profile_id !== activeProfile())) return null;
    const root = preNormalizedRoot || normalizeCompanyRoot(companyName);
    if (!root) return null;
    const exact = exactMap.get(root);
    if (exact) return exact;
    return rows.find((r) => root.includes(r.normalized_root) || r.normalized_root.includes(root)) || null;
  };
}

export function getResumes() {
  const rows = db.prepare(`SELECT * FROM resumes WHERE ${scopedResumes ? profileScope : "1"} ORDER BY track_key ASC`).all();
  return rows.map((r) => ({
    ...r,
    skills: safeJson(r.skills_json, []),
    experiences: safeJson(r.experiences_json, []),
    projects: safeJson(r.projects_json, []),
    education: safeJson(r.education_json, []),
  }));
}

export function getResumeByTrack(trackKey) {
  const r = db.prepare(`SELECT * FROM resumes WHERE ${scopedResumes ? profileScope : "1"} AND track_key = ?`).get(trackKey);
  if (!r) return null;
  return {
    ...r,
    skills: safeJson(r.skills_json, []),
    experiences: safeJson(r.experiences_json, []),
    projects: safeJson(r.projects_json, []),
    education: safeJson(r.education_json, []),
  };
}

export function getPrimaryResume(preferredTrack = null) {
  const settings = getSettings();
  const key = preferredTrack || settings.primary_resume_track || "A";
  const primary = getResumeByTrack(key);
  if (primary && ((primary.experiences?.length || 0) > 0 || (primary.summary || "").length > 30)) {
    return primary;
  }
  const all = getResumes();
  return all.find((r) => /2年/.test(r.years_label || "")) || primary || all[0] || null;
}

export function saveResume(trackKey, payload) {
  const ts = now();
  db.prepare(`
    INSERT INTO resumes (${scopedResumes ? "profile_id," : ""}track_key, source, candidate_name, years_label, summary, skills_json, experiences_json, projects_json, education_json, raw_text, synced_at, updated_at)
    VALUES (${scopedResumes ? `${activeSql}, ` : ""}?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(${scopedResumes ? "profile_id, " : ""}track_key) DO UPDATE SET
      source = excluded.source,
      candidate_name = excluded.candidate_name,
      years_label = excluded.years_label,
      summary = excluded.summary,
      skills_json = excluded.skills_json,
      experiences_json = excluded.experiences_json,
      projects_json = excluded.projects_json,
      education_json = excluded.education_json,
      raw_text = excluded.raw_text,
      synced_at = COALESCE(excluded.synced_at, resumes.synced_at),
      updated_at = excluded.updated_at
  `).run(
    trackKey,
    payload.source ?? "manual",
    payload.candidate_name ?? "",
    payload.years_label ?? "",
    payload.summary ?? "",
    JSON.stringify(payload.skills ?? []),
    JSON.stringify(payload.experiences ?? []),
    JSON.stringify(payload.projects ?? []),
    JSON.stringify(payload.education ?? []),
    payload.raw_text ?? "",
    payload.synced_at ?? null,
    ts
  );
  return getResumeByTrack(trackKey);
}

export function getResumeImageMeta() {
  const metaPath = path.join(RESUME_ASSETS_DIR, "meta.json");
  let meta = {};
  if (fs.existsSync(metaPath)) {
    try {
      meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    } catch {}
  }
  const imgName = meta.image_file || "resume-image.png";
  const imgPath = path.join(RESUME_ASSETS_DIR, path.basename(imgName));
  if (!fs.existsSync(imgPath)) {
    return { exists: false };
  }
  const stat = fs.statSync(imgPath);
  const pdfPath = path.join(RESUME_ASSETS_DIR, "resume-source.pdf");
  const hasPdf = fs.existsSync(pdfPath);
  return {
    exists: true,
    filename: meta.source_name || path.basename(imgPath),
    image_file: path.basename(imgPath),
    filePath: imgPath,
    bytes: stat.size,
    width: meta.width || null,
    height: meta.height || null,
    has_pdf: hasPdf,
    updated_at: meta.updated_at || stat.mtime.toISOString(),
    url: `/api/resume-image?t=${Math.floor(stat.mtimeMs)}`,
    pdf_url: hasPdf ? `/api/resume-assets/source-pdf?t=${Math.floor(stat.mtimeMs)}` : null,
  };
}

export function saveResumeImageMeta(meta = {}) {
  const metaPath = path.join(RESUME_ASSETS_DIR, "meta.json");
  const next = {
    ...meta,
    updated_at: meta.updated_at || now(),
  };
  fs.writeFileSync(metaPath, JSON.stringify(next, null, 2), "utf8");
  return getResumeImageMeta();
}

export function getCompanyIntel(companyName) {
  const row = db.prepare("SELECT * FROM company_intel WHERE company_name = ?").get(companyName);
  if (!row) return null;
  return {
    ...row,
    hit_background_check: Boolean(row.hit_background_check),
    matched_vendors: safeJson(row.matched_vendors_json, []),
    matched_signals: safeJson(row.matched_signals_json, []),
    snippets: safeJson(row.snippets_json, []),
    credit: safeJson(row.credit_json, {}),
    reputation: safeJson(row.reputation_json, {}),
  };
}

export function saveCompanyIntel(intel) {
  const ts = now();
  db.prepare(`
    INSERT INTO company_intel (company_name, query, search_status, hit_background_check, matched_vendors_json, matched_signals_json, snippets_json, registered_name, credit_json, reputation_json, summary, searched_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      searched_at = excluded.searched_at
  `).run(
    intel.company_name,
    intel.query,
    intel.search_status,
    intel.hit_background_check ? 1 : 0,
    JSON.stringify(intel.matched_vendors ?? []),
    JSON.stringify(intel.matched_signals ?? []),
    JSON.stringify(intel.snippets ?? []),
    intel.registered_name ?? "",
    JSON.stringify(intel.credit ?? {}),
    JSON.stringify(intel.reputation ?? {}),
    intel.summary ?? "",
    ts
  );
  return getCompanyIntel(intel.company_name);
}

export function listJobs() {
  const rows = db
    .prepare(`SELECT * FROM jobs WHERE ${jobScope} ORDER BY CASE WHEN filter_status = 'PASS' THEN 0 ELSE 1 END, match_score DESC, updated_at DESC, id DESC`)
    .all();
  return rows.map(hydrateJob);
}

export function listKnownExternalIds() {
  return db
    .prepare(`SELECT external_id FROM jobs WHERE ${jobScope} AND external_id IS NOT NULL AND external_id != ''`)
    .all()
    .map((r) => r.external_id);
}

export function purgeFilteredJobs() {
  const info = db.prepare(`DELETE FROM jobs WHERE ${jobScope} AND filter_status = 'FILTERED' AND status IN ('NEW', 'SKIP', 'FILTERED')`).run();
  return Number(info.changes || 0);
}

export function getJob(id) {
  const row = db.prepare(`SELECT * FROM jobs WHERE ${jobScope} AND id = ?`).get(id);
  return row ? hydrateJob(row) : null;
}

export function upsertJob(job) {
  const ts = now();
  const platform = normalizePlatform(job.platform);
  const externalId = job.external_id || `${platform}::${job.company_name}::${job.job_title}::${job.salary_range || ""}`;
  const normalizedCompany = normalizeCompanyRoot(job.company_name);
  const owner = scopedJobs && activeProfile();
  if (scopedJobs && [job.account_profile_id, job.source_profile_id, job.assigned_profile_id].some(id => id && id !== owner)) {
    throw new Error("Job belongs to a different profile");
  }
  const existing = job.id
    ? db.prepare(`SELECT id FROM jobs WHERE ${jobScope} AND id = ?`).get(job.id)
    : db.prepare(`SELECT id FROM jobs WHERE ${jobScope} AND external_id = ?`).get(externalId);

  if (scopedJobs && job.id && !existing) throw new Error("Job unavailable in active profile");

  const externalMetaJson = typeof job.external_meta_json === "string"
    ? job.external_meta_json
    : JSON.stringify(job.external_meta ?? {});
  const chatMessagesJson = typeof job.chat_messages_json === "string"
    ? job.chat_messages_json
    : JSON.stringify(job.chat_messages ?? []);

  if (existing) {
    db.prepare(`
      UPDATE jobs SET
        normalized_company = ?, scale = ?, financing = ?, industry = ?, city = ?,
        recruiter_title = ?, recruiter_name = ?, recruiter_active = ?,
        salary_range = ?, experience_req = ?, education_req = ?, jd_text = ?, company_intro = ?, job_url = ?,
        parsed_json = ?, risk_score = ?, zone = ?, recommended_track = ?,
        assigned_profile_id = COALESCE(assigned_profile_id, ?),
        evidence_json = ?, intel_summary = ?, match_score = ?, match_json = ?,
        tailored_resume_json = ?, matched_query = CASE WHEN ? != '' THEN ? ELSE matched_query END,
        apply_advice = ?, filter_status = ?, filter_reason = ?,
        work_address = CASE WHEN ? != '' THEN ? ELSE work_address END,
        area_district = CASE WHEN ? != '' THEN ? ELSE area_district END,
        longitude = COALESCE(?, longitude),
        latitude = COALESCE(?, latitude),
        customer_brand = CASE WHEN ? != '' THEN ? ELSE customer_brand END,
        commute_json = CASE WHEN ? != '{}' THEN ? ELSE commute_json END,
        custom_greeting = ?,
        platform = CASE WHEN ? != '' THEN ? ELSE platform END,
        platform_stage = CASE WHEN ? != '' THEN ? ELSE platform_stage END,
        external_meta_json = CASE WHEN ? != '{}' THEN ? ELSE external_meta_json END,
        last_synced_at = CASE WHEN ? != '' THEN ? ELSE last_synced_at END,
        status = CASE WHEN status = 'NEW' AND ? = 'SKIP' THEN 'SKIP' ELSE status END,
        updated_at = ?
      WHERE id = ? AND ${jobScope}
    `).run(
      normalizedCompany,
      job.scale ?? "",
      job.financing ?? "",
      job.industry ?? "",
      job.city ?? "",
      job.recruiter_title ?? "",
      job.recruiter_name ?? "",
      job.recruiter_active ?? "",
      job.salary_range ?? "",
      job.experience_req ?? "",
      job.education_req ?? "",
      job.jd_text ?? "",
      job.company_intro ?? "",
      job.job_url ?? "",
      JSON.stringify(job.parsed ?? {}),
      job.risk_score ?? 10,
      job.zone ?? "GREEN",
      job.recommended_track ?? "常规直投",
      job.assigned_profile_id ?? null,
      JSON.stringify(job.evidence ?? []),
      job.intel_summary ?? "",
      job.match_score ?? 0,
      JSON.stringify(job.match ?? {}),
      JSON.stringify(job.tailored_resume ?? {}),
      job.matched_query ?? "",
      job.matched_query ?? "",
      job.apply_advice ?? "REVISE_FIRST",
      job.filter_status ?? "PASS",
      job.filter_reason ?? "",
      job.work_address ?? "",
      job.work_address ?? "",
      job.area_district ?? "",
      job.area_district ?? "",
      job.longitude ?? null,
      job.latitude ?? null,
      job.customer_brand ?? "",
      job.customer_brand ?? "",
      JSON.stringify(job.commute ?? {}),
      JSON.stringify(job.commute ?? {}),
      job.custom_greeting ?? "",
      platform,
      platform,
      job.platform_stage ?? "",
      job.platform_stage ?? "",
      externalMetaJson,
      externalMetaJson,
      job.last_synced_at ?? "",
      job.last_synced_at ?? "",
      job.zone ?? "GREEN",
      ts,
      existing.id
    );
    return getJob(existing.id);
  }

  const initialStatus = job.status ?? (job.zone === "SKIP" ? "SKIP" : "NEW");
  const info = db.prepare(`
    INSERT INTO jobs (
      ${scopedJobs ? "account_profile_id," : ""} external_id, job_title, company_name, normalized_company, scale, financing, industry, city,
      recruiter_title, recruiter_name, recruiter_active, salary_range, experience_req, education_req,
      jd_text, company_intro, job_url, source_profile_id, parsed_json, risk_score, zone,
      recommended_track, manual_track, assigned_profile_id, evidence_json,
      intel_summary, match_score, match_json, tailored_resume_json,
      matched_query, apply_advice, filter_status, filter_reason,
      work_address, area_district, longitude, latitude, customer_brand, commute_json,
      custom_greeting, status, notes, chat_messages_json, boss_unread_count, boss_stage,
      platform, platform_stage, external_meta_json, last_synced_at, created_at, updated_at
    ) VALUES (${scopedJobs ? `${activeSql}, ` : ""}?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    externalId,
    job.job_title ?? "AI测试工程师",
    job.company_name ?? "",
    normalizedCompany,
    job.scale ?? "",
    job.financing ?? "",
    job.industry ?? "",
    job.city ?? "",
    job.recruiter_title ?? "",
    job.recruiter_name ?? "",
    job.recruiter_active ?? "",
    job.salary_range ?? "",
    job.experience_req ?? "",
    job.education_req ?? "",
    job.jd_text ?? "",
    job.company_intro ?? "",
    job.job_url ?? "",
    job.source_profile_id ?? "",
    JSON.stringify(job.parsed ?? {}),
    job.risk_score ?? 10,
    job.zone ?? "GREEN",
    job.recommended_track ?? "常规直投",
    job.manual_track ?? null,
    job.assigned_profile_id ?? null,
    JSON.stringify(job.evidence ?? []),
    job.intel_summary ?? "",
    job.match_score ?? 0,
    JSON.stringify(job.match ?? {}),
    JSON.stringify(job.tailored_resume ?? {}),
    job.matched_query ?? "",
    job.apply_advice ?? "REVISE_FIRST",
    job.filter_status ?? "PASS",
    job.filter_reason ?? "",
    job.work_address ?? "",
    job.area_district ?? "",
    job.longitude ?? null,
    job.latitude ?? null,
    job.customer_brand ?? "",
    JSON.stringify(job.commute ?? {}),
    job.custom_greeting ?? "",
    initialStatus,
    job.notes ?? "",
    chatMessagesJson,
    Number(job.boss_unread_count || 0),
    job.boss_stage ?? "",
    platform,
    job.platform_stage ?? "",
    externalMetaJson,
    job.last_synced_at ?? "",
    job.created_at || ts,
    ts
  );
  return getJob(info.lastInsertRowid);
}

export function updateJobRouting(id, patch) {
  if (scopedJobs && patch.assigned_profile_id && patch.assigned_profile_id !== activeProfile()) {
    throw new Error("Cannot assign job outside active profile");
  }
  const ts = now();
  db.prepare(`
    UPDATE jobs SET
      manual_track = COALESCE(?, manual_track),
      assigned_profile_id = COALESCE(?, assigned_profile_id),
      job_title = COALESCE(NULLIF(?, ''), job_title),
      salary_range = COALESCE(NULLIF(?, ''), salary_range),
      city = COALESCE(NULLIF(?, ''), city),
      job_url = COALESCE(NULLIF(?, ''), job_url),
      recruiter_name = COALESCE(NULLIF(?, ''), recruiter_name),
      custom_greeting = COALESCE(?, custom_greeting),
      status = COALESCE(?, status),
      notes = COALESCE(?, notes),
      filter_status = COALESCE(?, filter_status),
      filter_reason = COALESCE(?, filter_reason),
      work_address = COALESCE(?, work_address),
      longitude = COALESCE(?, longitude),
      latitude = COALESCE(?, latitude),
      commute_json = COALESCE(?, commute_json),
      tailored_resume_json = COALESCE(?, tailored_resume_json),
      chat_messages_json = COALESCE(?, chat_messages_json),
      boss_unread_count = COALESCE(?, boss_unread_count),
      boss_stage = COALESCE(?, boss_stage),
      platform_stage = COALESCE(?, platform_stage),
      external_meta_json = COALESCE(?, external_meta_json),
      last_synced_at = COALESCE(?, last_synced_at),
      is_favorite = COALESCE(?, is_favorite),
      updated_at = ?
    WHERE id = ? AND ${jobScope}
  `).run(
    patch.manual_track ?? null,
    patch.assigned_profile_id ?? null,
    patch.job_title ?? null,
    patch.salary_range ?? null,
    patch.city ?? null,
    patch.job_url ?? null,
    patch.recruiter_name ?? null,
    patch.custom_greeting ?? null,
    patch.status ?? null,
    patch.notes ?? null,
    patch.filter_status ?? null,
    patch.filter_reason ?? null,
    patch.work_address ?? null,
    patch.longitude ?? null,
    patch.latitude ?? null,
    patch.commute ? JSON.stringify(patch.commute) : null,
    patch.tailored_resume ? JSON.stringify(patch.tailored_resume) : null,
    patch.chat_messages ? JSON.stringify(patch.chat_messages) : null,
    patch.boss_unread_count ?? null,
    patch.boss_stage ?? null,
    patch.platform_stage ?? null,
    patch.external_meta !== undefined ? JSON.stringify(patch.external_meta || {}) : null,
    patch.last_synced_at ?? null,
    patch.is_favorite !== undefined && patch.is_favorite !== null ? (patch.is_favorite ? 1 : 0) : null,
    ts,
    id
  );
  return getJob(id);
}

export function setJobsFavoriteBatch(jobIds = [], isFavorite = true) {
  const ids = [...new Set((Array.isArray(jobIds) ? jobIds : []).map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0))];
  if (ids.length === 0) return 0;
  const ts = now();
  const val = isFavorite ? 1 : 0;
  const stmt = db.prepare(`UPDATE jobs SET is_favorite = ?, updated_at = ? WHERE ${jobScope} AND id = ?`);
  let updated = 0;
  for (const id of ids) {
    updated += stmt.run(val, ts, id).changes;
  }
  return updated;
}

function historyCompanyMatches(queryName, queryCanonical, queryLegacy, rowName, rowNormalized, preRoot = "") {
  const name = String(rowName ?? "");
  if (queryName && name === queryName) return true;
  const rowCanonical = name ? normalizeCompanyCanonical(name) : "";
  if (queryCanonical && rowCanonical && rowCanonical === queryCanonical) return true;
  const stored = String(rowNormalized ?? "").trim();
  if (queryCanonical && stored && stored === queryCanonical) return true;
  if (queryLegacy && stored && stored === queryLegacy) return true;
  if (queryLegacy && preRoot && stored === preRoot) return true;
  return false;
}

export function getCompanyDeliveryHistory(companyName, options = {}) {
  const includeNonBlocking = Boolean(options && options.includeNonBlocking);
  const queryName = String(companyName ?? "");
  const queryCanonical = normalizeCompanyCanonical(queryName);
  const queryLegacy = normalizeCompanyRoot(queryName);
  const rows = db.prepare(`
    SELECT
      d.*,
      COALESCE(NULLIF(d.platform, ''), j.platform, 'boss') AS platform
    FROM delivery_logs d
    LEFT JOIN jobs j ON j.id = d.job_id ${scopedJobs ? `AND j.${jobScope}` : ""}
    WHERE ${scopedJobs ? `d.${logScope}` : "1"}
    ORDER BY d.id DESC
  `).all();
  const matchedLogs = [];
  const seenBlockingJobIds = new Set();
  for (const r of rows) {
    if (!historyCompanyMatches(queryName, queryCanonical, queryLegacy, r.company_name, r.normalized_company || "")) {
      continue;
    }
    const historyClass = classifyDeliveryLogForHistory(r);
    const isBlockingOrDraft =
      historyClass === "REAL_APPLIED_OR_CONTACTED"
      || historyClass === "UNKNOWN_NEEDS_VERIFY"
      || String(r.status || "").trim().toUpperCase() === "DRAFT";
    if (!includeNonBlocking && !isBlockingOrDraft) continue;
    matchedLogs.push({ ...r, history_class: historyClass });
    if (isBlockingOrDraft && r.job_id) seenBlockingJobIds.add(r.job_id);
  }

  // 兜底检查 jobs 表中已标记沟通但可能尚未写入 delivery_logs 的历史记录
  const jobRows = db.prepare(`
    SELECT id AS job_id, job_title, company_name, normalized_company, assigned_profile_id, source_profile_id,
           ${scopedJobs ? "account_profile_id," : ""}
           COALESCE(NULLIF(platform, ''), 'boss') AS platform, status, updated_at AS created_at
    FROM jobs
    WHERE ${jobScope} AND status IN ('DELIVERED', 'CONTACTED', 'REPLIED', 'INTERVIEW', 'DRAFT')
  `).all();
  for (const j of jobRows) {
    if (seenBlockingJobIds.has(j.job_id)) continue;
    if (!historyCompanyMatches(queryName, queryCanonical, queryLegacy, j.company_name, j.normalized_company || "")) {
      continue;
    }
    const jRoot = j.normalized_company || normalizeCompanyRoot(j.company_name);
    const entry = {
      id: 0,
      job_id: j.job_id,
      job_title: j.job_title,
      company_name: j.company_name,
      normalized_company: jRoot,
      platform: j.platform || "boss",
      profile_id: j.account_profile_id || j.assigned_profile_id || j.source_profile_id || DEFAULT_PROFILE_ID,
      status: j.status === "DRAFT" ? "DRAFT" : "DELIVERED",
      action: "JOB_STATUS",
      created_at: j.created_at,
    };
    entry.history_class = classifyDeliveryLogForHistory(entry);
    matchedLogs.push(entry);
  }
  return matchedLogs;
}

export function createCompanyHistoryLookup(options = {}) {
  const includeNonBlocking = Boolean(options && options.includeNonBlocking);
  const owner = scopedJobs && activeProfile();
  const logRows = db.prepare(`
    SELECT
      d.*,
      COALESCE(NULLIF(d.platform, ''), j.platform, 'boss') AS platform
    FROM delivery_logs d
    LEFT JOIN jobs j ON j.id = d.job_id ${scopedJobs ? `AND j.${jobScope}` : ""}
    WHERE ${scopedJobs ? `d.${logScope}` : "1"}
    ORDER BY d.id DESC
  `).all();
  const jobRows = db.prepare(`
    SELECT id AS job_id, job_title, company_name, normalized_company, assigned_profile_id, source_profile_id,
           ${scopedJobs ? "account_profile_id," : ""}
           COALESCE(NULLIF(platform, ''), 'boss') AS platform, status, updated_at AS created_at
    FROM jobs
    WHERE ${jobScope} AND status IN ('DELIVERED', 'CONTACTED', 'REPLIED', 'INTERVIEW', 'DRAFT')
  `).all();

  const allEntries = [];
  const seenJobIds = new Set();
  for (const r of logRows) {
    const rRoot = r.normalized_company || normalizeCompanyRoot(r.company_name);
    const entry = {
      ...r,
      platform: r.platform || "boss",
      _canonical: normalizeCompanyCanonical(r.company_name),
      _legacy: rRoot,
    };
    entry.history_class = classifyDeliveryLogForHistory(entry);
    const isBlockingOrDraft =
      entry.history_class === "REAL_APPLIED_OR_CONTACTED"
      || entry.history_class === "UNKNOWN_NEEDS_VERIFY"
      || String(entry.status || "").trim().toUpperCase() === "DRAFT";
    if (!includeNonBlocking && !isBlockingOrDraft) continue;
    allEntries.push(entry);
    if (isBlockingOrDraft && r.job_id) seenJobIds.add(r.job_id);
  }
  for (const j of jobRows) {
    if (seenJobIds.has(j.job_id)) continue;
    const jRoot = j.normalized_company || normalizeCompanyRoot(j.company_name);
    const entry = {
      id: 0,
      job_id: j.job_id,
      job_title: j.job_title,
      company_name: j.company_name,
      normalized_company: jRoot,
      platform: j.platform || "boss",
      profile_id: j.account_profile_id || j.assigned_profile_id || j.source_profile_id || DEFAULT_PROFILE_ID,
      status: j.status === "DRAFT" ? "DRAFT" : "DELIVERED",
      action: "JOB_STATUS",
      created_at: j.created_at,
      _canonical: normalizeCompanyCanonical(j.company_name),
      _legacy: jRoot,
    };
    entry.history_class = classifyDeliveryLogForHistory(entry);
    allEntries.push(entry);
  }

  const byCanonical = new Map();
  const byLegacy = new Map();
  const byName = new Map();
  for (const e of allEntries) {
    if (e._canonical) {
      if (!byCanonical.has(e._canonical)) byCanonical.set(e._canonical, []);
      byCanonical.get(e._canonical).push(e);
    }
    if (e._legacy) {
      if (!byLegacy.has(e._legacy)) byLegacy.set(e._legacy, []);
      byLegacy.get(e._legacy).push(e);
    }
    if (e.company_name) {
      if (!byName.has(e.company_name)) byName.set(e.company_name, []);
      byName.get(e.company_name).push(e);
    }
  }
  const cache = new Map();

  return (companyName, preNormalizedRoot = "") => {
    if (allEntries.length === 0 || (scopedJobs && owner !== activeProfile())) return [];
    const queryName = String(companyName ?? "");
    const queryCanonical = normalizeCompanyCanonical(queryName);
    const queryLegacy = normalizeCompanyRoot(queryName);
    const preRoot = String(preNormalizedRoot ?? "").trim();
    const cacheKey = `${queryCanonical}::${queryLegacy}::${queryName}::${preRoot}`;
    if (cache.has(cacheKey)) return cache.get(cacheKey);
    const matched = new Set();
    if (queryCanonical && byCanonical.has(queryCanonical)) {
      for (const e of byCanonical.get(queryCanonical)) matched.add(e);
    }
    if (queryLegacy && byLegacy.has(queryLegacy)) {
      for (const e of byLegacy.get(queryLegacy)) matched.add(e);
    }
    if (preRoot) {
      if (byLegacy.has(preRoot)) for (const e of byLegacy.get(preRoot)) matched.add(e);
      if (byCanonical.has(preRoot)) for (const e of byCanonical.get(preRoot)) matched.add(e);
    }
    if (queryName && byName.has(queryName)) {
      for (const e of byName.get(queryName)) matched.add(e);
    }
    const out = allEntries.filter((e) => matched.has(e));
    const clean = out.map(({ _canonical, _legacy, ...rest }) => rest);
    cache.set(cacheKey, clean);
    return clean;
  };
}

export function listDeliveryLogs(limit = 300) {
  return db.prepare(`
    SELECT
      d.*,
      COALESCE(NULLIF(d.platform, ''), j.platform, 'boss') AS platform,
      COALESCE(NULLIF(d.job_title, ''), j.job_title, '') AS job_title,
      COALESCE(j.status, '') AS current_job_status,
      COALESCE(j.platform_stage, '') AS platform_stage,
      COALESCE(j.job_url, '') AS job_url,
      COALESCE(j.salary_range, '') AS salary_range,
      COALESCE(j.tailored_resume_json, '{}') AS tailored_resume_json
    FROM delivery_logs d
    LEFT JOIN jobs j ON j.id = d.job_id ${scopedJobs ? `AND j.${jobScope}` : ""}
    WHERE ${scopedJobs ? `d.${logScope}` : "1"}
    ORDER BY d.id DESC
    LIMIT ?
  `).all(limit).map((r) => {
    let tailored = {};
    try { tailored = JSON.parse(r.tailored_resume_json || "{}"); } catch {}
    return {
      ...r,
      platform: r.platform || "boss",
      proof: safeJson(r.proof_json, {}),
      text_sent: Boolean(r.text_sent),
      image_sent: Boolean(r.image_sent),
      job_image_delivery: tailored.image_delivery || "NONE",
    };
  });
}

export function countTodayDeliveries(profileId) {
  const todayPrefix = todayStr();
  return db.prepare(`
    SELECT COUNT(*) AS cnt FROM delivery_logs
    WHERE ${logScope} AND profile_id = ? AND platform = 'boss' AND status = 'DELIVERED'
      AND action NOT IN ('SEND_IMAGE_ONLY', 'BOSS_HISTORY_SYNC', 'MANUAL_SYNC', 'PLATFORM_IMPORT', 'PLATFORM_SYNC', 'EMAIL_DRAFT_IMPORT', 'UNREAD_FOLLOWUP')
      AND created_at LIKE ?
  `).get(profileId, `${todayPrefix}%`).cnt;
}

export function addDeliveryLog(entry) {
  if (scopedJobs && (entry.profile_id !== activeProfile() || !getJob(entry.job_id))) {
    throw new Error("Delivery outside active profile");
  }
  const ts = entry.created_at || now();
  const platform = normalizePlatform(entry.platform);
  const proofJson = typeof entry.proof_json === "string"
    ? entry.proof_json
    : JSON.stringify(entry.proof ?? {});
  const info = db.prepare(`
    INSERT INTO delivery_logs (
      job_id, company_name, normalized_company, job_title, track_key, profile_id,
      platform, action, greeting_text, text_sent, image_sent, image_status, status, detail, proof_json, created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    entry.job_id,
    entry.company_name,
    normalizeCompanyRoot(entry.company_name),
    entry.job_title ?? "",
    entry.track_key ?? "A",
    entry.profile_id,
    platform,
    entry.action,
    entry.greeting_text ?? "",
    entry.text_sent ? 1 : 0,
    entry.image_sent ? 1 : 0,
    entry.image_status ?? "NONE",
    entry.status,
    entry.detail ?? "",
    proofJson,
    ts
  );
  return db.prepare(`SELECT * FROM delivery_logs WHERE id = ? AND ${logScope}`).get(info.lastInsertRowid);
}

export function updateDeliveryLogSnapshot(id, patch = {}) {
  db.prepare(`
    UPDATE delivery_logs
    SET greeting_text = COALESCE(?, greeting_text),
        status = COALESCE(?, status),
        detail = COALESCE(?, detail),
        proof_json = COALESCE(?, proof_json)
    WHERE id = ? AND ${logScope}
  `).run(
    patch.greeting_text ?? null,
    patch.status ?? null,
    patch.detail ?? null,
    patch.proof !== undefined ? JSON.stringify(patch.proof || {}) : null,
    id
  );
  return db.prepare(`SELECT * FROM delivery_logs WHERE id = ? AND ${logScope}`).get(id);
}

/**
 * 为一条 Boss 聊天会话匹配唯一的本地岗位（避免同公司多岗位扇出产生多条重复沟通卡）。
 */
export function pickBestMatchedJobForChat(allJobs = [], existingLogs = [], chat = {}, profileId = "") {
  if (scopedJobs) {
    const owner = activeProfile();
    if (profileId && profileId !== owner) return null;
    allJobs = allJobs.filter(j => j.account_profile_id === owner);
    existingLogs = existingLogs.filter(log => log.profile_id === owner);
  }
  if (chat.external_id) {
    const exactExt = allJobs.find((j) => j.external_id && j.external_id === chat.external_id);
    if (exactExt) return exactExt;
  }
  const cRoot = normalizeCompanyRoot(chat.company_name);
  const chatTitle = String(chat.job_title || "").trim();

  let candidates = allJobs.filter((j) => {
    // 关键：若会话和本地岗位都有各自的 external_id 且不相等，绝不强行张冠李戴
    if (chat.external_id && j.external_id && j.external_id !== chat.external_id) {
      return false;
    }
    let sameCompany = false;
    if (chat.company_name) {
      if (j.company_name === chat.company_name) sameCompany = true;
      else if (cRoot && j.normalized_company && (j.normalized_company === cRoot || j.normalized_company.includes(cRoot) || cRoot.includes(j.normalized_company))) {
        sameCompany = true;
      }
    } else if (chat.raw_text && j.company_name && chat.raw_text.includes(j.company_name)) {
      sameCompany = true;
    }
    if (!sameCompany) return false;
    if (chatTitle && j.job_title) {
      const a = j.job_title.toLowerCase();
      const b = chatTitle.toLowerCase();
      if (!(a === b || a.includes(b) || b.includes(a))) {
        return false;
      }
    }
    return true;
  });
  if (candidates.length === 0) return null;

  const sameProfileCands = candidates.filter((j) => j.source_profile_id === profileId);
  if (sameProfileCands.length > 0) candidates = sameProfileCands;

  const candIds = new Set(candidates.map((j) => j.id));
  const loggedMatch = existingLogs.find((l) => l.status === "DELIVERED" && candIds.has(l.job_id) && l.profile_id === profileId)
    || existingLogs.find((l) => l.status === "DELIVERED" && candIds.has(l.job_id));
  if (loggedMatch) {
    const found = candidates.find((j) => j.id === loggedMatch.job_id);
    if (found) return found;
  }

  const scored = candidates.map((j) => {
    let score = (j.match_score || 0) * 0.1;
    if (j.source_profile_id === profileId) score += 15;
    if (chatTitle && j.job_title) {
      if (j.job_title === chatTitle) score += 25;
      else if (j.job_title.includes(chatTitle) || chatTitle.includes(j.job_title)) score += 12;
    }
    return { job: j, score };
  });
  scored.sort((a, b) => b.score - a.score || b.job.id - a.job.id);
  return scored[0]?.job || null;
}

export function hasJobExternalId(externalId) {
  if (!externalId) return false;
  return Boolean(db.prepare(`SELECT 1 FROM jobs WHERE ${jobScope} AND external_id = ?`).get(externalId));
}

export function recordPatrolRun(entry) {
  const ts = now();
  const info = db.prepare(`
    INSERT INTO patrol_runs (${scopedRuns ? "profile_id," : ""}
      run_date, mode, profiles_json, keywords_json,
      planned_quota, scanned_count, new_count, kept_count, filtered_count,
      status, summary, details_json, started_at, finished_at
    ) VALUES (${scopedRuns ? `${activeSql}, ` : ""}?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    entry.run_date || todayStr(),
    entry.mode || "PATROL",
    JSON.stringify(entry.profiles ?? []),
    JSON.stringify(entry.keywords ?? []),
    Number(entry.planned_quota ?? 0),
    Number(entry.scanned_count ?? 0),
    Number(entry.new_count ?? 0),
    Number(entry.kept_count ?? 0),
    Number(entry.filtered_count ?? 0),
    entry.status || "OK",
    entry.summary || "",
    JSON.stringify(entry.details ?? []),
    entry.started_at || ts,
    entry.finished_at || ts
  );
  return db.prepare(`SELECT * FROM patrol_runs WHERE ${scopedRuns ? profileScope : "1"} AND id = ?`).get(info.lastInsertRowid);
}

function seedInitialPatrolRunIfEmpty() {
  if (isV2) return;
  const cnt = db.prepare("SELECT COUNT(*) as c FROM patrol_runs").get()?.c || 0;
  if (cnt > 0) return;
  const settings = getSettings();
  const lastDate = settings.last_daily_check_date || "";
  const summary = settings.last_daily_check_summary || "";
  if (!lastDate || !summary) return;
  const scannedMatch = summary.match(/保存\/更新\s*(\d+)\s*条/);
  const scannedCount = scannedMatch ? Number(scannedMatch[1]) : 0;
  const kws = safeJson(settings.watchlist_keywords, []);
  const maxPerKw = Number(settings.scrape_max_jobs || 10);
  const tracks = getAccountTracks();
  const profiles = [tracks[0]?.profile_id || DEFAULT_PROFILE_ID];
  const planned = kws.length * maxPerKw * profiles.length;
  const dayStats = db.prepare(`
    SELECT COUNT(*) as new_cnt,
      SUM(CASE WHEN filter_status = 'PASS' THEN 1 ELSE 0 END) as kept_cnt,
      SUM(CASE WHEN filter_status = 'FILTERED' THEN 1 ELSE 0 END) as filt_cnt
    FROM jobs WHERE ${jobScope} AND date(created_at, 'localtime') = ?
  `).get(lastDate) || { new_cnt: 0, kept_cnt: 0, filt_cnt: 0 };
  const kwDetails = db.prepare(`
    SELECT matched_query as keyword,
      COUNT(*) as total,
      SUM(CASE WHEN filter_status = 'PASS' THEN 1 ELSE 0 END) as kept
    FROM jobs WHERE ${jobScope} AND date(created_at, 'localtime') = ?
    GROUP BY matched_query ORDER BY total DESC
  `).all(lastDate);
  const timeMatch = summary.match(/(\d{2}:\d{2}:\d{2})/);
  const hhmmss = timeMatch ? timeMatch[1] : "10:28:22";
  recordPatrolRun({
    run_date: lastDate,
    mode: "PATROL",
    profiles,
    keywords: kws,
    planned_quota: planned || scannedCount,
    scanned_count: scannedCount,
    new_count: Number(dayStats.new_cnt || 0),
    kept_count: Number(dayStats.kept_cnt || 0),
    filtered_count: Number(dayStats.filt_cnt || 0),
    status: summary.includes("中断") ? "VERIFICATION_REQUIRED" : "OK",
    summary,
    details: kwDetails,
    started_at: `${lastDate}T09:30:00+08:00`,
    finished_at: `${lastDate}T${hhmmss}+08:00`,
  });
}

export function listPatrolRuns(limit = 30) {
  seedInitialPatrolRunIfEmpty();
  return db
    .prepare(`SELECT * FROM patrol_runs WHERE ${scopedRuns ? profileScope : "1"} ORDER BY id DESC LIMIT ?`)
    .all(limit)
    .map((r) => ({
      ...r,
      profiles: safeJson(r.profiles_json, []),
      keywords: safeJson(r.keywords_json, []),
      details: safeJson(r.details_json, []),
    }));
}

function currentJobs(preloadedJobs) {
  if (!preloadedJobs || !scopedJobs) return preloadedJobs || listJobs();
  const profile = activeProfile();
  return preloadedJobs.filter(j => j.account_profile_id === profile);
}

export function getScrapeTelemetry(preloadedJobs = null) {
  seedInitialPatrolRunIfEmpty();
  const settings = getSettings();
  const kws = safeJson(settings.watchlist_keywords, []);
  const maxPerKw = Math.max(1, Math.min(25, Number(settings.scrape_max_jobs || 5)));
  const profilesCount = 1;
  const plannedQuota = kws.length * maxPerKw * profilesCount;
  const todayLocal = new Date().toLocaleDateString("sv-SE");

  const todayRuns = listPatrolRuns(50).filter((r) => r.run_date === todayLocal);
  const todayScanned = todayRuns.reduce((sum, r) => sum + (Number(r.scanned_count) || 0), 0);
  const todayPatrolRuns = todayRuns.filter((r) => r.mode === "PATROL");
  const todayPatrolScanned = todayPatrolRuns.reduce((sum, r) => sum + (Number(r.scanned_count) || 0), 0);

  const byDay = db.prepare(`
    SELECT date(created_at, 'localtime') as run_date,
      COUNT(*) as new_count,
      SUM(CASE WHEN filter_status = 'PASS' THEN 1 ELSE 0 END) as kept_count,
      SUM(CASE WHEN filter_status = 'FILTERED' THEN 1 ELSE 0 END) as filtered_count
    FROM jobs
    WHERE ${jobScope} AND filter_status IN ('PASS', 'FILTERED')
    GROUP BY date(created_at, 'localtime')
    ORDER BY run_date DESC
  `).all();

  const todayRow = byDay.find((d) => d.run_date === todayLocal) || { new_count: 0, kept_count: 0, filtered_count: 0 };
  const byKeyword = db.prepare(`
    SELECT COALESCE(NULLIF(matched_query, ''), '未知来源') as keyword,
      COUNT(*) as total,
      SUM(CASE WHEN filter_status = 'PASS' THEN 1 ELSE 0 END) as kept,
      SUM(CASE WHEN filter_status = 'FILTERED' THEN 1 ELSE 0 END) as filtered
    FROM jobs
    WHERE ${jobScope} AND filter_status IN ('PASS', 'FILTERED')
    GROUP BY keyword
    ORDER BY kept DESC, total DESC
  `).all();

  const jobs = currentJobs(preloadedJobs).filter((j) => j.filter_status !== "CHAT_ONLY");
  const eligible = jobs.filter((j) => (j.filter_status || "PASS") === "PASS");
  const todayRan = settings.last_daily_check_date === todayLocal || todayPatrolRuns.length > 0;
  const quotaFilled = Boolean(todayRan && plannedQuota > 0 && todayPatrolScanned >= plannedQuota);

  return {
    today_date: todayLocal,
    planned_quota: plannedQuota,
    max_per_keyword: maxPerKw,
    keyword_count: kws.length,
    profiles_count: profilesCount,
    today_ran: todayRan,
    today_scanned: todayScanned,
    today_patrol_scanned: todayPatrolScanned,
    today_quota_filled: quotaFilled,
    today_new_count: Number(todayRow.new_count || 0),
    today_new_kept: Number(todayRow.kept_count || 0),
    today_new_filtered: Number(todayRow.filtered_count || 0),
    total_jobs: jobs.length,
    total_kept: eligible.length,
    total_filtered: jobs.length - eligible.length,
    salary_ideal_count: eligible.filter((j) => j.match?.salary_fit?.highlighted).length,
    by_day: byDay,
    by_keyword: byKeyword,
  };
}

export function getFunnelStats(preloadedJobs = null) {
  const jobs = currentJobs(preloadedJobs);
  const summarizeSet = (subset) => {
    const drafts = subset.filter((j) => j.status === "DRAFT").length;
    const preparedOrSent = subset.filter((j) => ["PREPARED", "DELIVERED", "REPLIED", "INTERVIEW", "REJECTED"].includes(j.status)).length;
    const delivered = subset.filter((j) => ["DELIVERED", "REPLIED", "INTERVIEW", "REJECTED"].includes(j.status)).length;
    const replied = subset.filter((j) => ["REPLIED", "INTERVIEW"].includes(j.status)).length;
    const interviews = subset.filter((j) => j.status === "INTERVIEW").length;
    const unread = subset.filter((j) => Number(j.boss_unread_count || 0) > 0).length;
    return {
      total: subset.length,
      drafts,
      prepared_or_sent: preparedOrSent,
      delivered,
      replied,
      interviews,
      unread,
      reply_rate: delivered > 0 ? Math.round((replied / delivered) * 100) : 0,
      interview_rate: delivered > 0 ? Math.round((interviews / delivered) * 100) : 0,
    };
  };
  const eligibleJobs = jobs.filter((j) => (j.filter_status || "PASS") === "PASS");
  const summary = summarizeSet(jobs);
  const byPlatform = PLATFORM_DEFS.map((def) => {
    const subset = jobs.filter((j) => (j.platform || "boss") === def.platform);
    return {
      platform: def.platform,
      label: def.label,
      short_label: def.short_label,
      ...summarizeSet(subset),
    };
  });
  return {
    A: summary,
    by_platform: byPlatform,
    eligible_jobs: eligibleJobs.length,
    filtered_out: jobs.length - eligibleJobs.length,
    direct_apply: eligibleJobs.filter((j) => j.apply_advice === "DIRECT_APPLY").length,
    revise_first: eligibleJobs.filter((j) => j.apply_advice === "REVISE_FIRST").length,
    low_fit: eligibleJobs.filter((j) => j.apply_advice === "LOW_FIT").length,
    delivered: summary.delivered,
    replied: summary.replied,
    interviews: summary.interviews,
    drafts: summary.drafts,
    skipped: eligibleJobs.filter((j) => j.zone === "SKIP" || j.status === "SKIP").length,
    total_jobs: jobs.length,
  };
}

function hydrateJob(row) {
  return {
    ...row,
    platform: row.platform || "boss",
    platform_stage: row.platform_stage || "",
    last_synced_at: row.last_synced_at || "",
    is_favorite: Boolean(row.is_favorite),
    parsed: safeJson(row.parsed_json, {}),
    evidence: safeJson(row.evidence_json, []),
    match: safeJson(row.match_json, {}),
    tailored_resume: safeJson(row.tailored_resume_json, {}),
    commute: safeJson(row.commute_json, {}),
    chat_messages: safeJson(row.chat_messages_json, []),
    external_meta: safeJson(row.external_meta_json, {}),
  };
}

function safeJson(text, fallback) {
  try {
    return text ? JSON.parse(text) : fallback;
  } catch {
    return fallback;
  }
}

export function getRawDb() {
  return db;
}
