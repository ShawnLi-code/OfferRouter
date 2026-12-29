use super::*;

const CLOSED: &str = "Boss 上该职位已下线或停止招聘，无法发起沟通";

pub(crate) fn recover(args: &[String]) -> Result<Value, String> {
    let dir = env::var_os("OFFERROUTER_DATA_DIR")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .ok_or("需设置绝对数据目录")?;
    let usage = "recover-unavailable JOB [LOG SCOPE --confirm]";
    let id = args
        .first()
        .and_then(|s| s.parse::<i64>().ok())
        .filter(|i| *i > 0)
        .ok_or(usage)?;
    match args {
        [_] => resolve(&dir, id, None),
        [_, log, scope, flag] if flag == "--confirm" => {
            resolve(&dir, id, Some((log.parse().map_err(|_| usage)?, scope)))
        }
        _ => Err(usage.into()),
    }
}

// Only the pre-chat exit in deliver_boss.js emits this message. Missing
// flags alone are never evidence. Keep every job/company reservation.
pub(crate) fn resolve(dir: &Path, id: i64, expected: Option<(i64, &str)>) -> Result<Value, String> {
    let flags = if expected.is_some() {
        OpenFlags::SQLITE_OPEN_READ_WRITE
    } else {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    };
    let ledger = Connection::open_with_flags(dir.join(FILE), flags).map_err(|_| STOP)?;
    if expected.is_some() {
        ledger.execute_batch("BEGIN IMMEDIATE").map_err(|_| STOP)?;
    }
    let scope:String=ledger.query_row("SELECT scope FROM pending WHERE slot=1 AND job=?1 AND (SELECT count(*) FROM pending)=1",[id],|r|r.get(0)).map_err(|_|STOP)?;
    if scope.len() != 64 || !scope.bytes().all(|x| x.is_ascii_hexdigit()) {
        return Err(STOP.into());
    }
    let attempt = fs::metadata(dir.join(format!("batch-{id}.attempt")))
        .and_then(|m| m.modified())
        .map_err(|_| STOP)?;
    let db = database(dir)?;
    db.execute_batch("BEGIN").map_err(|_| STOP)?;
    let (log, created): (i64, String) = db
        .query_row(
            "SELECT l.id,l.created_at FROM jobs j JOIN delivery_logs l ON j.id=l.job_id
         WHERE j.id=?1 AND j.platform='boss' AND j.status='PREPARED'
         AND j.chat_messages_json='[]' AND j.boss_unread_count=0
         AND j.boss_stage='' AND j.platform_stage=''
         AND l.platform='boss' AND l.action='AUTO_SEND' AND l.status='PREPARED'
         AND l.detail=?2 AND l.image_sent=0 AND l.text_sent=0 AND l.image_status='NONE'
         AND l.proof_json='{}' AND (SELECT count(*) FROM delivery_logs WHERE job_id=?1)=1",
            rusqlite::params![id, CLOSED],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|_| STOP)?;
    if DateTime::parse_from_rfc3339(&created)
        .map_err(|_| STOP)?
        .timestamp_millis()
        < DateTime::<Utc>::from(attempt).timestamp_millis()
    {
        return Err(STOP.into());
    }
    if let Some((wanted, hash)) = expected {
        if wanted != log || hash != scope {
            return Err(STOP.into());
        }
        ledger.execute_batch("CREATE TABLE IF NOT EXISTS unavailable_history(job INTEGER,log INTEGER,scope TEXT,at_utc TEXT DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(job,log))").map_err(|_|STOP)?;
        ledger
            .execute(
                "INSERT INTO unavailable_history(job,log,scope) VALUES(?1,?2,?3)",
                rusqlite::params![id, log, scope],
            )
            .map_err(|_| STOP)?;
        if ledger
            .execute(
                "DELETE FROM pending WHERE slot=1 AND job=?1 AND scope=?2",
                rusqlite::params![id, scope],
            )
            .map_err(|_| STOP)?
            != 1
        {
            return Err(STOP.into());
        }
        ledger.execute_batch("COMMIT").map_err(|_| STOP)?;
    }
    Ok(
        json!({"ok":true,"job":id,"log":log,"scope":scope,"reason":"JOB_UNAVAILABLE","sent":false,"released":expected.is_some()}),
    )
}

const INCOMING_DETAIL: &str = "投递暂停，未确证完成：CHECK_INCOMING";
const INCOMING_USAGE: &str = "recover-incoming JOB SPACE | JOB LOG SCOPE SPACE --confirm";

const INCOMING_PROBE_JS: &str = r#"
const task = await useTaskSpace(__ARGS__.space);
try {
  const pages = await task.pages();
  if (pages.length !== 1) {
    console.log("RESULT_JSON:" + JSON.stringify({status:"CHECK_SPACE",space:__ARGS__.space,sent:false,readOnly:true}));
  } else {
    const result = await pages[0].evaluate(async (meta) => {
      const fail = status => ({status,space:meta.space,sent:false,readOnly:true});
      if (location.protocol !== "https:" || location.host !== "www.zhipin.com"
          || !location.pathname.startsWith("/web/geek/chat")) return fail("CHECK_TARGET");
      const body = document.body?.innerText || "";
      if (/verify-slider|security-check|\/security(?:\/|$)|\/web\/user/i.test(location.pathname)
          || /安全验证|验证码|请登录|扫码登录|滑块|操作频繁|人机验证|账号异常|访问过于频繁|拖动滑块|访问异常|达到上限|已达上限|今日沟通已达|沟通次数已达|次数不足|今日已达|开通会员后|支付后/.test(body)) {
        return fail("VERIFICATION_REQUIRED");
      }
      if ([...document.querySelectorAll(".dialog-wrap,.boss-popup__wrapper,[role=dialog]")]
          .some(e => e.offsetHeight > 0)) return fail("CHECK_DIALOG");
      const navs = document.querySelectorAll(".user-nav .nav-figure");
      if (navs.length !== 1) return fail("CHECK_ACCOUNT");
      const name = navs[0].querySelector(".label-text")?.innerText.trim();
      const avatar = navs[0].querySelector("img")?.src.match(/\/avatar\/\d+\/([a-f0-9]{32,})/i)?.[1];
      if (!name || !avatar || !/^[1-9]\d*$/.test(String(window._PAGE?.userId))) return fail("CHECK_ACCOUNT");
      async function sha(value) {
        const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
        return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
      }
      const active = document.querySelectorAll(".user-list li.active,.chat-user li.active,li.friend-content.active,.friend-content.selected");
      if (active.length !== 1) return fail("CHECK_TARGET");
      const row = active[0];
      const sources = [row, row.parentElement, row.closest("li"), row.querySelector(".friend-content")]
        .map(e => e?.__vue__?._props?.source || e?.__vue__?.source).filter(Boolean);
      if (!sources.length || sources.some(s => s.encryptJobId !== meta.jobId || s.brandName !== meta.company
          || !String(s.encryptUid || s.encryptBossId || s.uid || ""))) return fail("CHECK_TARGET");
      const peers = new Set(sources.map(s=>String(s.encryptUid || s.encryptBossId || s.uid || "").trim()));
      if (peers.size !== 1 || peers.has("") || document.querySelectorAll(".chat-conversation").length !== 1) return fail("CHECK_TARGET");
      const panel = document.querySelector(".chat-conversation");
      if (!panel || panel.querySelector(".position-name")?.innerText.trim() !== meta.title) return fail("CHECK_TARGET");
      if (panel.querySelector(".loading,.sending,.failed,.send-fail,[aria-busy=true]")) return fail("CHECK_HISTORY");
      const lists = panel.querySelectorAll(".chat-message .im-list");
      if (lists.length !== 1) return fail("CHECK_TARGET");
      if (lists[0].scrollHeight > lists[0].clientHeight + 2 && lists[0].scrollTop > 1) return fail("CHECK_HISTORY");
      const transcript = [];
      const rows = [...lists[0].children];
      if (rows.some(e => !e.classList.contains("message-item"))) return fail("CHECK_HISTORY");
      const isPk = e => {
        const m = e.__vue__?._props?.message;
        const label = "你与该职位竞争者PK情况";
        return m?.messageType === "articles" && m.type === 4 && m.bodyType === 16 && m.templateId === 1
          && m.isSelf === false && m.text === label
          && e.querySelector(".articles-center .message-card-top-title")?.innerText.trim() === label;
      };
      const items = rows.filter(e => !isPk(e));
      const ids = new Set();
      let incoming = 0;
      let self = 0;
      for (const e of items) {
        const msg = e.__vue__?._props?.message;
        const mine = e.classList.contains("item-myself");
        if (typeof msg?.isSelf !== "boolean" || msg.isSelf !== mine) return fail("CHECK_HISTORY");
        if (mine) { self++; continue; }
        if (e.matches(".item-system,.message-self,[data-sender=self],[data-sender=system]")
            || e.querySelector(".im-message__bubble--me")
            || /^(system|notice|auto_greeting|recall)$/i.test(msg.messageType || "")
            || msg.isSystem || msg.isRecalled || msg.revoked) return fail("CHECK_HISTORY");
        if (msg.messageType === "articles" || msg.messageType === "image"
            || e.querySelector(".message-card,.message-card-wrap,.articles-center,.message-image"))
          return fail("CHECK_HISTORY");
        if (e.dataset?.autoGreeting === "true" || e.dataset?.messageType === "auto_greeting"
            || e.querySelector(".auto-greeting,[data-auto-greeting=true]")) return fail("CHECK_HISTORY");
        const id = String(e.dataset.messageId || msg.mid || msg.messageId || "");
        if (!id || ids.has(id)) return fail("CHECK_HISTORY");
        ids.add(id);
        const raw = typeof msg.text === "string" ? msg.text : (e.innerText || "");
        if (!raw.trim()) return fail("CHECK_HISTORY");
        if (e.querySelector(".sending,.failed,.send-fail") || /发送失败/.test(e.innerText || "")) return fail("CHECK_HISTORY");
        transcript.push([id, raw, msg.messageType]);
        incoming++;
      }
      if (self !== 0 || incoming !== 2 || items.length !== 2) {
        return {status:"CHECK_INCOMING",space:meta.space,sent:false,readOnly:true,incoming,self,total:items.length};
      }
      return {status:"INCOMING_VERIFIED",space:meta.space,sent:false,readOnly:true,incoming,self,total:items.length,
        witness:await sha(JSON.stringify([[...peers][0],transcript])),
        jobId:meta.jobId,company:meta.company,title:meta.title,profile:await sha(name + "|" + avatar),user:await sha(String(window._PAGE.userId))};
    }, {space:__ARGS__.space, jobId:__ARGS__.jobId, company:__ARGS__.company, title:__ARGS__.title});
    console.log("RESULT_JSON:" + JSON.stringify(result));
  }
} catch (_) {
  console.log("RESULT_JSON:" + JSON.stringify({status:"CHECK_SPACE",space:__ARGS__.space,sent:false,readOnly:true}));
} finally {
  await task.handOff();
}
"#;

#[derive(Clone)]
struct IncomingEvidence {
    job: i64,
    log: i64,
    created_at: String,
    company: String,
    title: String,
    job_id: String,
}

fn valid_scope(scope: &str) -> bool {
    scope.len() == 64 && scope.bytes().all(|b| b.is_ascii_hexdigit())
}

fn valid_space(space: &str) -> bool {
    space
        .strip_prefix("boss-deliver-")
        .is_some_and(|n| n.len() == 13 && n.bytes().all(|b| b.is_ascii_digit()))
}

fn parse_incoming_args(
    args: &[String],
) -> Result<(i64, String, Option<(i64, String)>, bool), String> {
    let id = args
        .first()
        .and_then(|s| s.parse::<i64>().ok())
        .filter(|i| *i > 0)
        .ok_or(INCOMING_USAGE)?;
    let mut rest = &args[1..];
    let confirm = rest.last().is_some_and(|s| s == "--confirm");
    if confirm {
        rest = &rest[..rest.len() - 1];
    }
    if confirm || rest.len() == 3 {
        if rest.len() != 3 {
            return Err(INCOMING_USAGE.into());
        }
        let (mut log, mut scope, mut space) = (None, None, None);
        for token in rest {
            if valid_space(token) {
                if space.replace(token.clone()).is_some() {
                    return Err(INCOMING_USAGE.into());
                }
            } else if valid_scope(token) {
                if scope.replace(token.clone()).is_some() {
                    return Err(INCOMING_USAGE.into());
                }
            } else if let Ok(n) = token.parse::<i64>() {
                if n <= 0 || log.replace(n).is_some() {
                    return Err(INCOMING_USAGE.into());
                }
            } else {
                return Err(INCOMING_USAGE.into());
            }
        }
        return Ok((
            id,
            space.ok_or(INCOMING_USAGE)?,
            Some((log.ok_or(INCOMING_USAGE)?, scope.ok_or(INCOMING_USAGE)?)),
            confirm,
        ));
    }
    match rest {
        [space] if valid_space(space) => Ok((id, space.clone(), None, false)),
        _ => Err(INCOMING_USAGE.into()),
    }
}

fn incoming_evidence(dir: &Path, id: i64) -> Result<IncomingEvidence, String> {
    let db = Connection::open_with_flags(
        dir.join("router.db"),
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .map_err(|_| STOP)?;
    db.execute_batch("BEGIN").map_err(|_| STOP)?;
    let block_sql = history_block_sql("x");
    let sql = format!(
        "SELECT j.company_name,j.job_title,j.job_url,l.id,l.created_at
             FROM jobs j JOIN delivery_logs l ON l.job_id=j.id
             WHERE j.id=?1 AND j.platform='boss' AND j.status='PREPARED'
               AND j.chat_messages_json='[]' AND j.boss_unread_count=0
               AND j.boss_stage='' AND j.platform_stage=''
               AND j.zone!='RED' AND j.filter_status!='FILTERED'
               AND l.platform='boss' AND l.action='AUTO_SEND' AND l.status='PREPARED'
               AND l.detail=?2 AND l.image_sent=0 AND l.text_sent=0 AND l.image_status='NONE'
               AND l.proof_json='{{}}' AND l.company_name=j.company_name AND l.job_title=j.job_title
               AND (SELECT count(*) FROM delivery_logs WHERE job_id=?1)=1
               AND NOT EXISTS (
                 SELECT 1 FROM delivery_logs x
                 WHERE x.id!=l.id
                   AND (x.job_id=j.id OR x.company_name=j.company_name
                     OR (j.normalized_company!='' AND x.normalized_company=j.normalized_company))
                   AND {block_sql}
               )"
    );
    let (company, title, url, log, created_at): (String, String, String, i64, String) = db
        .query_row(
            &sql,
            rusqlite::params![id, INCOMING_DETAIL],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .map_err(|_| STOP)?;
    if !clean(&company, 70) || !clean(&title, 90) {
        return Err(STOP.into());
    }
    let job_id = boss_ai_router_lib::ego::extract_boss_encrypt_job_id(&url);
    if !url.starts_with("https://www.zhipin.com/job_detail/")
        || job_id.is_empty()
        || !job_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(STOP.into());
    }
    let attempt = fs::metadata(dir.join(format!("batch-{id}.attempt")))
        .and_then(|m| m.modified())
        .map_err(|_| STOP)?;
    if DateTime::parse_from_rfc3339(&created_at)
        .map_err(|_| STOP)?
        .timestamp_millis()
        < DateTime::<Utc>::from(attempt).timestamp_millis()
    {
        return Err(STOP.into());
    }
    Ok(IncomingEvidence {
        job: id,
        log,
        created_at,
        company,
        title,
        job_id,
    })
}

fn pending_scope(ledger: &Connection, id: i64) -> Result<String, String> {
    let scope: String = ledger
        .query_row(
            "SELECT scope FROM pending WHERE slot=1 AND job=?1 AND (SELECT count(*) FROM pending)=1",
            [id],
            |r| r.get(0),
        )
        .map_err(|_| STOP)?;
    if !valid_scope(&scope) {
        return Err(STOP.into());
    }
    Ok(scope)
}

fn read_evidence_and_scope(dir: &Path, id: i64) -> Result<(IncomingEvidence, String), String> {
    let ev = incoming_evidence(dir, id)?;
    let ledger = Connection::open_with_flags(dir.join(FILE), OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| STOP)?;
    let scope = pending_scope(&ledger, id)?;
    Ok((ev, scope))
}

fn verify_snapshot(ev: &IncomingEvidence, space: &str, snapshot: &Value) -> Result<(), String> {
    let ok = snapshot["status"] == "INCOMING_VERIFIED"
        && snapshot["space"] == space
        && snapshot["jobId"] == ev.job_id
        && snapshot["company"] == ev.company
        && snapshot["title"] == ev.title
        && snapshot["incoming"] == 2
        && snapshot["self"] == 0
        && snapshot["total"] == 2
        && snapshot["sent"] == false
        && snapshot["readOnly"] == true
        && snapshot["profile"].as_str().is_some_and(valid_scope)
        && snapshot["user"].as_str().is_some_and(valid_scope);
    if ok {
        Ok(())
    } else {
        Err(STOP.into())
    }
}

fn preview_json(ev: &IncomingEvidence, space: &str, scope: &str, released: bool) -> Value {
    json!({
        "ok": true,
        "status": "INCOMING_VERIFIED",
        "job": ev.job,
        "log": ev.log,
        "scope": scope,
        "space": space,
        "reason": "CHECK_INCOMING",
        "incoming": 2,
        "self": 0,
        "sent": false,
        "readOnly": !released,
        "released": released,
    })
}

fn ego_bin(dir: &Path) -> String {
    Connection::open_with_flags(
        dir.join("router.db"),
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .ok()
    .and_then(|db| {
        db.query_row(
            "SELECT value FROM settings WHERE key='ego_browser_path'",
            [],
            |r| r.get::<_, String>(0),
        )
        .ok()
    })
    .map(|s| s.trim().to_string())
    .filter(|s| !s.is_empty())
    .unwrap_or_default()
}

async fn read_space(
    dir: &Path,
    ev: &IncomingEvidence,
    space: &str,
) -> Result<Value, String> {
    let slots = boss_ai_router_lib::ego::SlotManager::new();
    let bin = ego_bin(dir);
    let (output, timed_out, cancelled) = boss_ai_router_lib::ego::run_ego_script_in_slot(
        &slots,
        "Profile 1",
        "核对原始投递会话",
        "INTERACTIVE",
        &bin,
        INCOMING_PROBE_JS,
        json!({"space":space,"jobId":ev.job_id,"company":ev.company,"title":ev.title}),
        45,
        |_| {},
    )
    .await
    .map_err(|_| STOP.to_string())?;
    if timed_out || cancelled {
        return Err(STOP.into());
    }
    boss_ai_router_lib::ego::parse_marked_json(&output).map_err(|_| STOP.to_string())
}

fn validate_probe(
    dir: &Path,
    id: i64,
    space: &str,
    ev: &IncomingEvidence,
    scope: &str,
    snapshot: &Value,
) -> Result<String, String> {
    verify_snapshot(ev, space, snapshot).map_err(|_| match snapshot["status"].as_str() {
        Some("CHECK_SPACE") => "原会话空间不可用，未解除待核",
        Some("CHECK_ACCOUNT") => "账号无法核实，未解除待核",
        Some("CHECK_TARGET") => "会话、公司或岗位不匹配，未解除待核",
        Some("VERIFICATION_REQUIRED") => "平台风控，停止恢复",
        _ => "未核实两条来信且本人零发送，未解除待核",
    })?;
    let opened = space
        .strip_prefix("boss-deliver-")
        .and_then(|s| s.parse::<i64>().ok())
        .ok_or(STOP)?;
    let attempted = fs::metadata(dir.join(format!("batch-{id}.attempt")))
        .and_then(|m| m.modified())
        .map_err(|_| STOP)?;
    let logged = DateTime::parse_from_rfc3339(&ev.created_at)
        .map_err(|_| STOP)?
        .timestamp_millis();
    if opened < DateTime::<Utc>::from(attempted).timestamp_millis()
        || opened > logged
        || !snapshot["witness"].as_str().is_some_and(valid_scope)
    {
        return Err("原空间时间或会话证据不匹配，未解除待核".into());
    }
    Ok(digest(
        json!([scope, ev.job, ev.log, ev.created_at, snapshot])
            .to_string()
            .as_bytes(),
    ))
}

async fn verify_live(
    dir: &Path,
    id: i64,
    space: &str,
) -> Result<(IncomingEvidence, String, String), String> {
    let (ev, scope) = read_evidence_and_scope(dir, id)?;
    let snapshot = read_space(dir, &ev, space).await?;
    let binding = validate_probe(dir, id, space, &ev, &scope, &snapshot)?;
    Ok((ev, binding, scope))
}

fn apply_incoming(
    dir: &Path,
    id: i64,
    space: &str,
    ev: &IncomingEvidence,
    scope: &str,
    wanted_log: i64,
    wanted_scope: &str,
) -> Result<Value, String> {
    if wanted_log != ev.log || wanted_scope != scope {
        return Err(STOP.into());
    }
    let ledger = Connection::open_with_flags(
        dir.join(FILE),
        OpenFlags::SQLITE_OPEN_READ_WRITE,
    )
    .map_err(|_| STOP)?;
    ledger.execute_batch("BEGIN IMMEDIATE").map_err(|_| STOP)?;
    let live_scope = pending_scope(&ledger, id)?;
    if live_scope != scope {
        return Err(STOP.into());
    }
    let fresh = incoming_evidence(dir, id)?;
    if fresh.log != ev.log
        || fresh.log != wanted_log
        || fresh.created_at != ev.created_at
        || fresh.company != ev.company
        || fresh.title != ev.title
        || fresh.job_id != ev.job_id
    {
        return Err(STOP.into());
    }
    ledger
        .execute_batch(
            "CREATE TABLE IF NOT EXISTS incoming_history(
               job INTEGER,log INTEGER,scope TEXT,space TEXT,
               at_utc TEXT DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(job,log))",
        )
        .map_err(|_| STOP)?;
    ledger
        .execute(
            "INSERT INTO incoming_history(job,log,scope,space) VALUES(?1,?2,?3,?4)",
            rusqlite::params![id, wanted_log, scope, space],
        )
        .map_err(|_| STOP)?;
    if ledger
        .execute(
            "DELETE FROM pending WHERE slot=1 AND job=?1 AND scope=?2",
            rusqlite::params![id, scope],
        )
        .map_err(|_| STOP)?
        != 1
    {
        return Err(STOP.into());
    }
    ledger.execute_batch("COMMIT").map_err(|_| STOP)?;
    Ok(preview_json(&fresh, space, scope, true))
}

pub(crate) async fn recover_incoming(args: &[String]) -> Result<Value, String> {
    let dir = env::var_os("OFFERROUTER_DATA_DIR")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .ok_or("需设置绝对数据目录")?;
    let (id, space, expected, confirm) = parse_incoming_args(args)?;
    if !confirm {
        let (ev, scope, _) = verify_live(&dir, id, &space).await?;
        if let Some((log, wanted)) = expected {
            if log != ev.log || wanted != scope {
                return Err(STOP.into());
            }
        }
        return Ok(preview_json(&ev, &space, &scope, false));
    }
    let (wanted_log, wanted_scope) = expected.ok_or(INCOMING_USAGE)?;
    let (ev1, scope1, _) = verify_live(&dir, id, &space).await?;
    if ev1.log != wanted_log || scope1 != wanted_scope {
        return Err(STOP.into());
    }
    let (ev2, scope2, original) = verify_live(&dir, id, &space).await?;
    if ev2.log != wanted_log
        || scope2 != wanted_scope
        || ev2.log != ev1.log
        || ev2.created_at != ev1.created_at
        || ev2.company != ev1.company
        || ev2.title != ev1.title
        || ev2.job_id != ev1.job_id
    {
        return Err(STOP.into());
    }
    let mut result = apply_incoming(
        &dir,
        id,
        &space,
        &ev2,
        &original,
        wanted_log,
        &original,
    )?;
    result["scope"] = json!(scope2);
    Ok(result)
}

#[test]
fn closed_before_chat_only() {
    let dir = env::temp_dir().join(format!("or-closed-{}", rand::random::<u64>()));
    fs::create_dir(&dir).unwrap();
    let hash = "a".repeat(64);
    let flight = acquire_local(&dir, 1, &hash).unwrap();
    claim(&dir, 1).unwrap();
    flight.start().unwrap();
    drop(flight);
    let db = Connection::open(dir.join("router.db")).unwrap();
    db.execute_batch("CREATE TABLE jobs(id,platform,status,chat_messages_json,boss_unread_count,boss_stage,platform_stage);
    INSERT INTO jobs VALUES(1,'boss','PREPARED','[]',0,'','');
    CREATE TABLE delivery_logs(id,job_id,created_at,platform,action,status,detail,image_sent,text_sent,image_status,proof_json);").unwrap();
    let apply = || resolve(&dir, 1, Some((7, &hash)));
    assert!(apply().is_err());
    db.execute(
        "INSERT INTO delivery_logs VALUES(7,1,?1,'boss','AUTO_SEND','PREPARED',?2,0,0,'NONE','{}')",
        rusqlite::params![Utc::now().to_rfc3339(), CLOSED],
    )
    .unwrap();
    assert_eq!(resolve(&dir, 1, None).unwrap()["released"], false);
    assert!(resolve(&dir, 1, Some((8, &hash))).is_err());
    assert!(resolve(&dir, 1, Some((7, "wrong"))).is_err());
    for sql in [
        "UPDATE delivery_logs SET image_sent=1",
        "UPDATE delivery_logs SET text_sent=1",
        "UPDATE delivery_logs SET detail='unknown'",
        "UPDATE jobs SET boss_unread_count=1",
        "INSERT INTO delivery_logs SELECT * FROM delivery_logs",
    ] {
        db.execute_batch(sql).unwrap();
        assert!(apply().is_err());
        db.execute(
            "UPDATE delivery_logs SET image_sent=0,text_sent=0,detail=?1",
            [CLOSED],
        )
        .unwrap();
        db.execute_batch(
            "UPDATE jobs SET boss_unread_count=0; DELETE FROM delivery_logs WHERE rowid>1",
        )
        .unwrap();
    }
    assert!(acquire_local(&dir, 2, &hash).is_err());
    assert_eq!(apply().unwrap()["released"], true);
    assert!(apply().is_err());
    assert!(claim(&dir, 1).is_err());
    assert!(acquire_local(&dir, 2, &hash).is_ok());
}

#[cfg(test)]
fn incoming_fixture() -> (PathBuf, i64, String, String) {
    let dir = env::temp_dir().join(format!("or-incoming-{}", rand::random::<u64>()));
    fs::create_dir(&dir).unwrap();
    let hash = "a".repeat(64);
    let db = Connection::open(dir.join("router.db")).unwrap();
    db.execute_batch(
        "CREATE TABLE jobs(id INTEGER PRIMARY KEY,platform TEXT,company_name TEXT,job_title TEXT,job_url TEXT,normalized_company TEXT,status TEXT,chat_messages_json TEXT,boss_unread_count INTEGER,boss_stage TEXT,platform_stage TEXT,zone TEXT,filter_status TEXT);
         CREATE TABLE delivery_logs(id INTEGER PRIMARY KEY,job_id INTEGER,created_at TEXT,platform TEXT,action TEXT,status TEXT,detail TEXT,image_sent INTEGER,text_sent INTEGER,image_status TEXT,proof_json TEXT,company_name TEXT,normalized_company TEXT,job_title TEXT);
         INSERT INTO jobs VALUES(2296,'boss','虚构公司','测试工程师','https://www.zhipin.com/job_detail/demo2296.html','虚构公司','PREPARED','[]',0,'','','GREEN','PASS');
         INSERT INTO jobs VALUES(3625,'boss','虚构二号','测试开发','https://www.zhipin.com/job_detail/demo3625.html','虚构二号','NEW','[]',0,'','','GREEN','PASS');",
    )
    .unwrap();
    let flight = acquire_local(&dir, 2296, &hash).unwrap();
    claim(&dir, 2296).unwrap();
    flight.start().unwrap();
    drop(flight);
    let attempt_ms = fs::metadata(dir.join("batch-2296.attempt"))
        .unwrap()
        .modified()
        .unwrap()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let space = format!("boss-deliver-{:013}", attempt_ms + 500);
    let created = DateTime::<Utc>::from_timestamp_millis(attempt_ms + 1500)
        .unwrap()
        .to_rfc3339();
    db.execute(
        "INSERT INTO delivery_logs VALUES(7,2296,?1,'boss','AUTO_SEND','PREPARED',?2,0,0,'NONE','{}','虚构公司','虚构公司','测试工程师')",
        rusqlite::params![created, INCOMING_DETAIL],
    )
    .unwrap();
    (dir, 7, hash, space)
}

#[cfg(test)]
fn good_snapshot(space: &str) -> Value {
    json!({
        "status":"INCOMING_VERIFIED","space":space,"jobId":"demo2296","company":"虚构公司",
        "title":"测试工程师","incoming":2,"self":0,"total":2,"sent":false,"readOnly":true,
        "profile":"b".repeat(64),"user":"c".repeat(64),"witness":"e".repeat(64)
    })
}

#[cfg(test)]
fn resolve_incoming_mock<F>(
    dir: &Path,
    id: i64,
    space: &str,
    expected: Option<(i64, String)>,
    confirm: bool,
    mut probe: F,
) -> Result<Value, String>
where
    F: FnMut(&IncomingEvidence, &str) -> Result<Value, String>,
{
    if !confirm {
        let (ev, scope) = read_evidence_and_scope(dir, id)?;
        let snap = probe(&ev, space)?;
        let binding = validate_probe(dir, id, space, &ev, &scope, &snap)?;
        if let Some((log, wanted)) = expected {
            if log != ev.log || wanted != binding {
                return Err(STOP.into());
            }
        }
        return Ok(preview_json(&ev, space, &binding, false));
    }
    let (wanted_log, wanted_scope) = expected.ok_or(INCOMING_USAGE)?;
    let (ev1, scope1) = read_evidence_and_scope(dir, id)?;
    let snap1 = probe(&ev1, space)?;
    let binding1 = validate_probe(dir, id, space, &ev1, &scope1, &snap1)?;
    if ev1.log != wanted_log || binding1 != wanted_scope {
        return Err(STOP.into());
    }
    let (ev2, scope2) = read_evidence_and_scope(dir, id)?;
    let snap2 = probe(&ev2, space)?;
    let binding2 = validate_probe(dir, id, space, &ev2, &scope2, &snap2)?;
    if ev2.log != wanted_log
        || binding2 != wanted_scope
        || ev2.log != ev1.log
        || ev2.created_at != ev1.created_at
        || ev2.company != ev1.company
        || ev2.title != ev1.title
        || ev2.job_id != ev1.job_id
    {
        return Err(STOP.into());
    }
    let mut result = apply_incoming(
        dir,
        id,
        space,
        &ev2,
        &scope2,
        wanted_log,
        &scope2,
    )?;
    result["scope"] = json!(binding2);
    Ok(result)
}

#[test]
fn incoming_preview_confirm_releases_only_that_job() {
    let (dir, log, scope, space_value) = incoming_fixture();
    let space = space_value.as_str();
    let ledger = Connection::open(dir.join(FILE)).unwrap();
    assert_eq!(
        ledger
            .query_row("SELECT job FROM pending WHERE slot=1", [], |r| r
                .get::<_, i64>(0))
            .unwrap(),
        2296
    );
    // Preview is strictly read-only: no history table and no ledger mutation.
    let preview = resolve_incoming_mock(&dir, 2296, space, None, false, |_, _| {
        Ok(good_snapshot(space))
    })
    .unwrap();
    assert_eq!(preview["status"], "INCOMING_VERIFIED");
    assert_eq!(preview["job"], 2296);
    assert_eq!(preview["log"], log);
    let bound = preview["scope"].as_str().unwrap().to_string();
    assert!(valid_scope(&bound));
    assert_ne!(bound, scope);
    assert_eq!(preview["reason"], "CHECK_INCOMING");
    assert_eq!(preview["incoming"], 2);
    assert_eq!(preview["self"], 0);
    assert_eq!(preview["sent"], false);
    assert_eq!(preview["released"], false);
    assert_eq!(
        ledger
            .query_row("SELECT count(*) FROM pending", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        1
    );
    assert!(ledger
        .query_row(
            "SELECT count(*) FROM sqlite_master WHERE name='incoming_history'",
            [],
            |r| r.get::<_, i64>(0)
        )
        .unwrap()
        == 0);

    let calls = std::cell::RefCell::new(0);
    let wrong = resolve_incoming_mock(
        &dir,
        2296,
        space,
        Some((log, scope.clone())),
        true,
        |_, _| {
            *calls.borrow_mut() += 1;
            Ok(good_snapshot(space))
        },
    );
    assert!(wrong.is_err());
    assert_eq!(
        ledger
            .query_row("SELECT count(*) FROM pending", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        1
    );
    // Confirm checks twice before the atomic write.
    let mut seen = 0;
    let confirmed = resolve_incoming_mock(
        &dir,
        2296,
        space,
        Some((log, bound.clone())),
        true,
        |_, _| {
            seen += 1;
            Ok(good_snapshot(space))
        },
    )
    .unwrap();
    assert_eq!(seen, 2);
    assert_eq!(confirmed["released"], true);
    assert_eq!(confirmed["sent"], false);
    assert_eq!(confirmed["scope"], bound);
    assert_eq!(
        ledger
            .query_row("SELECT count(*) FROM pending", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        0
    );
    assert_eq!(
        ledger
            .query_row(
                "SELECT job,log,scope,space FROM incoming_history",
                [],
                |r| Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?
                ))
            )
            .unwrap(),
        (2296, log, scope.clone(), space.to_string())
    );
    let db = Connection::open(dir.join("router.db")).unwrap();
    assert_eq!(
        db.query_row("SELECT status FROM jobs WHERE id=2296", [], |r| r
            .get::<_, String>(0))
            .unwrap(),
        "PREPARED"
    );
    assert_eq!(
        db.query_row("SELECT status FROM jobs WHERE id=3625", [], |r| r
            .get::<_, String>(0))
            .unwrap(),
        "NEW"
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM delivery_logs", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
    // Replay is rejected and cannot duplicate audit rows or touch another job.
    assert!(resolve_incoming_mock(
        &dir,
        2296,
        space,
        Some((log, bound.clone())),
        true,
        |_, _| Ok(good_snapshot(space))
    )
    .is_err());
    assert_eq!(
        ledger
            .query_row("SELECT count(*) FROM incoming_history", [], |r| r
                .get::<_, i64>(0))
            .unwrap(),
        1
    );
    let next = acquire_local(&dir, 3625, &scope).unwrap();
    assert!(acquire_local(&dir, 3625, "d".repeat(64).as_str()).is_err());
    drop(next);
    drop(ledger);
    drop(db);
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn incoming_rejects_unknown_or_conflicting_evidence() {
    let (dir, log, scope, space_value) = incoming_fixture();
    let space = space_value.as_str();
    let (ev, _) = read_evidence_and_scope(&dir, 2296).unwrap();
    for mutate in [
        "status", "space", "jobId", "company", "title", "incoming", "self", "total", "sent",
        "readOnly", "profile", "user",
    ] {
        let mut bad = good_snapshot(space);
        match mutate {
            "status" => bad["status"] = json!("CHECK_INCOMING"),
            "space" => bad["space"] = json!("boss-deliver-9999999999999"),
            "jobId" => bad["jobId"] = json!("other"),
            "company" => bad["company"] = json!("其他公司"),
            "title" => bad["title"] = json!("其他岗位"),
            "incoming" => bad["incoming"] = json!(1),
            "self" => bad["self"] = json!(1),
            "total" => bad["total"] = json!(3),
            "sent" => bad["sent"] = json!(true),
            "readOnly" => bad["readOnly"] = json!(false),
            "profile" => bad["profile"] = json!("short"),
            _ => bad["user"] = json!(""),
        }
        assert!(verify_snapshot(&ev, space, &bad).is_err(), "{mutate}");
    }
    let mut calls = 0;
    assert!(resolve_incoming_mock(&dir, 2296, space, None, false, |_, _| {
        calls += 1;
        Ok(json!({"status":"VERIFICATION_REQUIRED","space":space,"sent":false,"readOnly":true}))
    })
    .is_err());
    assert_eq!(calls, 1);
    let mut no_witness = good_snapshot(space);
    no_witness.as_object_mut().unwrap().remove("witness");
    assert!(resolve_incoming_mock(&dir, 2296, space, None, false, |_, _| {
        Ok(no_witness.clone())
    })
    .is_err());
    for bad_space in [
        format!("boss-deliver-{:013}", 1i64),
        format!("boss-deliver-{:013}", Utc::now().timestamp_millis() + 600_000),
    ] {
        assert!(resolve_incoming_mock(&dir, 2296, &bad_space, None, false, |_, _| {
            Ok(good_snapshot(&bad_space))
        })
        .is_err());
    }
    let bound = resolve_incoming_mock(&dir, 2296, space, None, false, |_, _| {
        Ok(good_snapshot(space))
    })
    .unwrap()["scope"]
        .as_str()
        .unwrap()
        .to_string();
    // Confirm fails before applying when the second live check disagrees.
    let mut second = 0;
    assert!(resolve_incoming_mock(
        &dir,
        2296,
        space,
        Some((log, bound)),
        true,
        |_, _| {
            second += 1;
            if second == 1 {
                Ok(good_snapshot(space))
            } else {
                Err(STOP.into())
            }
        }
    )
    .is_err());
    assert_eq!(second, 2);
    let ledger = Connection::open(dir.join(FILE)).unwrap();
    assert_eq!(
        ledger
            .query_row("SELECT count(*) FROM pending", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        1
    );
    assert_eq!(
        ledger
            .query_row(
                "SELECT count(*) FROM sqlite_master WHERE name='incoming_history'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
        0
    );
    let db = Connection::open(dir.join("router.db")).unwrap();
    for (sql, restore) in [
        (
            "UPDATE jobs SET status='NEW' WHERE id=2296",
            "UPDATE jobs SET status='PREPARED' WHERE id=2296",
        ),
        (
            "UPDATE jobs SET chat_messages_json='[1]' WHERE id=2296",
            "UPDATE jobs SET chat_messages_json='[]' WHERE id=2296",
        ),
        (
            "UPDATE jobs SET boss_unread_count=1 WHERE id=2296",
            "UPDATE jobs SET boss_unread_count=0 WHERE id=2296",
        ),
        (
            "UPDATE jobs SET zone='RED' WHERE id=2296",
            "UPDATE jobs SET zone='GREEN' WHERE id=2296",
        ),
        (
            "UPDATE jobs SET filter_status='FILTERED' WHERE id=2296",
            "UPDATE jobs SET filter_status='PASS' WHERE id=2296",
        ),
        (
            "UPDATE jobs SET boss_stage='CHATTING' WHERE id=2296",
            "UPDATE jobs SET boss_stage='' WHERE id=2296",
        ),
        (
            "UPDATE jobs SET platform_stage='已沟通' WHERE id=2296",
            "UPDATE jobs SET platform_stage='' WHERE id=2296",
        ),
        (
            "UPDATE jobs SET job_url='https://example.invalid/job_detail/demo2296.html' WHERE id=2296",
            "UPDATE jobs SET job_url='https://www.zhipin.com/job_detail/demo2296.html' WHERE id=2296",
        ),
        (
            "UPDATE delivery_logs SET image_sent=1 WHERE id=7",
            "UPDATE delivery_logs SET image_sent=0 WHERE id=7",
        ),
        (
            "UPDATE delivery_logs SET text_sent=1 WHERE id=7",
            "UPDATE delivery_logs SET text_sent=0 WHERE id=7",
        ),
        (
            "UPDATE delivery_logs SET detail='unknown' WHERE id=7",
            "UPDATE delivery_logs SET detail='投递暂停，未确证完成：CHECK_INCOMING' WHERE id=7",
        ),
        (
            "UPDATE delivery_logs SET image_status='UNKNOWN' WHERE id=7",
            "UPDATE delivery_logs SET image_status='NONE' WHERE id=7",
        ),
        (
            "UPDATE delivery_logs SET proof_json='{\"forge\":true}' WHERE id=7",
            "UPDATE delivery_logs SET proof_json='{}' WHERE id=7",
        ),
        (
            "INSERT INTO delivery_logs VALUES(8,2296,'2099-01-01T00:00:00Z','boss','AUTO_SEND','PREPARED','投递暂停，未确证完成：CHECK_INCOMING',0,0,'NONE','{}','虚构公司','虚构公司','测试工程师')",
            "DELETE FROM delivery_logs WHERE id=8",
        ),
        (
            "INSERT INTO delivery_logs VALUES(9,3625,'2099-01-01T00:00:00Z','boss','AUTO_SEND','PREPARED','x',0,0,'NONE','{}','虚构公司','虚构公司','测试工程师')",
            "DELETE FROM delivery_logs WHERE id=9",
        ),
    ] {
        db.execute_batch(sql).unwrap();
        assert!(incoming_evidence(&dir, 2296).is_err(), "{sql}");
        db.execute_batch(restore).unwrap();
    }
    let created: String = db
        .query_row("SELECT created_at FROM delivery_logs WHERE id=7", [], |r| {
            r.get(0)
        })
        .unwrap();
    db.execute(
        "UPDATE delivery_logs SET created_at='2000-01-01T00:00:00Z' WHERE id=7",
        [],
    )
    .unwrap();
    assert!(incoming_evidence(&dir, 2296).is_err());
    db.execute(
        "UPDATE delivery_logs SET created_at=?1 WHERE id=7",
        rusqlite::params![created],
    )
    .unwrap();
    assert!(incoming_evidence(&dir, 2296).is_ok());
    // The second row in the ledger is an unknown conflict, not something to clear.
    ledger
        .execute(
            "INSERT INTO pending VALUES(2,0,0,3625,?1)",
            [scope.as_str()],
        )
        .unwrap();
    assert!(resolve_incoming_mock(&dir, 2296, space, None, false, |_, _| {
        Ok(good_snapshot(space))
    })
    .is_err());
    ledger.execute_batch("DELETE FROM pending WHERE slot=2").unwrap();
    let _ = (log, scope);
    drop(ledger);
    drop(db);
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn incoming_args_and_space_are_strict() {
    let space = "boss-deliver-1234567890123";
    let scope = "a".repeat(64);
    assert_eq!(
        parse_incoming_args(&["2296".into(), space.into()]).unwrap(),
        (2296, space.into(), None, false)
    );
    let args = vec![
        "2296".into(),
        "7".into(),
        scope.clone(),
        space.into(),
        "--confirm".into(),
    ];
    assert_eq!(
        parse_incoming_args(&args).unwrap(),
        (2296, space.into(), Some((7, scope.clone())), true)
    );
    assert_eq!(
        parse_incoming_args(&[
            "2296".into(),
            "7".into(),
            scope.clone(),
            space.into()
        ])
        .unwrap(),
        (2296, space.into(), Some((7, scope.clone())), false)
    );
    for bad in [
        vec!["0".into(), space.into()],
        vec!["2296".into()],
        vec!["2296".into(), "boss-deliver-1".into()],
        vec![
            "2296".into(),
            "7".into(),
            scope.clone(),
            space.into(),
            "--confirm".into(),
            "extra".into(),
        ],
        vec![
            "2296".into(),
            "7".into(),
            "7".into(),
            space.into(),
            "--confirm".into(),
        ],
    ] {
        assert!(parse_incoming_args(&bad).is_err(), "{bad:?}");
    }
}
