# OfferRouter AI 接入

同一个控制台程序提供 CLI 和 MCP stdio。复用桌面端 Rust 分发器，不启动 WebView、定时器或 HTTP 服务。可用操作及参数以 [工具目录](src-tauri/examples/offerrouter/tools.txt) 和 `offerrouter list` 为准。目录中的 ! 表示必填，* 表示额外桌面字段。

## 安装与发现

从 [Releases](https://github.com/ShawnLi-code/OfferRouter/releases/latest) 下载独立的 OfferRouter-AI 压缩包。Windows 选 x86_64-pc-windows-msvc，Linux 选 x86_64-unknown-linux-gnu，Mac 选 aarch64-apple-darwin 或 x86_64-apple-darwin。解压后将目录加入 PATH，或直接使用可执行文件的绝对路径。Windows 当前目录用 `.\offerrouter.exe list`，macOS 和 Linux 用 `./offerrouter list`。无需重新编译。

在已有桌面构建环境中执行以下命令。构建目标单独放在 Cargo examples 下，避免改变 Tauri 默认产物。发布版桌面 exe 与该程序分开安装。

```powershell
cd src-tauri
cargo test --locked --lib --example offerrouter
cargo install --locked --path . --example offerrouter
offerrouter list
offerrouter describe search
```

首次验证请使用空目录。每个业务命令都要指定绝对路径，首次打开会初始化 SQLite。没有路径时拒绝业务调用。此入口忽略 ROUTER_DB_PATH。经授权使用已有数据前，请核对目录和备份，避免桌面端与不同进程同时操作同一浏览器账号。账号锁只在同一进程内共享。需要浏览器的功能依赖桌面版相同的 Ego 环境与本人登录。

```powershell
$env:OFFERROUTER_DATA_DIR = Join-Path $env:TEMP ("or-demo-" + [guid]::NewGuid())
offerrouter health
'{"jobs":[{"company_name":"虚构样例甲","job_title":"测试工程师","job_url":"https://example.invalid/1"}]}' | offerrouter import_jobs -
offerrouter jobs '{"page":1,"limit":10}'
```

## 搜岗调用约定

以下示例会访问招聘网站、记录巡检并写入指定库。只在已获授权并核对账号、城市和访问频率后使用。不会自动投递。不要把旧定时任务中的详情数量限制当作产品限制。

```powershell
offerrouter search '{"profileId":"Profile 1","platforms":["boss","job51","zhaopin","nowcoder","liepin"],"keywords":["测试开发","自动化测试"],"city":"101280600","maxPerKeyword":15}'
offerrouter job '{"id":1}'
```

- search 对应 jobs/patrol，城市用代码，深圳 101280600，广州 101280100。每词默认 8，上限 25。scrape 只用于 BOSS 单关键词，query 必填，maxJobs 默认 10，上限 50。限制按批次计算，实际数量取决于页面、去重、筛选与平台限制。
- search 逐平台读取 data.platformResults[平台]。stats.scannedCards 是实际处理卡片数，skippedExisting、skippedPreFilter 分别为采集时去重和预筛数。keywordStats 保留各词的扫描、采集和提前停止信息。collectedCount 为进入后端的条数，duplicateCount 为后端跳过的重复数，savedCount 为成功写入次数（包含更新），uniqueJobCount 为本批不同岗位 ID 数，mergedCount 为本批重复写入同一 ID 的次数，jobIds 按首次出现顺序去重，saveFailedCount 为保存失败数。未执行或异常退出可能缺少统计，不能按零计算。
- status 为 OK 且 jobIds 为空时读 zeroReason。EMPTY 表示页面明确提示无结果（目前仅猎聘），EXISTING、PREFILTERED、EXISTING_AND_PREFILTERED、DUPLICATE 分别表示采集去重、预筛、两者共同排除、后端去重。NO_CARDS_DETECTED（未识别卡片）、PARSE_FAILED（有候选节点但未解析出岗位）、UNEXPLAINED_ZERO（统计无法解释零结果）会令 CLI/MCP 返回 INCOMPLETE。猎聘多词中有异常时保留其他词的 jobIds，按 keywordStats[].listStatus 定位。
- 按目标公司和关键词优先级分批。读取 data.platformResults 各渠道的 status 和 jobIds，再用 job 取本批详情。按 ID 和公司去重，已存岗位不一定是新增。需要全库浏览时用 jobs 的 page 和 limit，默认 50，上限 200。站外渠道另行搜集，import_jobs 默认关闭联网背调。
- 只在正常完成且新增不足时继续换词。遇 VERIFICATION_REQUIRED 或 AUTH_EXPIRED 停止，交由本人处理。INCOMPLETE 表示至少一个渠道未完成，查看 SKIPPED_BREAKER、TIMEOUT、CANCELLED、FAILED、SAVE_FAILED、INVALID_RESULT。汇报渠道、批次、成功数、异常和待处理项，不把失败算作零岗位。不回退到截取脚本、绕过熔断或自动投递。
- JSON 输出包含 ok、status 和 data，参数错误返回 ok=false 和 error。非零退出时仍要读输出，可能有部分成功结果。用 - 从标准输入读取长 JSON。不要将简历、聊天、导出或凭据写入日志。

## MCP 客户端

支持 stdio 的客户端可注册下列进程。替换两个绝对路径，使用各客户端的配置界面或对应配置文件。示例按客户端支持的格式选用，不包含任何登录凭据。

```json
{
  "mcpServers": {
    "offerrouter": {
      "command": "C:/tools/offerrouter.exe",
      "args": ["mcp"],
      "env": {
        "OFFERROUTER_DATA_DIR": "C:/sandbox/or-demo",
        "OFFERROUTER_TOOLS": "jobs,job,search,scrape,platforms,cancel"
      }
    }
  }
}
```

```toml
[mcp_servers.offerrouter]
command = "C:/tools/offerrouter.exe"
args = ["mcp"]
[mcp_servers.offerrouter.env]
OFFERROUTER_DATA_DIR = "C:/sandbox/or-demo"
OFFERROUTER_TOOLS = "jobs,job,search,scrape,platforms,cancel"
```

本地 CLI 和 MCP stdio 使用同一目录与参数校验。显式配置绝对路径 OFFERROUTER_DATA_DIR 后，默认开放全部业务操作，包括实际发送、清理、更新和设置。只接入可信本机执行器，不转发给网页、远程客户端或未经授权的进程。未配置数据目录时 MCP 默认只提供 health。上面两个示例的 OFFERROUTER_TOOLS 是可选的最小范围配置，对两个入口都生效。删除该变量可恢复完整清单。凭据和本机程序路径仍由本机配置。CLI 与 MCP 都不会自行判断一条聊天消息是否授权发送。

运行 offerrouter list、offerrouter describe conversation 和 offerrouter capabilities 查看本机构建。MCP 的 tools/list 和 tools/call 使用相同名称与参数。已有 MCP 进程须重启才能加载新程序。cancel 只影响同一进程中的任务，已提交的动作不能撤销。桌面旧版和网络服务需要单独更新。

## 功能与源码

| 能力 | 命令举例 | src-tauri/src 下的实现 |
|---|---|---|
| 环境、账号、配置、更新 | health、preflight、profiles、track、settings、models、update_check | api.rs、profiles.rs、updater.rs |
| 五平台搜岗、导入、筛选、收藏 | search、scrape、import_jobs、filter、favorite | api.rs、ego.rs、../ego_scripts/scrape_*.js |
| 岗位、黑名单、记录、导出 | jobs、job、edit、blacklist、events、export | db.rs、api.rs |
| 背调、官网、匹配、AI、通勤 | intel、official、evaluate、enrich、commute | scoring.rs、matcher.rs、llm.rs、commute.rs |
| 简历、图片、PDF | resume_sync、resume_save、resume_upload、pdf | api.rs、ego.rs |
| 同步、回复建议、单次沟通 | sync、sync_boss、chat_sync、suggest、send、deliver | platform_sync.rs、reply_advisor.rs、api.rs |

桌面入口为 main.rs、lib.rs 的 Tauri IPC 和旧 --cli health / precheck / dispatch。可选 Node 服务在 src/server.mjs，默认 127.0.0.1:3789。新入口源码在 src-tauri/examples/offerrouter/main.rs。同步支持 BOSS、智联、前程无忧、牛客、163 邮箱，猎聘仅列入搜岗渠道。桌面窗口控制、后台调度和 Node 专用文件路由不在工具目录中。

### 执行分工和核验

| 环节 | 执行方 | 模型或依据 |
| --- | --- | --- |
| 范围、暂停、继续和回复决定 | 当前对话执行器 | 以用户当次指令和最新消息为准，执行器模型由宿主选择 |
| 搜岗、收信、页面动作 | OfferRouter 与 Ego | 页面脚本和数据库，无需由模型点击 |
| 岗位过滤、历史、额度、风险 | OfferRouter | 本地规则与平台状态 |
| 匹配评估、AI 背调补全、首招呼、回复建议、调优 | OfferRouter | 共用 llm_model，设为 group/free 时由 Magpie 选实际模型，部分建议可走本地规则 |
| 定时任务、提醒 | 由 CrommaCode 统一协调，启停与触发时间以实际任务配置为准 | 执行器和模型由各任务配置，修改 OfferRouter 不会切换任务执行器 |

| 平台 | 搜岗、新沟通 | 收件箱 | 已选会话 |
| --- | --- | --- | --- |
| BOSS | search、scrape、batch 先图后文 | sync_boss、chat_sync | send 或 conversation |
| 智联 | search、batch | sync、conversation (inbox) | conversation |
| 猎聘 | search、batch，纯聊天岗位只可明确指定首招呼 | conversation (inbox)，只读可见列表 | conversation |
| 牛客 | search、batch | sync、conversation (inbox) | conversation |
| 前程无忧 | search、batch | sync、conversation (inbox) | conversation |

上述为程序入口。页面无有效账号标识、无已选简历、无附件上传控件、平台要求双方先沟通等情况会限制实际可用性。在线简历同步、保存本地副本和向平台写回是三件事。resume_save 仅保存本地副本。登录、平台验证与跨站在线简历写回不由这些接口代办。

### 本地执行和对话授权

对话层按照本次本人指令决定对象、数量、有效期、扣减、暂停与续投，逐次核对最新消息。长期偏好不构成投递或 HR 回复授权。工具只能执行传入的动作，不读取普通任务的私聊记录。批次未设业务数量上限。若需要随时响应聊天打断，请逐岗或按小批派发。

- batch 和 chat_batch 共用入口。用 UTF-8 标准输入传下方 JSON 到 offerrouter chat_batch -，默认只返回 PREVIEW 和 requestSha256。执行方核对范围后，在顶层带回原 requestSha256 并加 execute=true。不要把预览或授权当作成功。仅 COMPLETED 代表全部完成，部分完成查 outcomes 和投递日志。旧版 approvalSeq 仅用于兼容本机旧策略，不传时不进入旧版私聊校验。兼容 batch PLAN.json 文件预览，旧 --confirm 表示直接执行该文件，不再弹窗。
- BOSS 新投递先图后文。保留账号、快照、简历、公司及岗位去重、限额、熔断和结果核验。停批或中断后保留 .attempt 和 chat-flight.sqlite，先核对实际历史，禁止自动重试。已核实的 BOSS 原会话接续仅限单岗原记录，continuation 填 logId、space、userHash。
- 已有会话用 conversation。先传 id、space、accountId、conversationId、kind=read，读取当前唯一已选会话及 snapshot。BOSS 的 accountId 为姓名、竖线、头像标识拼接后的 SHA-256，conversationId 为选中招聘人的 encryptUid、encryptBossId 或 uid。其他平台依赖页面公开的账号、岗位和会话标识。写入时带回相同快照，kind=text 加 text，kind=image 或 pdf 加对应 assetSha256。仅使用已保存的 resume-image.png 或 resume-source.pdf。每次发送后重新读取。首次发图、文件上传和聊天回复是不同的外发动作。页面不能证明身份、收件人或结果时停止。仅在页面公开可靠标识和控件时可用，尚未逐站实测。
- funnel 查询桌面漏斗。capabilities 展示平台入口和配置模型，不能证明实际模型或平台在线。BOSS 专项入口有 sync_boss、chat_sync、suggest、send。其他平台用 conversation 处理已有会话。
- 四平台可调用 `conversation`，例如 `{"kind":"inbox","platform":"liepin","space":"demo","accountId":"example"}`。仅检查已接管空间内单页的可见列表，不点击、不翻页、不写入岗位。未识别列表返回 NOT_READY。unread 为 null 表示数量未知。缺失会话标识时不能凭预览发消息。猎聘全量收信和四站真实页面均待验收。
- read 返回 attachmentControls.image 和 pdf，表示检测到唯一空闲的对应文件控件。附件发送仍须另核验文件摘要、会话及回执。automatic 仅标记页面明确标识的自动招呼。首招呼遇到明确标记返回 AUTO_GREETING，无法区分的己方记录返回 AUTO_GREETING_OR_HISTORY，均暂停。智联优先核对已选简历，遇弹窗或选择冲突时暂停。

#### 同一授权跨平台执行

```json
{"plan":{"profileId":"Profile 1","jobs":[
  {"id":1,"platform":"boss","accountId":"example1","greetingText":"您好，希望交流。"},
  {"id":2,"platform":"liepin","accountId":"example2","greetingOnly":true,"greetingText":"您好，希望了解这个岗位。"},
  {"id":3,"platform":"zhaopin","accountId":"example3","resumeId":"resume3","greetingText":"您好，希望进一步交流。"},
  {"id":4,"platform":"job51","accountId":"example4","resumeId":"resume4"},
  {"id":5,"platform":"nowcoder","accountId":"example5","resumeId":"resume5"}
]}}
```

猎聘、智联、前程无忧、牛客默认只申请，传 greetingText 表示申请成功后再发送首招呼。仅首招呼需明确传 greetingOnly=true 和定稿文字，不传 resumeId。只有聊天按钮时，申请任务返回 CHAT_ONLY，不能自动改成发消息。结果 outcomes 中 applied 代表已核实的申请，textSent 代表定稿已核实发出。BOSS 另看 imageSent。若已申请但文字未确认，不要重新投简历。

新首招呼流程目前仅支持原页内能核对账号、岗位 ID、公司、岗位名、消息历史和唯一输入框的聊天面板。新窗口、跨域、证据不足、自动消息、HR 回复或风险提示均停。页面只提供聊天入口不等于同意发送简历。不同网站的账号、简历和会话结构需分别在真实页面验收。

## 首招呼和回复预览

已配置本机 Magpie 时，settings 的 llm_model 可设为 group/free，供评分、背调补全、首招呼、回复和调优共用。draft_preview 也可单次指定 route 为 group/free；仅在获准的单模型测试中，mode=reply 可显式指定 route 为 opendesign/deepseek-v4.1-flash-1214，复用本机 Magpie 连接强制仅该模型，不缓存、不重试、无任何回退，空响应等失败直接返回错误。draft_preview 的 model_identity 为 route_only 时仅披露组名，undisclosed 表示未披露，reported_model 表示响应给出了具体名称。仅组名不能通过 verified_free_model，模型名称也不证明实际费用。组路由由 Magpie 管理，应用不叠加其他网关的备用路由。group/free 是路由名称，不保证所有成员零积分。核对实际响应及网关计费，遇异常暂停。首招呼的拟稿时间、模型和内容摘要保存在 group-draft.sqlite，不记录正文。


用 `offerrouter describe draft_preview` 查看参数，`offerrouter draft_preview -` 从标准输入读取一个 JSON 对象。若设置工具清单，须包含 draft_preview。要求 OFFERROUTER_DATA_DIR 指向绝对路径。预览只读 router.db 中的模型和风格设置，将传入的素材提交给已配置的模型，请使用模拟或脱敏数据。不会读取已存简历、写岗位或发送聊天消息。

<details>
<summary>旧版拟稿兼容说明（统一网关流程不启用，不能据此切换渠道）</summary>

仅在已确认本地 WorkBuddy 网关固定路由、不会转付费模型或切账号后，才可在拟稿进程设置 `OFFERROUTER_WORKBUDDY_BASE`，值必须与本地回环 `llm_base_url` 完全相同，主模型名须以 deepseek 开头。未设置时沿用原行为。该选项仅影响 `draft_preview`，不授权发送。HTTP 429 或明确的配额错误触发同地址、同密钥的 `hy4flash-free`，返回模型名必须一致。遵守 Retry-After，缺失时冷却 15 分钟，到期后下一次未缓存请求优先尝试主模型。双限额停止，解析失败不重试。

启用时会在数据目录单独写入 `draft-preview.sqlite`，跨进程共享冷却状态。Windows 使用当前用户 DPAPI 保护成功草稿，相同输入和风格一小时内复用，过期记录在下次使用时清理。`cache_hit` 表示是否复用，`fallback_used` 和 `requested_model` 表示生成来源，`primary_retry_at` 为生成时记录的主模型重试时间（Unix 秒）。

</details>

以下每行是一次独立调用的输入。

```jsonl
{"mode":"tune","target":"reply","reference":"好的，谢谢您告知。祝招聘顺利！"}
{"mode":"reply","job":{"job_title":"测试工程师"},"resume":{"skills":["Python"]},"messages":[{"sender":"HR","text":"你用过什么语言？"}],"stylePrompt":"直接回答，语气自然。"}
{"mode":"greeting","job":{"job_title":"测试开发","jd_text":"接口测试"},"resume":{"summary":"用 Python 编写接口测试脚本"},"stylePrompt":"只说一个与岗位相关的例子。"}
```

tune 的 target 可为 greeting 或 reply。将返回的 stylePrompt 传给相应预览。成功时检查 used_llm、elapsed_ms 和 response_model（同 model，接口未披露时为 null）。configured_model 是请求配置。失败时不返回备用模板。

正式生成时，suggest 与 enrich（scope 为 greeting 或 all）也接受单次 stylePrompt，优先于 followup_reply_prompt 和 greeting_prompt。customHint 用于补充 HR 消息。预览不会自动保存风格。正式 enrich 会写回岗位。
