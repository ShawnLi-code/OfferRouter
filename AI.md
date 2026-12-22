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

通过 initialize、tools/list、tools/call 验证。默认只开放 health。显式列入环境变量的 read 和 act 操作才会额外暴露。read 可能含个人资料，act 可能联网、调用已配置的付费模型或写库。按需授权，先核对参数。cancel 仅对同一个 MCP 进程内的活动任务有效。manual 操作不经 MCP 暴露，CLI 需要本人在交互终端加 --confirm 并再次输入操作名。投递或回复会产生真实外部动作。旧桌面 --cli dispatch 仍有原有权限，不能作为受限客户端的替代入口。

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
