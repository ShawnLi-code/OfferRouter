# OfferRouter 工程治理 V1.0 基线

日期：2026-12-24。范围：仅本仓库当前工作树；只读盘点 + 最小增量治理资产，不改生产代码、不提交推送。

## 1. 只读基线快照

| 项 | 基线证据 |
|---|---|
| Git 分支 / HEAD | `fix/platform-chat-695` / `538ae2b` |
| 版本锁定 | `package.json` 与 `src-tauri/Cargo.toml` 均为 `1.2.4`；存在 `package-lock.json`、`Cargo.lock` |
| 工具链（本机） | Node `v24.14.1`、npm `11.11.0`、rustc/cargo `1.96.1`、git `2.53.0` |
| 初始在途改动 | 29 个已跟踪修改（`git diff --stat`：+6278 / -528），66 个未跟踪项；总计 95 条 status 记录 |
| 初始 Node 测试 | `npm test`：282 passed / 0 failed（约 15.8s，临时库；未改用户数据） |
| 初始 Rust 抽查 | `cargo test --locked --offline --lib auto_greet::tests::sent_writeback...`：通过（lib 共 64 项） |
| 初始缺口 | 无根 `AGENTS.md`、无 V1 离线统一验收命令、无针对四项核心行为的独立生产代码行为测试 |

在途改动集中在 `public/app.js`（+3470 行级改动）、`src-tauri/src/api.rs`、`db.rs`、`reply_advisor.rs`、`src-tauri/examples/offerrouter/draft.rs`、Node `src/ego-worker.mjs/server.mjs` 及新增自动招呼/审核脚本与大量 QA 截图。治理过程未回退、未清理、未覆盖这些内容。

## 2. 盘点结论与优先级

### P0（先控制风险，不阻塞当前交付）

1. **硬编码本机绝对路径**：`src-tauri/src/auto_greet.rs` 的 `GATE_SCRIPT` 指向本机绝对路径，`scripts/offer-copy.mjs` 的 `CLI_PATH` 也指向本机绝对路径；换机器/CI 即失效。后续改为仓库相对路径或受控环境变量，并补缺失路径失败测试。
2. **Rust/Node 双实现一致性**：Rust 原生 API 与 Node `src/server.mjs`（2201 行）+ `src/db.mjs`（1632 行）并行维护投递、去重、同步和状态规则。后续先明确唯一权威入口，再从共享契约补黑盒契约测试，避免直接删旧实现。
3. **CI 不是强制门禁**：`.github/workflows/release.yml` 只在 `v*` 标签和 `workflow_dispatch` 触发；普通 push/PR 无强制检查。本次新增的 `verify:v1` 是本地离线命令，不能描述为“CI 已强制”。后续如获授权，再增加 PR/push 工作流并配置分支保护。
4. **本地数据与凭据边界**：`data/` 含本地运行时数据库/简历资产且被 gitignore；测试一律用临时目录与虚构数据。初轮旧测试复制了本地库，结果不计入隔离验收。已改用虚构旧库，禁止恢复本地库读取。

### P1（降低耦合与返工）

5. **大文件与职责耦合**：`public/app.js` 约 9659 行，`src-tauri/src/api.rs` 约 4663 行，`src/db.rs` 约 3039 行，`src/server.mjs` 约 2201 行，`src/ego-worker.mjs` 约 2306 行；投递、同步、预检、自动招呼路由集中，容易产生合并冲突和回归。后续按领域拆分时保持接口不变并先补行为测试。
6. **重复业务逻辑**：重复招呼/跨平台去重、状态推进、失败回执、同步账本同时存在于 Rust API/DB、Node DB/server、`offer-gate.mjs`。本次仅锁定核心不变量，不合并实现，防止在途改动被扰动。
7. **测试结构混杂**：Node 套件中部分前端测试通过正则/字符串提取 `public/app.js` 执行；Python Playwright/UI 回归脚本不在 `npm test` 或 `verify:v1` 中；需要从“源码抽查”逐步转向真实模块/DOM 行为测试。
8. **单据/账本语义分散**：自动首招呼的 PENDING/UNKNOWN/SENT、预约账本 ticket/locked/risk/sent、投递日志状态需持续用跨重启测试锁定；后续建立统一状态字段文档与迁移回归。

### P2（接手与工程卫生）

9. **接手入口缺失**：根目录原先没有 `AGENTS.md`；现补最小入口和按需文档，避免后续重复盘点。
10. **根目录产物堆积**：存在大量未跟踪 QA 截图、HTML 原型、`.part` 文件；禁止擅自删除，后续由所有者归档到受控目录。
11. **平台细节与编码**：PowerShell 输出易受代码页影响；文档和命令统一 UTF-8/明确 PowerShell 写法。
12. **失败关闭语义需持续核验**：授权边界（非桌面入口拒绝 `autoGreet`）、失败/未知回执不伪造送达、重复发送拦截是高频返工点，本次新增行为测试覆盖。

## 3. 本次新增治理资产

- `AGENTS.md`：根目录接手规则、架构地图、安全边界、验证与 CI 区别。
- `docs/V1-GOVERNANCE.md`：本基线文档。
- `docs/OFFLINE-VERIFICATION.md`：验收命令、隔离方式、回归演练、回退和覆盖缺口。
- `tests/v1-core-behavior.test.mjs`：直接 spawn 真实生产 `scripts/offer-gate.mjs` 进程，验证防重复招呼、失败状态、重启幂等、授权/动作边界。
- `src-tauri/tests/v1_core_behavior.rs`：调用真实生产 `api::dispatch` 与 `Database` 公共 API，验证重复招呼/跨平台重复、PENDING/UNKNOWN 失败关闭、事务提交幂等与重启持久化、非桌面入口拒绝 `autoGreet`。
- `scripts/verify-v1.mjs` + `package.json` 的 `verify:v1` 脚本：统一离线验收入口。

本次另外修改 tests/multi-platform.test.mjs，使用虚构岗位验证旧表补列。未改生产逻辑、锁文件或数据库原件。

## 4. 自测证据（本轮实跑）

| 命令 | 退出码 | 证据摘要 |
|---|---|---|
| `node tests/v1-core-behavior.test.mjs` 所跑的 `node --test tests/v1-core-behavior.test.mjs` | 0 | 4 passed / 0 failed（真实 gate 子进程） |
| `cargo test --locked --offline --manifest-path src-tauri/Cargo.toml --test v1_core_behavior -- --test-threads=1` | 0 | 4 passed / 0 failed |
| 首次完整验收（修复隔离前） | 0 | 不计入隔离验收，详见离线验收记录 |
| 临时副本注入重复拦截回归 + `node scripts/verify-v1.mjs --skip-rust` | 1（预期） | 在 V1 Node 核心行为阶段失败并被拦截：实际 `COOLDOWN` / 期望 `DUPLICATE`，见验收文档 |
| 临时副本恢复原文件 + 同上命令 | 0（预期） | Node 阶段恢复通过 |
| 修复隔离前复跑 | 0 | 已作废，按 OFFLINE-VERIFICATION.md 的隔离复验结果为准 |

说明：耗时为本机观测，不构成节省比例或性能承诺。完整验收需要本机有 Rust 工具链与离线可用 cargo 缓存；并发修改/构建会拉长耗时。

## 5. 覆盖缺口与限制

- 离线验收不运行真实浏览器、Ego、网络投递、LLM 外呼、真实账号/凭据或生产数据库；因此不覆盖页面 DOM 变化、平台真实回执、真实限流和网络异常。
- `verify:v1` 默认只运行新增 Rust 集成测试，不重跑全部 Rust lib/example 测试；完整 Rust 回归仍应另跑 `cargo test --manifest-path src-tauri/Cargo.toml`（CI release 工作流里有）。
- Python UI 回归脚本（`tests/ui-review-offline.py`、`tests/funnel-scroll-regression.py` 等）未纳入 `verify:v1`。
- 现有部分 Node 前端测试仍是源码提取/字符串模式，本次未改造它们；新行为测试不采用字符串检查。
- 本地验收通过不等于强制 CI 通过；当前仓库没有普通 push/PR 的强制测试门禁。

## 6. 后续度量基线

后续迭代直接对照以下基线记录变化，不虚报收益：

- 工作树保护：初始 29 个已跟踪修改 + 66 个未跟踪项；新增 6 个文件，修改 package.json 和 tests/multi-platform.test.mjs。
- 后续按迭代记录首次通过率、回归拦截数、返工次数、验收时长及可获取的 Token 消耗。当前没有成本或返工改善的对照样本。
- 硬编码本机绝对路径：当前至少 2 处（`GATE_SCRIPT`、`CLI_PATH`）。
- 大文件行数基线：`public/app.js` 9659、`src-tauri/src/api.rs` 4663、`src-tauri/src/db.rs` 3039、`src/server.mjs` 2201、`src/ego-worker.mjs` 2306、`src/db.mjs` 1632、`scripts/offer-gate.mjs` 812。
- CI 触发：当前仅 release tag / 手动触发；后续若新增 PR/push 门禁再更新此基线。

## 7. 回退方式

本任务不触碰生产逻辑、数据库 schema、用户数据或全局配置，回退仅需：

1. 删除本次新增的 `AGENTS.md`、`docs/V1-GOVERNANCE.md`、`docs/OFFLINE-VERIFICATION.md`、`tests/v1-core-behavior.test.mjs`、`src-tauri/tests/v1_core_behavior.rs`、`scripts/verify-v1.mjs`（仅在需要撤销治理资产时）。
2. 从 `package.json` 的 `scripts` 移除 `"verify:v1": "node scripts/verify-v1.mjs"` 一行。

建议保留多平台测试隔离修复。若要撤销，单独审查 tests/multi-platform.test.mjs 的本次差异，避免重新引入本地数据读取。不得整体回退工作区。
