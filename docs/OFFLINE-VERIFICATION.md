# 离线验收与回归演练（V1）

## 入口

```powershell
npm run verify:v1
# 等价：
node scripts/verify-v1.mjs

# 仅本机快速 Node 回归（不运行 Rust 集成测试，不算完整验收）：
node scripts/verify-v1.mjs --skip-rust
```

退出码约定：全部阶段通过 `0`；任一阶段失败立即停止并返回 `1`（或子进程非零码）。日志前缀 `[verify:v1]` 标明每阶段 RUN/PASS/FAIL/SKIP。

## 阶段与隔离

1. `node --check`：检查 8 个关键 JS/MJS 文件语法。
2. `node --test tests/v1-core-behavior.test.mjs`：直接 spawn 真实生产 `scripts/offer-gate.mjs` 子进程，覆盖防重复招呼、失败/未知回执关闭、重启幂等、前置条件与动作白名单授权边界。
3. 全量 Node 套件：运行 `tests/*.test.mjs`（包含既有 23 个测试文件与新增 V1 行为测试）。
4. Rust 集成行为测试：`cargo test --locked --offline --manifest-path src-tauri/Cargo.toml --test v1_core_behavior -- --test-threads=1`，调用真实生产 `api::dispatch` 与 `Database`，使用独立临时 SQLite。

隔离约束：

- 验收脚本为子进程设置临时 `OFFERROUTER_DATA_DIR`/`BOSS_ROUTER_DATA_DIR`/`ROUTER_DB_PATH`，结束后清理。
- 新 Node 测试每个用例用临时 `LOCALAPPDATA` 与固定时钟 `OFFER_GATE_NOW`，只写临时 ledgers；不调用浏览器/网络，不执行发送动作。
- Rust 测试用 `std::env::temp_dir()` 下的唯一目录，虚构公司/岗位/HR，不连接外网；所有阻塞断言都发生在浏览器/投递分支之前。
- 无凭据、私钥、真实 `.env`、真实投递或生产数据写入。
- 初轮运行旧版多平台测试时复制了本地 data/router.db，未发现写回。初轮结果不计入隔离验收。修复后在临时库插入虚构岗位并移除 platform 列，重新加载生产模块检查迁移结果。验收入口清空 OFFERROUTER_BASELINE_FIXTURE，外部基线导入用例会直接返回，未验证真实导入。

## 修复隔离后的独立复验（2026-12-24，Windows）

| 场景 | 退出码 | 结果 |
|---|---|---|
| npm run verify:v1 | 0 | 8 项语法、Node 289 项（含 4 项核心）、Rust 4 项通过 |
| 临时副本执行 node scripts/verify-v1.mjs --skip-rust | 1 | 去重被禁用，预期 DUPLICATE，实际 COOLDOWN，核心测试拦截 |
| 恢复副本并对比文件哈希，执行 node --test tests/v1-core-behavior.test.mjs | 0 | 哈希一致，4 项通过 |
| 原工作树 npm run verify:v1 | 0 | 8 项语法、Node 289 项、Rust 4 项再次通过 |

复现时只复制脚本 syntaxTargets 列出的 8 个文件和 tests/v1-core-behavior.test.mjs 到空临时目录，保留相对路径。仅在副本 scripts/offer-gate.mjs 中给 hasOwn(ledger.dedupe, …) 及 prior.some(…) 两个 if 条件前加 false &&。恢复时从工作树重新复制原脚本。完整复验日志在本机 %TEMP% 下的 offer-v1-1037-clean.log 与 offer-v1-1037-restored.log，系统可能清理临时文件。

## 本地检查与强制 CI 的区别

- `verify:v1` 是**本地离线检查**，不会自动被 Git 钩子或分支保护强制执行。
- `.github/workflows/release.yml` 仅在 `v*` 标签和手动 `workflow_dispatch` 时运行，测试步骤包含 `npm ci`、`npm test`、`node --check public/app.js`、`cargo test --manifest-path src-tauri/Cargo.toml`、`cargo test --locked --manifest-path src-tauri/Cargo.toml --example offerrouter`。
- 普通 push/PR 当前没有强制 CI 门禁；不要把本地 `verify:v1` 通过表述为“CI 已通过”。后续若增加 PR/push 工作流并配置分支保护，再更新此处与基线文档。

## 覆盖缺口

- 不含真实 Ego/浏览器页面操作、真实平台回执、网络/限流/验证码、真实 LLM 调用。
- `verify:v1` 不重跑全部 Rust lib/example 测试，也不运行 Python UI 回归脚本；这些属于进入发布/大改前的补充验证。
- 不生成覆盖率报告，不做性能基准；耗时仅作本机观测记录。

## 回退

撤销 6 个新增文件和 package.json 的脚本行，保留多平台测试隔离修复。详见 V1-GOVERNANCE.md。
