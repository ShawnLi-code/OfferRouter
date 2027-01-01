use super::*;
#[path = "recovery.rs"]
pub(super) mod recovery;
use chrono::{DateTime, Utc};
use std::collections::BTreeMap;

#[derive(serde::Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(super) struct Campaign {
    pub origin: u64,
    free_route: Option<FreeRoute>,
    pub approval: u64,
    origin_sha256: String,
    approval_sha256: String,
    bindings: BTreeMap<String, Binding>,
    cities: Vec<String>,
    #[serde(default)]
    excluded_companies: Vec<String>,
    #[serde(default)]
    separate_tasks: BTreeMap<String, String>,
}
#[derive(serde::Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Binding {
    account: String,
    resume: String,
}
#[derive(serde::Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct FreeRoute {
    seq: u64,
    sha256: String,
    task: u64,
    validation_task: u64,
}
pub(super) const WAIT: &str = "等待本次 group/free 首招呼真实拟稿验证";
fn draft_ready(dir: &Path, since: i64, now: i64) -> Result<(), String> {
    let db = Connection::open_with_flags(
        dir.join("group-draft.sqlite"),
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .map_err(|_| WAIT)?;
    let (ts, model, hash): (i64, String, String) = db
        .query_row(
            "SELECT started,model,greeting_hash FROM attempts ORDER BY id DESC LIMIT 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .map_err(|_| WAIT)?;
    if ts < since
        || ts > now
        || !crate::draft::free_model(Some(&model))
        || hash.len() != 64
        || !hash.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(WAIT.into());
    }
    Ok(())
}
const OUT: &str = "超出本次任务授权";
const STOP: &str = "前次结果待核实";
const FILE: &str = "chat-flight.sqlite";
fn database(dir: &Path) -> Result<Connection, String> {
    Connection::open_with_flags(dir.join("router.db"), OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| "投递记录不可用".into())
}
const SENT:&str="SELECT DISTINCT job_id FROM delivery_logs WHERE platform=?1 AND julianday(created_at)>=julianday(?2) AND (status IN ('DELIVERED','SENT') OR (action='FIRST_GREETING' AND text_sent=1)) AND action IN ('AUTO_SEND','LIEPIN_APPLY','ZHAOPIN_APPLY','NOWCODER_APPLY','JOB51_APPLY','FIRST_GREETING')";
// The host closes the pending question immediately after a free-text reply.
// Only that specific close event is metadata; every other owner event still stops.
fn resumed_question(
    rows: &[Value],
    p: &Policy,
    origin: u64,
    approval: u64,
    text: &str,
) -> Option<u64> {
    let cmd = text.trim().trim_end_matches(['。', '！', '!']);
    if !matches!(cmd, "继续" | "继续呀" | "继续投递" | "继续原批") {
        return None;
    }
    let at = |id: u64| rows.iter().find(|r| r["seq"] == id);
    let agent = |v: &Value| v["kind"] == "message" && v["by"] == p.agent && v["via"] == p.owner;
    let close = at(approval.checked_add(1)?)?;
    let report = at(approval.checked_sub(1)?)?;
    let thread = report["card"]["record"].as_u64()?;
    let task = at(thread)?;
    let session = task["card"]["session"].as_str()?;
    let relay = at(approval.checked_add(2)?)?;
    if !session.starts_with("codex:")
        || !agent(task)
        || task["reply"] != origin
        || task["card"]["type"] != "dispatch"
        || !agent(report)
        || report["card"]["type"] != "task-end"
        || report["card"]["state"] != "asking"
        || report["card"]["session"] != session
        || close["kind"] != "close"
        || close["by"] != p.owner
        || close["target"] != report["seq"]
        || !agent(relay)
        || relay["reply"] != approval
        || relay["thread"] != thread
        || relay["sentVia"] != "relay"
        || !relay["cid"]
            .as_str()?
            .starts_with(&format!("relay:{session}:"))
        || relay["text"].as_str()?.lines().next()?.trim() != text.trim()
        || rows.iter().any(|r| {
            matches!(r["kind"].as_str(), Some("edit" | "retract"))
                && [task, report, relay, close]
                    .iter()
                    .any(|t| r["target"] == t["seq"])
        })
    {
        return None;
    }
    close["seq"].as_u64()
}
impl Campaign {
    fn authority(
        &self,
        p: &Policy,
        now: i64,
    ) -> Result<(String, i64, BTreeMap<String, u32>), String> {
        let records = p.records()?;
        let direct = |seq: u64, hash: &str| -> Result<(&str, &str, i64), String> {
            let m = records.iter().find(|m| m["seq"] == seq).ok_or(OUT)?;
            let text = m["text"].as_str().ok_or(OUT)?;
            let ts = m["ts"].as_str().ok_or(OUT)?;
            if m["by"] != p.owner
                || !m["via"].is_null()
                || m["kind"] != "message"
                || digest(text.as_bytes()) != hash
            {
                return Err(OUT.into());
            }
            Ok((
                text,
                ts,
                DateTime::parse_from_rfc3339(ts)
                    .map_err(|_| OUT)?
                    .timestamp(),
            ))
        };
        let (source, start, issued) = direct(self.origin, &self.origin_sha256)?;
        let (renewal, _, renewed) = direct(self.approval, &self.approval_sha256)?;
        let closed = resumed_question(&records, p, self.origin, self.approval, renewal);
        let mut links = vec![];
        if let Some(route) = &self.free_route {
            let (instruction, _, ts) = direct(route.seq, &route.sha256)?;
            if route.seq <= self.approval
                || ts < renewed
                || ts > now
                || renewal.trim() != format!("继续 #{} 同一批，先验证免费组", self.origin)
                || instruction.trim() != "使用 group/free 验证拟稿"
            {
                return Err(OUT.into());
            }
            links.push(route.seq);
            for (task, request, words) in [
                (route.task, self.approval, renewal),
                (route.validation_task, self.approval, renewal),
                (route.validation_task, route.seq, instruction),
            ] {
                let t = records
                    .iter()
                    .find(|m| {
                        m["seq"] == task
                            && m["by"] == p.agent
                            && m["via"] == p.owner
                            && m["card"]["type"] == "dispatch"
                    })
                    .ok_or(OUT)?;
                let session = t["card"]["session"].as_str().ok_or(OUT)?;
                if !session.starts_with("codex:")
                    || (task == route.task && t["reply"] != self.origin)
                    || route.task == route.validation_task
                {
                    return Err(OUT.into());
                }
                let relay = records
                    .iter()
                    .find(|v| {
                        v["by"] == p.agent
                            && v["via"] == p.owner
                            && v["kind"] == "message"
                            && v["thread"] == task
                            && v["reply"] == request
                            && v["sentVia"] == "relay"
                            && v["cid"]
                                .as_str()
                                .is_some_and(|s| s.starts_with(&format!("relay:{session}:")))
                            && v["text"].as_str().and_then(|s| s.lines().next()) == Some(words)
                    })
                    .ok_or(OUT)?;
                links.extend([task, relay["seq"].as_u64().ok_or(OUT)?]);
            }
        }
        if self.approval < self.origin
            || (self.approval != self.origin
                && self.free_route.is_none()
                && closed.is_none()
                && renewal != format!("继续 #{} 同一批", self.origin))
        {
            return Err(OUT.into());
        }
        let mut unrelated = std::collections::HashSet::new();
        for m in &records {
            let id = m["seq"].as_u64().unwrap();
            if id > self.origin
                && matches!(m["kind"].as_str(), Some("edit" | "retract"))
                && (m["target"] == self.origin
                    || m["target"] == self.approval
                    || m["target"].as_u64().is_some_and(|n| links.contains(&n))
                    || m["target"]
                        .as_u64()
                        .is_some_and(|id| unrelated.contains(&id))
                    || m["target"].is_null())
            {
                return Err("会话有编辑或撤回".into());
            }
            if id > self.approval
                && m["by"] == p.owner
                && Some(id) != closed
                && !self.free_route.as_ref().is_some_and(|r| r.seq == id)
            {
                // A separately reviewed attachment follow-up never grants or
                // extends an application. Require the independent task record too.
                if let Some(hash) = self.separate_tasks.get(&id.to_string()) {
                    let (text, _, sent) = direct(id, hash)?;
                    let interrupt=regex::Regex::new("停|等|别|先|缓|改|撤|打断|取消|不要|中止|终止|结束|放弃|算了|不用|投|申请|批|份|授权|#|[0-9]").unwrap();
                    if sent >= renewed
                        && text.contains("附件简历")
                        && text.contains("回复")
                        && !interrupt.is_match(text)
                        && m["reply"].is_null()
                        && m["thread"].is_null()
                    {
                        if let Some(task) = records.iter().find(|t| {
                            t["seq"].as_u64().is_some_and(|n| n > id)
                                && t["kind"] == "message"
                                && t["by"] == p.agent
                                && t["via"] == p.owner
                                && t["card"]["type"] == "item"
                                && t["card"]["owner"] == p.owner
                                && t["card"]["source"]["seq"] == id
                                && t["card"]["source"]["room"]
                                    == format!("dm-{}+{}", p.agent, p.owner)
                                && t["cid"]
                                    .as_str()
                                    .is_some_and(|v| v.starts_with("task-item:codex:"))
                        }) {
                            unrelated.insert(id);
                            unrelated.insert(task["seq"].as_u64().unwrap());
                            continue;
                        }
                    }
                }
                return Err("本人有后续消息，请重新核对".into());
            }
        }
        // Tonight ends at midnight UTC+8. Renewing cannot move the start or end.
        let until = ((issued + 28800).div_euclid(86400) + 1) * 86400 - 28800;
        if issued > renewed || renewed > now || now >= until {
            return Err("任务授权超时".into());
        }
        let (_, line) = source.rsplit_once("今晚在").ok_or(OUT)?;
        let directive = line.split(['。', '\n']).next().ok_or(OUT)?;
        let re =
            regex::Regex::new(r"^(BOSS|智联|猎聘|前程无忧|牛客)\s*再?投\s*([0-9]+)\s*份$").unwrap();
        let mut limits = BTreeMap::new();
        for part in directive.split(['，', ',', '、']) {
            if part.starts_with("按这个节奏") {
                break;
            }
            let cap = re.captures(part.trim()).ok_or(OUT)?;
            let platform = match &cap[1] {
                "BOSS" => "boss",
                "智联" => "zhaopin",
                "猎聘" => "liepin",
                "前程无忧" => "job51",
                _ => "nowcoder",
            };
            let n = cap[2].parse::<u32>().map_err(|_| OUT)?;
            if n == 0 || limits.insert(platform.to_string(), n).is_some() {
                return Err(OUT.into());
            }
        }
        Ok((start.into(), until, limits))
    }
    pub fn check(
        &self,
        p: &Policy,
        dir: &Path,
        plan: &Plan,
        scope: &Value,
        index: usize,
    ) -> Result<(i64, BTreeMap<String, u32>), String> {
        let (start, until, mut left) = self.authority(p, Utc::now().timestamp())?;
        if dir.join(FILE).exists() {
            let ledger =
                Connection::open_with_flags(dir.join(FILE), OpenFlags::SQLITE_OPEN_READ_ONLY)
                    .map_err(|_| STOP)?;
            if ledger
                .query_row("SELECT EXISTS(SELECT 1 FROM pending)", [], |r| {
                    r.get::<_, bool>(0)
                })
                .map_err(|_| STOP)?
            {
                return Err(STOP.into());
            }
        }
        let db = database(dir)?;
        for (plat, n) in &mut left {
            let used: u32 = db
                .query_row(
                    &format!("SELECT count(*) FROM ({SENT})"),
                    [plat, &start],
                    |r| r.get(0),
                )
                .map_err(|_| STOP)?;
            *n = n.saturating_sub(used);
        }
        let mut budget = left.clone();
        for (j, target) in plan.jobs[index..]
            .iter()
            .zip(scope["jobs"].as_array().ok_or(OUT)?[index..].iter())
        {
            if self.excluded_companies.iter().any(|company| {
                target["company_name"]
                    .as_str()
                    .is_some_and(|v| v.contains(company))
                    || target["companyKey"] == *company
            }) {
                return Err(OUT.into());
            }
            let b = self.bindings.get(&j.platform).ok_or(OUT)?;
            let n = budget.get_mut(&j.platform).ok_or(OUT)?;
            if *n == 0
                || j.continuation.is_some()
                || j.greeting_only
                || j.account.as_ref().or(plan.account.as_ref()) != Some(&b.account)
                || (if j.platform == "boss" {
                    scope["resumeSha256"] != b.resume
                } else {
                    j.resume.as_ref().or(plan.resume.as_ref()) != Some(&b.resume)
                })
            {
                return Err(OUT.into());
            }
            let city:String=db.query_row("SELECT city FROM jobs WHERE id=?1 AND platform=?2 AND status='NEW' AND filter_status='PASS' AND zone='GREEN' AND boss_unread_count=0 AND chat_messages_json='[]' AND (job_title LIKE '%测试%' OR upper(job_title) LIKE '%QA%')",rusqlite::params![j.id,j.platform],|r|r.get(0)).map_err(|_|OUT)?;
            if !self
                .cities
                .iter()
                .any(|name| city.split_whitespace().next() == Some(name.as_str()))
            {
                return Err(OUT.into());
            }
            *n -= 1;
        }
        if let Some(route) = &self.free_route {
            let records = p.records()?;
            let r = records.iter().find(|v| v["seq"] == route.seq).ok_or(OUT)?;
            let since = DateTime::parse_from_rfc3339(r["ts"].as_str().ok_or(OUT)?)
                .map_err(|_| OUT)?
                .timestamp();
            draft_ready(dir, since, Utc::now().timestamp())?;
        }
        Ok((until, left))
    }
    pub fn acquire(&self, dir: &Path, id: i64, hash: &str) -> Result<Flight, String> {
        reserve_flight(dir, id, hash, self.origin, self.approval)
    }
}
pub(super) fn acquire_local(dir: &Path, id: i64, hash: &str) -> Result<Flight, String> {
    reserve_flight(dir, id, hash, 0, 0)
}
fn reserve_flight(
    dir: &Path,
    id: i64,
    hash: &str,
    origin: u64,
    approval: u64,
) -> Result<Flight, String> {
    let db = Connection::open(dir.join(FILE)).map_err(|_| STOP)?;
    db.execute_batch("CREATE TABLE IF NOT EXISTS pending(slot INTEGER PRIMARY KEY,origin INTEGER,approval INTEGER,job INTEGER,scope TEXT); BEGIN IMMEDIATE;").map_err(|_|STOP)?;
    db.execute(
        "INSERT INTO pending VALUES(1,?1,?2,?3,?4)",
        rusqlite::params![origin, approval, id, hash],
    )
    .map_err(|_| STOP)?;
    Ok(Flight(db))
}
// Uncommitted reservation rolls back before dispatch. Once started, interruption
// or an ambiguous outcome leaves the slot occupied across restarts and renewals.
pub(super) struct Flight(Connection);
impl Flight {
    /// Release only a committed local reservation after a proven pre-send refusal
    /// (zero image and zero text sent). Claim and company reservation files stay locked.
    pub fn release_unsent(self, id: i64) -> Result<(), String> {
        self.0
            .execute("DELETE FROM pending WHERE slot=1 AND job=?1", [id])
            .map_err(|_| STOP.to_string())?;
        Ok(())
    }

    pub fn start(&self) -> Result<(), String> {
        self.0.execute_batch("COMMIT").map_err(|_| STOP.into())
    }
    pub fn finish(self, dir: &Path, j: &Item) -> Result<(), String> {
        let db = database(dir)?;
        let sent: bool = db
            .query_row(
                &format!("SELECT EXISTS(SELECT 1 FROM ({SENT}) WHERE job_id=?3)"),
                rusqlite::params![j.platform, "1970-01-01", j.id],
                |r| r.get(0),
            )
            .map_err(|_| STOP)?;
        if !sent {
            return Err(STOP.into());
        }
        self.0
            .execute("DELETE FROM pending WHERE slot=1 AND job=?1", [j.id])
            .map_err(|_| STOP)?;
        Ok(())
    }
    /// Record a single-job non-risk skip in the local ledger and free the
    /// global pending slot. Job/company/attempt reservations stay locked so
    /// the skipped job is isolated and cannot be retried by a later batch.
    pub fn release_skipped(self, id: i64, reason: &str, space: &str, diagnostics: &str) -> Result<(), String> {
        self.0
            .execute_batch("BEGIN IMMEDIATE")
            .map_err(|_| STOP.to_string())?;
        let scope: String = match self
            .0
            .query_row("SELECT scope FROM pending WHERE slot=1 AND job=?1", [id], |r| r.get(0))
        {
            Ok(v) => v,
            Err(_) => {
                let _ = self.0.execute_batch("ROLLBACK");
                return Err(STOP.into());
            }
        };
        let result = (|| -> Result<(), String> {
            self.0
                .execute_batch(
                    "CREATE TABLE IF NOT EXISTS skipped_history(
                       job INTEGER,reason TEXT,scope TEXT,space TEXT,
                       diagnostics TEXT DEFAULT '{}',
                       at_utc TEXT DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(job))",
                )
                .map_err(|_| STOP.to_string())?;
            let has_diagnostics = {
                let mut stmt = self
                    .0
                    .prepare("PRAGMA table_info(skipped_history)")
                    .map_err(|_| STOP.to_string())?;
                let cols = stmt
                    .query_map([], |r| r.get::<_, String>(1))
                    .map_err(|_| STOP.to_string())?
                    .flatten()
                    .collect::<Vec<_>>();
                cols.iter().any(|c| c == "diagnostics")
            };
            if !has_diagnostics {
                self.0
                    .execute_batch("ALTER TABLE skipped_history ADD COLUMN diagnostics TEXT DEFAULT '{}'")
                    .map_err(|_| STOP.to_string())?;
            }
            self.0
                .execute(
                    "INSERT OR REPLACE INTO skipped_history(job,reason,scope,space,diagnostics) VALUES(?1,?2,?3,?4,?5)",
                    rusqlite::params![id, reason, scope, space, diagnostics],
                )
                .map_err(|_| STOP.to_string())?;
            let removed = self
                .0
                .execute("DELETE FROM pending WHERE slot=1 AND job=?1", [id])
                .map_err(|_| STOP.to_string())?;
            if removed != 1 {
                return Err(STOP.to_string());
            }
            Ok(())
        })();
        match result {
            Ok(()) => self.0.execute_batch("COMMIT").map_err(|_| STOP.to_string()),
            Err(e) => {
                let _ = self.0.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    }
}

#[cfg(test)]
#[tokio::test]
async fn campaign_renew_interrupt_and_accounting() {
    let dir = env::temp_dir().join(format!("or-campaign-{}", rand::random::<u64>()));
    fs::create_dir(&dir).unwrap();
    let db = Database::open_in_dir(&dir).unwrap();
    let mut ids = vec![];
    for i in 0..3 {
        let (id,_)=db.upsert_job(&json!({"platform":"boss","external_id":format!("demo{i}"),"job_title":"测试","company_name":format!("虚构公司{i}"),"job_url":format!("https://www.zhipin.com/job_detail/demo{i}.html"),"status":"NEW"})).unwrap();
        ids.push(id);
    }
    drop(db);
    let db = Connection::open(dir.join("router.db")).unwrap();
    db.execute("UPDATE jobs SET city='深圳',zone='GREEN',filter_status='PASS',chat_messages_json='[]',boss_unread_count=0",[]).unwrap();
    let png = b"\x89PNG\r\n\x1a\n";
    fs::create_dir_all(dir.join("resume-assets")).unwrap();
    fs::write(dir.join("resume-assets/resume-image.png"), png).unwrap();
    let source = "今晚在 BOSS 投 2 份，智联投 3 份。";
    let renewal = "继续 #1 同一批";
    let ts = Utc::now().to_rfc3339();
    let msg = |seq: u64, text: &str| json!({"seq":seq,"text":text,"by":"usr_demo","kind":"message","ts":ts});
    let log = dir.join("fixture.jsonl");
    let history = format!(
        "{}\n{}\n{}\n",
        msg(1, source),
        msg(2, "暂停"),
        msg(3, renewal)
    );
    fs::write(&log, &history).unwrap();
    let config = json!({"origin":1,"approval":3,"origin_sha256":digest(source.as_bytes()),"approval_sha256":digest(renewal.as_bytes()),"cities":["深圳"],"bindings":{"boss":{"account":"demo","resume":digest(png)}}});
    fs::write(dir.join("campaign.json"), config.to_string()).unwrap();
    let plan = |i: usize| {
        parse(&json!({"accountId":"demo","profileId":"Profile 1","jobs":[{"id":ids[i],"platform":"boss","greetingText":"你好"}]}).to_string()).unwrap()
    };
    let call = |p, seq| execute_in(p, false, Some(seq), dir.clone());
    let preview = call(plan(0), None).await.unwrap();
    assert_eq!(preview["status"], "AUTHORIZED", "{preview}");
    assert_eq!(preview["remaining"]["boss"], 2);
    assert_eq!(preview["remaining"]["zhaopin"], 3);
    let mut wrong = plan(0);
    wrong.account = Some("other".into());
    assert_eq!(call(wrong, None).await.unwrap()["status"], "SCOPE_REVIEW");
    let mut first = plan(0);
    first.expected = Some(preview["requestSha256"].as_str().unwrap().into());
    assert_eq!(
        call(plan(0), Some(1)).await.unwrap()["status"],
        "SCOPE_REVIEW"
    );
    assert_eq!(call(first, Some(3)).await.unwrap()["status"], "COMPLETED");
    let mut replay = plan(0);
    replay.expected = Some(preview["requestSha256"].as_str().unwrap().into());
    assert!(call(replay, Some(3)).await.is_err());
    let sent = |id: i64| {
        db.execute("INSERT INTO delivery_logs(job_id,company_name,track_key,profile_id,platform,action,status,created_at) VALUES(?1,'demo','A','Profile 1','boss','AUTO_SEND','DELIVERED',?2)",rusqlite::params![id,ts]).unwrap()
    };
    sent(ids[0]);
    sent(ids[0]);
    assert_eq!(call(plan(1), None).await.unwrap()["remaining"]["boss"], 1);
    fs::write(&log, format!("{history}{}\n", msg(4, "等下"))).unwrap();
    assert_eq!(call(plan(1), None).await.unwrap()["status"], "STOPPED");
    fs::write(
        &log,
        format!("{history}{}\n{}\n", msg(4, "等下"), msg(5, renewal)),
    )
    .unwrap();
    let mut renewed = config.clone();
    renewed["approval"] = json!(5);
    fs::write(dir.join("campaign.json"), renewed.to_string()).unwrap();
    assert_eq!(call(plan(1), None).await.unwrap()["remaining"]["boss"], 1);
    let p = Policy::fixture(&dir);
    let c = p.campaign.as_ref().unwrap();
    assert!(c.authority(&p, Utc::now().timestamp() + 86400).is_err());
    let f = c.acquire(&dir, ids[1], "scope").unwrap();
    f.start().unwrap();
    assert!(c.acquire(&dir, ids[2], "other").is_err());
    assert_eq!(call(plan(2), None).await.unwrap()["status"], "STOPPED");
    sent(ids[1]);
    f.finish(&dir, &plan(1).jobs[0]).unwrap();
    assert_eq!(call(plan(2), None).await.unwrap()["status"], "SCOPE_REVIEW");
}

#[cfg(test)]
#[test]
fn separate_followup_is_never_a_grant() {
    let dir = env::temp_dir().join(format!("or-split-{}", rand::random::<u64>()));
    fs::create_dir(&dir).unwrap();
    let p = Policy::fixture(&dir);
    let ts = Utc::now();
    let source = "今晚在 BOSS 投 4 份。";
    let check = |text: &str, card: bool, hash: &str| {
        let a =
            json!({"by":"usr_demo","seq":1,"kind":"message","ts":ts.to_rfc3339(),"text":source});
        let b = json!({"by":"usr_demo","seq":2,"kind":"message","ts":ts.to_rfc3339(),"text":text});
        let t = json!({"by":"ai-demo","seq":3,"kind":"message","cid":"task-item:codex:demo","via":"usr_demo","card":{"type":"item","owner":"usr_demo","source":{"room":"dm-ai-demo+usr_demo","seq":2}}});
        fs::write(
            dir.join("test.jsonl"),
            format!(
                "{a}\n{b}\n{}",
                if card { t.to_string() } else { String::new() }
            ),
        )
        .unwrap();
        let c:Campaign=serde_json::from_value(json!({"origin":1,"approval":1,"origin_sha256":digest(source.as_bytes()),"approval_sha256":digest(source.as_bytes()),"cities":[],"bindings":{},"separate_tasks":{"2":digest(hash.as_bytes())}})).unwrap();
        c.authority(&p, ts.timestamp()).is_ok()
    };
    let text = "之前要附件简历的帮我回复";
    assert!(check(text, true, text));
    assert!(!check(text, false, text));
    assert!(!check(text, true, "other"));
    let stop = "停一下，之前要附件简历的帮我回复";
    assert!(!check(stop, true, stop));
}

#[cfg(test)]
#[test]
fn only_linked_close_is_metadata() {
    let p = Policy::fixture(Path::new("."));
    let agent = |id: u64| json!({"seq":id,"by":"ai-demo","via":"usr_demo","kind":"message"});
    let mut t = agent(2);
    t["reply"] = json!(1);
    t["card"] = json!({"type":"dispatch","session":"codex:demo"});
    let mut r = agent(3);
    r["card"] = json!({"type":"task-end","record":2,"session":"codex:demo","state":"asking"});
    let close = json!({"seq":5,"kind":"close","by":"usr_demo","target":3});
    let mut relay = agent(6);
    relay["reply"] = json!(4);
    relay["thread"] = json!(2);
    relay["sentVia"] = json!("relay");
    relay["text"] = json!("继续呀\n原批");
    relay["cid"] = json!("relay:codex:demo:abc");
    let mut rows = vec![t, r, close, relay];
    let check = |v: &[Value], s: &str| resumed_question(v, &p, 1, 4, s);
    assert_eq!(check(&rows, "继续呀 "), Some(5));
    assert_eq!(check(&rows, "还在继续是吧"), None);
    assert_eq!(check(&rows, "暂停"), None);
    rows[2]["target"] = json!(1);
    assert_eq!(check(&rows, "继续呀"), None);
    rows[2]["target"] = json!(3);
    rows[3]["thread"] = json!(7);
    assert_eq!(check(&rows, "继续呀"), None);
}

#[test]
fn latest_draft_must_be_free_and_after_instruction() {
    let dir = env::temp_dir().join(format!("or-route-{}", rand::random::<u64>()));
    fs::create_dir(&dir).unwrap();
    assert!(draft_ready(&dir, 10, 15).is_err());
    let db = Connection::open(dir.join("group-draft.sqlite")).unwrap();
    db.execute_batch("CREATE TABLE attempts(id INTEGER PRIMARY KEY,started INTEGER,model TEXT,greeting_hash TEXT);INSERT INTO attempts VALUES(1,11,'hy4flash-free',hex(zeroblob(32)))").unwrap();
    assert!(draft_ready(&dir, 10, 15).is_ok());
    assert!(draft_ready(&dir, 12, 15).is_err());
    db.execute_batch("INSERT INTO attempts VALUES(2,13,'group/free',hex(zeroblob(32)))")
        .unwrap();
    assert!(draft_ready(&dir, 10, 15).is_err());
    db.execute_batch("INSERT INTO attempts VALUES(3,14,NULL,NULL)")
        .unwrap();
    assert!(draft_ready(&dir, 10, 15).is_err());
}
