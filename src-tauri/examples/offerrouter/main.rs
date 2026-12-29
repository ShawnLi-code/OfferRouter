mod batch;
mod conversation;
mod draft;
use boss_ai_router_lib::{
    api::{dispatch, AppState, NoopEventSink},
    db::Database,
};
use serde_json::{json, Value};
use std::{
    env,
    io::{self, BufRead},
    path::PathBuf,
    sync::Arc,
};

#[derive(Clone)]
struct Tool {
    name: &'static str,
    method: &'static str,
    route: &'static str,
    mode: &'static str,
    info: Value,
}

fn schema(name: &str, key: &str) -> Value {
    match key {
        "page" | "id" | "limit" => json!({"type":"integer","minimum":1}),
        "maxJobs" => json!({"type":"integer","minimum":1,"maximum":50}),
        "maxPerKeyword" => json!({"type":"integer","minimum":1,"maximum":25}),
        "city" => {
            json!({"type":"string","description":"城市代码，如深圳 101280600，广州 101280100"})
        }
        "track" => json!({"type":"string","enum":["A","B"]}),
        "filter_status" => json!({"type":"string","enum":["PASS","FILTERED"]}),
        "keywords" => json!({"type":"array","minItems":1,"items":{"type":"string"}}),
        "platforms" => {
            let mut options = vec!["boss", "job51", "zhaopin", "liepin", "nowcoder"];
            if name == "sync" {
                options.push("email163");
            }
            json!({"type":"array","minItems":1,"items":{"type":"string","enum":options}})
        }
        "jobs" | "messages" => json!({"type":"array","minItems":1,"items":{"type":"object"}}),
        "eventIds" | "jobIds" => {
            json!({"type":"array","minItems":1,"items":{"type":"integer","minimum":1}})
        }
        "paused" | "enabled" | "confirm" | "favorite_only"
        | "unnotified"
        | "force"
        | "fetchMissingAddress"
        | "forceAddress"
        | "forceIntelRefresh"
        | "runWebSearch"
        | "useLlm"
        | "skipExisting"
        | "is_favorite"
        | "autoSend"
        | "sendImageResume"
        | "onlySendImage" => json!({"type":"boolean"}),
        _ => json!({"type":"string"}),
    }
}
fn capability_groups(tools: &[Tool]) -> Value {
    let labels = [
        "环境与引导",
        "偏好与配置",
        "多平台搜岗与入库",
        "背调、评估与通勤",
        "全平台投递与兜底",
        "多平台回复与原生状态",
        "实时监控与邮件提醒",
    ];
    let mut groups: Vec<Value> = labels
        .iter()
        .map(|label| json!({"label":label,"tools":[]}))
        .collect();
    for t in tools {
        let group = match t.name {
            "health" | "preflight" | "onboarding_status" | "profiles" | "capabilities" | "platform_meta"
            | "platforms" | "update_check" | "update_apply" | "open_url" => 0,
            "state" | "preset" | "settings" | "models" | "llm_test" | "blacklist" | "block" | "unblock"
            | "track" | "swap" | "sync_phones" | "resume_sync" | "resume_save" | "resume_image"
            | "resume_upload" | "resume_generate" => 1,
            "search" | "scrape" | "import_jobs" | "jobs" | "job" | "edit" | "filter" | "favorite"
            | "purge" => 2,
            "intel" | "evaluate" | "reevaluate" | "enrich" | "commute" | "commutes" | "official" => 3,
            "sync" | "sync_boss" | "chat_sync" | "conversation" | "suggest" | "send" | "events" | "ack"
            | "funnel" => 5,
            "monitor_status" | "monitor_toggle" | "email_status" | "email_test" | "export" => 6,
            _ => 4,
        };
        let permission = match t.name {
            "deliver" | "batch" | "chat_batch" | "conversation" | "send" | "email_test" => "external_send",
            _ if t.mode == "read" => "read",
            _ => "local_write",
        };
        groups[group]["tools"]
            .as_array_mut()
            .unwrap()
            .push(json!({"name":t.name,"permission":permission,"description":t.info["description"]}));
    }
    json!(groups)
}

fn matches_job(job: &Value, body: &Value) -> bool {
    let platform = body["platform"].as_str().unwrap_or("all");
    if platform != "all" && !platform.is_empty() && job["platform"] != platform {
        return false;
    }
    if body["favorite_only"] == true && job["is_favorite"] != true {
        return false;
    }
    let status = body["status"].as_str().unwrap_or("ALL");
    if !matches!(status, "ALL" | "") && job["status"] != status {
        return false;
    }
    let query = body["search"].as_str().unwrap_or("").trim().to_lowercase();
    if !query.is_empty()
        && ![
            "job_title",
            "company_name",
            "city",
            "recruiter_name",
            "notes",
            "matched_query",
        ]
        .iter()
        .any(|k| job[k].as_str().is_some_and(|v| v.to_lowercase().contains(&query)))
    {
        return false;
    }
    let key = body["native_stage"].as_str().unwrap_or("ALL");
    boss_ai_router_lib::platform_sync::matches_native_stage(job, platform, key)
}

fn catalog() -> Vec<Tool> {
    let mut tools: Vec<Tool> = include_str!("tools.txt")
        .lines()
        .map(|line| {
            let mut words = line.split_whitespace();
            let [name, method, route, mode, desc] = std::array::from_fn(|_| words.next().unwrap());
            let mut props = json!({});
            let mut required = vec![];
            let mut extra = false;
            for field in words {
                if field == "*" {
                    extra = true;
                    continue;
                }
                let key = field.trim_end_matches('!');
                if key != field {
                    required.push(key)
                }
                props[key] = schema(name, key);
            }
            let info = json!({
                "name": name,
                "description": format!("{desc} [{mode}] {method} /api/{route}"),
                "inputSchema": {
                    "type":"object", "properties":props,
                    "required":required, "additionalProperties":extra
                }
            });
            Tool {
                name,
                method,
                route,
                mode,
                info,
            }
        })
        .collect();
    tools.push(draft::tool());
    tools.push(Tool{name:"chat_batch",method:"LOCAL",route:"",mode:"act",info:json!({
        "name":"chat_batch","description":"五平台批次，默认预览。对话层授权后传 execute=true。保留账号、简历、历史及平台风险核验，异常停止。离线核对原投递结果用 recover-incoming / recover-unavailable 子命令。",
        "inputSchema":{"type":"object","required":["plan"],"additionalProperties":false,"properties":{"plan":{"type":"object","description":"profileId=已核实浏览器配置, accountId=账号标识，jobs=[{id,platform,greetingText}]，boss 先图后文，liepin/zhaopin/job51/nowcoder 可申请后首招呼或 greetingOnly 仅首招呼。申请需 resumeId，跨平台逐岗传 accountId/resumeId"},"execute":{"type":"boolean","description":"执行本次清单，默认仅预览"},"requestSha256":{"type":"string","description":"可选，绑定原预览快照"},"approvalSeq":{"type":"integer","minimum":1,"description":"仅兼容旧版聊天核验，普通任务省略"}}}
    })});
    let mut alias = tools.last().unwrap().clone();
    alias.name = "batch";
    alias.info["name"] = json!("batch");
    tools.push(alias);
    tools.push(conversation::tool());
    for (name, desc) in [
        ("funnel", "查询桌面求职漏斗"),
        ("capabilities", "查看五平台入口与实际模型配置"),
    ] {
        tools.push(Tool{name,method:"LOCAL",route:"",mode:"read",info:json!({"name":name,"description":desc,"inputSchema":{"type":"object","properties":{},"required":[],"additionalProperties":false}})});
    }
    tools
}
fn valid(s: &Value, v: &Value) -> bool {
    if let Some(opts) = s["enum"].as_array() {
        return opts.contains(v);
    }
    match s["type"].as_str() {
        Some("integer") => v
            .as_i64()
            .is_some_and(|n| n >= 1 && n <= s["maximum"].as_i64().unwrap_or(i64::MAX)),
        Some("array") => v.as_array().is_some_and(|a| {
            a.len() >= s["minItems"].as_u64().unwrap_or(1) as usize
                && a.iter().all(|x| valid(&s["items"], x))
        }),
        Some("string") => v.as_str().is_some_and(|x| !x.trim().is_empty()),
        Some("boolean") => v.is_boolean(),
        Some("object") => v.is_object(),
        _ => false,
    }
}
fn sensitive(key: &str) -> bool {
    let k = key.to_ascii_lowercase().replace(['-', '_'], "");
    [
        "apikey",
        "secret",
        "password",
        "smtppass",
        "cookie",
        "token",
        "authorization",
        "privatekey",
    ]
    .iter()
    .any(|x| k.contains(x))
}
fn sanitize(v: &mut Value) -> bool {
    let mut removed = false;
    match v {
        Value::Object(m) => m.retain(|k, x| {
            if sensitive(k) {
                removed = true;
                false
            } else {
                removed |= sanitize(x);
                true
            }
        }),
        Value::Array(a) => {
            for x in a {
                removed |= sanitize(x)
            }
        }
        _ => {}
    }
    removed
}

impl Tool {
    fn prepare(&self, mut body: Value) -> Result<(String, Value), String> {
        if matches!(self.name, "settings" | "preset")
            && body.as_object().is_some_and(|m| {
                m.keys().any(|k| {
                    matches!(
                        k.as_str(),
                        "ego_browser_path" | "llm_base_url" | "amap_base_url"
                    )
                })
            })
        {
            return Err("本机可执行程序及凭据目标仅由受信本机配置".into());
        }
        if sanitize(&mut body) {
            return Err("请在桌面端配置凭据".into());
        }
        let args = body.as_object_mut().ok_or("需要 JSON 对象")?;
        let s = &self.info["inputSchema"];
        for k in s["required"].as_array().unwrap() {
            if !args.contains_key(k.as_str().unwrap()) {
                return Err(format!("缺少 {k}"));
            }
        }
        let mut path = format!("/api/{}", self.route);
        let mut query = url::form_urlencoded::Serializer::new(String::new());
        for (k, v) in args.iter() {
            let spec = &s["properties"][k];
            if !(spec.is_null() && s["additionalProperties"] == true || valid(spec, v)) {
                return Err(format!("参数无效 {k}"));
            }
            let val = v
                .as_str()
                .map(String::from)
                .unwrap_or_else(|| v.to_string());
            let slot = format!(":{k}");
            if self.route.split('/').any(|x| x == slot) {
                if !val
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
                {
                    return Err("路径参数无效".into());
                }
                path = path.replace(&slot, &val);
            } else if self.method == "GET" {
                query.append_pair(k, &val);
            }
        }
        for part in self.route.split('/') {
            if let Some(k) = part.strip_prefix(':') {
                args.remove(k);
            }
        }
        let q = query.finish();
        if !q.is_empty() {
            path.push('?');
            path.push_str(&q)
        }
        if self.name == "import_jobs" {
            args.entry("runWebSearch").or_insert(json!(false));
        }
        if self.name == "deliver" {
            args.entry("autoSend").or_insert(json!(false));
            args.entry("sendImageResume").or_insert(json!(false));
        }
        Ok((path, body))
    }
}

#[derive(Clone)]
struct Router {
    tools: Vec<Tool>,
    state: Arc<std::sync::OnceLock<Arc<AppState>>>,
}
impl Router {
    async fn call(&mut self, name: &str, args: Value, _manual: bool) -> Result<Value, String> {
        let t = self
            .tools
            .iter()
            .find(|t| t.name == name)
            .ok_or("未知或未启用的操作")?;
        if name == "cancel" {
            batch::cancel();
        }
        if matches!(name, "batch" | "chat_batch") {
            return Ok(batch::chat(args).await.unwrap_or_else(|e|json!({"ok":false,"status":"STOPPED","error":e,"next":"暂停并在聊天中核实，不自动重试"})));
        }
        let (path, body) = t.prepare(args)?;
        if name == "draft_preview" {
            return draft::preview(body).await;
        }
        if self.state.get().is_none() {
            if name == "cancel" {
                return Ok(json!({"ok":true,"status":"STOP_REQUESTED","scope":"process"}));
            }
            let dir = env::var_os("OFFERROUTER_DATA_DIR")
                .map(PathBuf::from)
                .filter(|p| p.is_absolute())
                .ok_or("请显式设置绝对路径 OFFERROUTER_DATA_DIR")?;
            let db = Database::open_in_dir(&dir)?;
            let _ = self.state.set(Arc::new(AppState::new(
                Arc::new(db),
                Arc::new(NoopEventSink),
            )));
        }
        let state = self.state.get().unwrap();
        if name == "funnel" {
            let jobs = state.db.get_jobs_for_state();
            return Ok(json!({"ok":true,"data":state.db.get_funnel_stats_from_jobs(&jobs,None)}));
        }
        if name == "capabilities" {
            let settings = state.db.get_settings();
            return Ok(
                json!({"ok":true,"groups":capability_groups(&self.tools),
                "mcpConfig":{"mcpServers":{"offerrouter":{"command":"offerrouter","args":["mcp"],
                    "env":{"OFFERROUTER_DATA_DIR":"<absolute-data-directory>","OFFERROUTER_TOOLS":self.tools.iter().filter(|t|t.mode=="read").map(|t|t.name).collect::<Vec<_>>().join(",")}}}},
                "configuredModel":settings.get("llm_model"),"magpieLocal":settings.get("llm_base_url").is_some_and(|s|s.trim_end_matches('/')=="http://127.0.0.1:3425/v1"),
                "authorization":"conversation","batchMaximum":null,"platforms":(["boss","liepin","zhaopin","job51","nowcoder"].map(|p|json!({"platform":p,"search":"search","apply":"chat_batch","firstGreeting":"chat_batch","inbox":(if p=="boss"{"sync"}else{"conversation"}),"inboxKind":(p!="boss").then_some("inbox"),"inboxCoverage":(p!="boss").then_some("visible"),"selectedChat":"conversation","attachments":["image","pdf"],"requiresVerifiedPage":true})))}),
            );
        }
        if name == "settings"
            && body["llm_model"] == "group/free"
            && !state
                .db
                .get_settings()
                .get("llm_base_url")
                .is_some_and(|s| s.trim_end_matches('/') == "http://127.0.0.1:3425/v1")
        {
            return Err("需使用已核实的本机 Magpie 地址".into());
        }
        if name == "conversation" {
            return conversation::call(state, &body).await;
        }
        if matches!(name, "chat_sync" | "send") {
            let id = path
                .split('/')
                .nth(3)
                .and_then(|v| v.parse().ok())
                .ok_or("岗位编号无效")?;
            let job = state.db.get_job_by_id(id).ok_or("岗位不存在")?;
            if job["platform"] != "boss" {
                return Err("该接口仅适用于 BOSS，其他平台请用 conversation".into());
            }
        }
        let res = dispatch(
            self.state.get().unwrap().clone(),
            t.method,
            &path,
            &body.to_string(),
        )
        .await;
        let mut data = res.body;
        if name == "search" && data["status"] == "OK" && !all_completed(&data) {
            data["status"] = json!("INCOMPLETE");
            data["ok"] = json!(false);
        }
        if let Some(obj) = data.as_object_mut() {
            obj.remove("state");
            obj.remove("logs");
        }
        if name == "jobs" && res.status == 200 {
            let page = body["page"].as_u64().unwrap_or(1);
            let limit = body["limit"].as_u64().unwrap_or(50).min(200);
            let rows:Vec<_>=data["jobs"].as_array().ok_or("未获得岗位列表")?.iter().filter(|j|matches_job(j,&body)).collect();
            let items: Vec<_> = rows
                .iter()
                .skip((page - 1).saturating_mul(limit) as usize)
                .take(limit as usize)
                .collect();
            data = json!({"page":page,"limit":limit,"total":rows.len(),"jobs":items});
        }
        sanitize(&mut data);
        Ok(
            json!({"ok":res.status<400 && res.status!=202 && data["ok"]!=false,"status":res.status,"data":data}),
        )
    }
    fn list(&self) -> Value {
        Value::Array(
            self.tools
                .iter()
                .map(|t| {
                    let mut info = t.info.clone();
                    info["annotations"] = json!({"readOnlyHint":t.mode=="read"});
                    info
                })
                .collect(),
        )
    }
}

fn error(id: &Value, code: i32, message: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
}
async fn rpc(r: &mut Router, req: Value) -> Option<Value> {
    let id = &req["id"];
    if req["jsonrpc"] != "2.0" || !req["method"].is_string() {
        return Some(error(id, -32600, "Invalid request"));
    }
    req.get("id")?;
    let p = &req["params"];
    let result = match req["method"].as_str()? {
        "initialize" => {
            let version = match p["protocolVersion"].as_str() {
                Some(v @ ("2024-11-05" | "2025-03-26" | "2025-06-18")) => v,
                _ => "2025-11-25",
            };
            json!({"protocolVersion":version,"capabilities":{"tools":{}},"serverInfo":{"name":"offerrouter","version":env!("CARGO_PKG_VERSION")}})
        }
        "ping" => json!({}),
        "tools/list" => json!({"tools":r.list()}),
        "tools/call" => {
            let name = p["name"].as_str().unwrap_or("");
            let args = p.get("arguments").cloned().unwrap_or(json!({}));
            let v = r
                .call(name, args, false)
                .await
                .unwrap_or_else(|e| json!({"ok":false,"error":e}));
            let mut result =
                json!({"isError":v["ok"]!=true,"content":[{"type":"text","text":v.to_string()}]});
            if matches!(name, "batch" | "chat_batch" | "draft_preview") {
                result["structuredContent"] = v;
            }
            result
        }
        _ => return Some(error(id, -32601, "Method not found")),
    };
    Some(json!({"jsonrpc":"2.0","id":id,"result":result}))
}

fn all_completed(data: &Value) -> bool {
    data["platformResults"].as_object().is_some_and(|results| {
        !results.is_empty() && results.values().all(|item| item["status"] == "OK")
    })
}

fn is_cancel(req: &Value) -> bool {
    req["method"] == "tools/call" && req["params"]["name"] == "cancel"
}
#[tokio::main]
async fn main() {
    const HELP:&str="offerrouter recover-incoming JOB SPACE | JOB LOG SCOPE SPACE --confirm | batch recover-incoming ... | recover-unavailable JOB [LOG SCOPE --confirm] | list | describe NAME | NAME [JSON|-] | mcp\n本地 CLI 与 stdio MCP 共用目录。设置绝对 OFFERROUTER_DATA_DIR。OFFERROUTER_TOOLS 可缩小清单。批量执行传 {plan,execute:true}，默认只预览。恢复命令默认只读预览，核对无误后加 --confirm 再核验并仅释放该岗阻塞。";
    let mut a = env::args().skip(1);
    let cmd = a.next().unwrap_or_else(|| "help".into());
    let mut r = Router {
        tools: catalog(),
        state: Arc::default(),
    };
    if let Ok(allowed) = env::var("OFFERROUTER_TOOLS") {
        r.tools.retain(|t| {
            t.name == "health"
                || allowed
                    .split(',')
                    .any(|n| matches!(n.trim(), "*") || n.trim() == t.name)
        });
    } else if cmd == "mcp"
        && !env::var_os("OFFERROUTER_DATA_DIR").is_some_and(|p| PathBuf::from(p).is_absolute())
    {
        r.tools.retain(|t| t.name == "health");
    }
    match cmd.as_str() {
        "mcp" => {
            // Keep browser actions serial while letting cancellation reach the active slot.
            let (tx, rx) = std::sync::mpsc::channel::<Value>();
            let mut worker = r.clone();
            let handle = tokio::runtime::Handle::current();
            let thread = std::thread::spawn(move || {
                for req in rx {
                    if let Some(v) = handle.block_on(rpc(&mut worker, req)) {
                        println!("{v}")
                    }
                }
            });
            for line in io::stdin().lock().lines().map_while(Result::ok) {
                let result =
                    match serde_json::from_str::<Value>(line.trim_start_matches('\u{feff}')) {
                        Ok(req) if is_cancel(&req) => rpc(&mut r, req).await,
                        Ok(req) => {
                            if tx.send(req).is_err() {
                                break;
                            }
                            None
                        }
                        Err(_) => Some(error(&Value::Null, -32700, "Parse error")),
                    };
                if let Some(v) = result {
                    println!("{v}")
                }
            }
            drop(tx);
            thread.join().unwrap();
        }
        "list" => println!("{}", r.list()),
        "help" | "--help" | "-h" => println!("{HELP}"),
        _ => {
            let batch_enabled = r.tools.iter().any(|t| t.name == "batch");
            let mut rest: Vec<String> = a.collect();
            let recovery = if cmd == "recover-incoming" && batch_enabled {
                Some((true, rest.clone()))
            } else if cmd == "recover-unavailable" && batch_enabled {
                Some((false, rest.clone()))
            } else if cmd == "batch"
                && batch_enabled
                && matches!(
                    rest.first().map(String::as_str),
                    Some("recover-incoming" | "recover-unavailable")
                )
            {
                let sub = rest.remove(0);
                Some((sub == "recover-incoming", rest.clone()))
            } else {
                None
            };
            let result = if let Some((incoming, args)) = recovery {
                if incoming {
                    batch::recover_incoming(&args).await
                } else {
                    batch::recover(&args)
                }
            } else if cmd == "describe" {
                let name = rest.first().cloned().unwrap_or_default();
                r.tools
                    .iter()
                    .find(|t| t.name == name)
                    .map(|t| t.info.clone())
                    .ok_or("未知操作".to_string())
            } else {
                let confirm = rest.last().is_some_and(|s| s == "--confirm");
                if confirm {
                    rest.pop();
                }
                let input = rest.first().map(String::as_str).unwrap_or("{}");
                let mut buf = String::new();
                let raw = if input == "-" {
                    io::Read::read_to_string(&mut io::stdin(), &mut buf).expect("stdin");
                    buf.trim_start_matches('\u{feff}')
                } else {
                    input
                };
                let parsed =
                    if cmd == "batch" && input != "-" && !input.trim_start().starts_with('{') {
                        std::fs::read_to_string(input)
                            .ok()
                            .and_then(|v| {
                                serde_json::from_str::<Value>(v.trim_start_matches('\u{feff}')).ok()
                            })
                            .map(|plan| json!({"plan":plan,"execute":confirm}))
                            .ok_or(())
                    } else {
                        serde_json::from_str(raw).map_err(|_| ())
                    };
                match parsed {
                    Ok(args) if rest.len() <= 1 => r.call(&cmd, args, confirm).await,
                    _ => Err("需要单个 JSON 参数或 - 从标准输入读取".to_string()),
                }
            };
            let out = result.unwrap_or_else(|e| json!({"ok":false,"error":e}));
            println!("{out}");
            if out["ok"] == false {
                std::process::exit(1)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn tool(name: &str) -> Tool {
        catalog().into_iter().find(|t| t.name == name).unwrap()
    }
    #[tokio::test]
    async fn v2_router_and_stdio_catalog_filters_and_permissions() {
        let dir = env::temp_dir().join(format!("or-v2-cli-{}", rand::random::<u64>()));
        let db = Database::open_in_dir(&dir).unwrap();
        for (platform, stage) in [("liepin", "猎头/HR回复"), ("job51", "被查看")] {
            let (id, _) = db
                .upsert_job(
                    &json!({"platform":platform,"external_id":format!("{platform}:ABC"),
                "job_title":"后端工程师","company_name":"虚构星港","status":"REPLIED","platform_stage":stage}),
                )
                .unwrap();
            db.update_job_fields(
                id,
                json!({"is_favorite":true,"status":"REPLIED"})
                    .as_object()
                    .unwrap(),
            )
            .unwrap();
        }
        let mut router = Router {
            tools: catalog(),
            state: Arc::default(),
        };
        assert!(router
            .state
            .set(Arc::new(AppState::new(Arc::new(db), Arc::new(NoopEventSink))))
            .is_ok());
        let caps = router.call("capabilities", json!({}), false).await.unwrap();
        let groups = caps["groups"].as_array().unwrap();
        assert_eq!(groups.len(), 7);
        assert_eq!(
            groups
                .iter()
                .map(|g| g["tools"].as_array().unwrap().len())
                .sum::<usize>(),
            router.tools.len()
        );
        assert_eq!(caps["mcpConfig"]["mcpServers"]["offerrouter"]["args"][0], "mcp");
        for (name, permission) in [
            ("monitor_toggle", "local_write"),
            ("auto_greet_stop", "local_write"),
            ("email_test", "external_send"),
            ("platform_meta", "read"),
            ("onboarding_status", "read"),
            ("auto_greet_status", "read"),
            ("monitor_status", "read"),
            ("email_status", "read"),
        ] {
            assert!(groups.iter().any(|g| g["tools"]
                .as_array()
                .unwrap()
                .iter()
                .any(|t| t["name"] == name && t["permission"] == permission)));
            let args = match name {
                "email_test" => json!({"confirm":false}),
                "monitor_toggle" => json!({"paused":false}),
                _ => json!({}),
            };
            let v = rpc(
                &mut router,
                json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":name,"arguments":args}}),
            )
            .await
            .unwrap();
            assert_eq!(v["result"]["isError"], name == "email_test", "{name}");
        }
        assert!(tool("sync").prepare(json!({"platforms":["liepin"]})).is_ok());
        assert!(tool("email_test").prepare(json!({})).is_err());
        let mut filter = json!({"platform":"liepin","status":"REPLIED","native_stage":"REPLIED","search":"星港","favorite_only":true,"limit":1});
        let got = router.call("jobs", filter.clone(), false).await.unwrap();
        assert_eq!(got["data"]["total"], 1);
        assert_eq!(got["data"]["jobs"][0]["platform"], "liepin");
        filter["native_stage"] = json!("VIEWED");
        assert_eq!(
            router.call("jobs", filter, false).await.unwrap()["data"]["total"],
            0
        );
        drop(router);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn registry() {
        let mut names = std::collections::HashSet::new();
        for t in catalog() {
            assert!(names.insert(t.name));
            assert!(matches!(t.mode, "read" | "act" | "manual"));
            for part in t.route.split('/').filter_map(|x| x.strip_prefix(':')) {
                assert!(t.info["inputSchema"]["required"]
                    .as_array()
                    .unwrap()
                    .contains(&json!(part)));
            }
        }
        for name in ["deliver", "send", "purge", "settings", "platform_reset"] {
            assert_eq!(tool(name).mode, "act");
        }
    }
    #[test]
    fn sync_preserves_six_platform_keys_and_profile() {
        let input = json!({
            "profileId":"Profile 1",
            "platforms":["boss","zhaopin","job51","nowcoder","liepin","email163"]
        });
        let (path, body) = tool("sync").prepare(input.clone()).unwrap();
        assert_eq!(path, "/api/deliveries/sync-platforms");
        assert_eq!(body, input);
        assert!(tool("sync").prepare(json!({"platforms":["unknown"]})).is_err());
    }

    #[test]
    fn platform_outcomes() {
        for status in ["NO_CARDS_DETECTED", "PARSE_FAILED", "UNEXPLAINED_ZERO"] {
            assert!(!all_completed(
                &json!({"platformResults":{"liepin":{"status":status,"jobIds":[42]}}})
            ));
        }
        assert!(!all_completed(
            &json!({"platformResults":{"boss":{"status":"OK"},"job51":{"status":"FAILED"}}})
        ));
        assert!(all_completed(
            &json!({"platformResults":{"boss":{"status":"OK","jobIds":[]}}})
        ));
    }
    #[tokio::test]
    async fn liepin_breaker_blocks_before_search() {
        use boss_ai_router_lib::db::today_date_str;
        let dir = env::temp_dir().join(format!("or-test-{}", rand::random::<u64>()));
        std::fs::create_dir(&dir).unwrap();
        let db = Database::open_in_dir(&dir).unwrap();
        db.update_platform_sync_state(
            "liepin",
            &json!({
                "breaker_date":today_date_str(), "breaker_reason":"test"
            }),
        )
        .unwrap();
        let state = Arc::new(AppState::new(Arc::new(db), Arc::new(NoopEventSink)));
        let result = dispatch(
            state,
            "POST",
            "/api/jobs/patrol",
            r#"{"platforms":["liepin"],"keywords":[]}"#,
        )
        .await;
        assert!(result.body.to_string().contains("熔断"));
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn validate_search() {
        let mut input = json!({"keywords":["测试"],"platforms":["boss","job51","nowcoder","liepin","zhaopin"],"city":"101280600","maxPerKeyword":25});
        let t = tool("search");
        assert_eq!(t.prepare(input.clone()).unwrap().0, "/api/jobs/patrol");
        input["maxPerKeyword"] = json!(26);
        assert!(t.prepare(input.clone()).is_err());
        input["maxPerKeyword"] = json!(10);
        input["platforms"] = json!(["unknown"]);
        assert!(t.prepare(input).is_err());
        assert!(tool("scrape")
            .prepare(json!({"query":"QA","overrideBreaker":true}))
            .is_err());
    }
    #[test]
    fn paths_and_private_fields() {
        assert_eq!(
            tool("job").prepare(json!({"id":5})).unwrap(),
            ("/api/jobs/5".to_string(), json!({}))
        );
        assert!(tool("job").prepare(json!({"id":"../settings"})).is_err());
        assert!(tool("settings")
            .prepare(json!({"nested":[{"api_key":"dummy"}]}))
            .is_err());
        assert_eq!(
            tool("events").prepare(json!({"limit":5})).unwrap().0,
            "/api/sync-events?limit=5"
        );
    }
}
