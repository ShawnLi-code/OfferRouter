# OfferRouter 协作与工程约定（V1.0）

本文件是根目录入口。先读本文件，再按任务读取：

- 工程基线、优先级、覆盖缺口与回退：[docs/V1-GOVERNANCE.md](docs/V1-GOVERNANCE.md)
- 离线验收、回归演练与本地/CI 区别：[docs/OFFLINE-VERIFICATION.md](docs/OFFLINE-VERIFICATION.md)
- 产品与 CLI/MCP 使用说明：`README.md`、`AI.md`、`CONTRIBUTING.md`、`SECURITY.md`

## 先做什么

1. 开始前执行只读检查：`git status --short`、`git diff --stat`、`git log -5 --oneline`。本仓库常有大量未提交改动和未跟踪截图/脚本，默认视为用户资产。
2. 禁止用 `git reset --hard`、`git clean`、`git checkout -- .` 或删除文件来“清理”工作区；不要覆盖在途改动。优先新增文件，生产代码改动保持最小。
3. 本仓库为 Windows/PowerShell 环境：命令使用 PowerShell 语法，含空格路径加引号，JSON/单引号替换优先走文件编辑工具。
4. 验证只用隔离临时目录和虚构数据。禁止真实投递、浏览器自动外发、外部网络请求、读取凭据/真实 `.env`/用户密钥、访问生产数据库、提交推送发布或修改全局 Bot/引擎配置。

## 架构速览

- **Rust + Tauri 原生主链路**：`src-tauri/src/api.rs`（路由/分发）、`db.rs`（SQLite/Schema）、`platform_sync.rs`、`reply_advisor.rs`、`auto_greet.rs`（自动首招呼状态机）、`auto_candidate.rs`、`src-tauri/examples/offerrouter/`（CLI + MCP stdio）。
- **Node 本地 Web/旧链路**：`src/server.mjs`、`src/db.mjs`、`src/platform-sync.mjs`、`src/ego-worker.mjs`；与 Rust 侧存在并行实现，改业务规则前先确认两边契约和测试。
- **生产脚本**：`scripts/offer-gate.mjs`（预约账本/条件与去重闸门，被 Rust 自动首招呼调用）、`scripts/offer-copy.mjs`（外呼本机 CLI 文案生成）。
- **浏览器脚本**：`src-tauri/ego_scripts/`；**前端**：`public/`。
- **测试**：`tests/*.test.mjs`（Node 套件）、`src-tauri/src/tests.rs`、`src-tauri/tests/v1_core_behavior.rs`、Python UI 脚本（默认不在离线验收命令内）。

已知耦合与坑：Node/Rust 双实现规则漂移风险；`auto_greet.rs` 的 `GATE_SCRIPT` 与 `offer-copy.mjs` 的 `CLI_PATH` 目前是硬编码本机绝对路径；部分前端测试通过源码片段/字符串提取执行；`data/` 为本地运行时数据且已被 `.gitignore` 忽略，禁止提交或把真实库当测试夹具。

## 验证与交付

- 统一离线验收：`npm run verify:v1`（等价 `node scripts/verify-v1.mjs`）。
- 仅快速 Node 回归可用 `node scripts/verify-v1.mjs --skip-rust`，但不得把它表述为完整验收。
- 行为测试必须调用真实生产代码/进程（例如真实 `api::dispatch`、真实 `offer-gate.mjs` 子进程），禁止只做源码字符串匹配来替代行为断言。
- 本地通过不等于强制 CI：`.github/workflows/release.yml` 仅在 `v*` 标签和手动触发时运行 Node/Rust 测试，普通 push/PR 没有强制门禁。准确区分“本地检查”和“CI 强制”。

## 改动规则

- 不改生产代码即可完成治理文档/验证时，不要顺手改业务代码；不要调整全局依赖或锁文件。
- 新增行为测试、验收脚本、文档优先；若必须改现有文件，先确认不覆盖用户改动并记录回退方式。
- 失败时返回非零退出码并保留可复核日志；不要静默跳过（除非显式参数并在文档/结果中说明）。
- 完成后集中报告：改动文件清单、运行命令、退出码、证据摘要、覆盖缺口、回退方式与后续度量基线。
