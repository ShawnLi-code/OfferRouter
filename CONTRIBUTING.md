# 参与 OfferRouter 贡献指南

感谢你关注并为 **OfferRouter** 做出贡献！无论是修复一个解析小问题、补充新的招聘平台适配、完善企业风控规则，还是改进界面体验与文档，都非常欢迎。

## 开发环境要求

- **Rust**：最新 stable 工具链（`rustup`）
- **Node.js**：`>= 20`（用于前端语法检查与 Tauri CLI 打包）
- **Ego Lite (`ego-browser`)**：仅在本地联调浏览器采集/同步脚本时需要

## 代码结构速览

```text
boss-ai-router/
├── public/                 # 纯原生前端界面（HTML / CSS / Vanilla JS，通过 Tauri IPC 通信）
├── src-tauri/
│   ├── src/
│   │   ├── main.rs         # 程序入口与 --self-test / --cli 无头命令
│   │   ├── lib.rs          # Tauri 2 初始化、IPC dispatch 与 CLI 实现
│   │   ├── api.rs          # 全部业务接口路由分发
│   │   ├── db.rs           # 本地 SQLite (WAL) Schema、迁移与查询层
│   │   ├── profiles.rs     # 9 大职业赛道预设、城市字典与风控模式
│   │   ├── matcher.rs      # 5 维简历匹配评分与资格过滤引擎
│   │   ├── scoring.rs      # 3 档企业风控评分与口碑解析
│   │   ├── platform_sync.rs# 多平台状态归一化与事件去重
│   │   ├── reply_advisor.rs# 对话意图识别与口语化回复建议
│   │   ├── ego.rs          # ego-browser 进程池、队列抢占与脚本嵌入
│   │   └── tests.rs        # Rust 单元测试与集成测试
│   └── ego_scripts/        # 内嵌于 Rust 二进制的浏览器采集/同步脚本
└── assets/                 # 品牌 Logo 与纯虚构示例截图
```

## 开源通用性与隐私红线（必须遵守）

在提交 Commit / PR 之前，请务必确认：

1. **严禁提交任何个人隐私与凭据**：不得包含真实姓名、手机号、个人邮箱、家庭住址、真实简历文件、真实 `router.db`、`.env` 或任何 API Key。
2. **严禁硬编码个人求职偏好**：新功能必须保持全行业通用，不得把特定城市、特定岗位或特定薪资写死为新用户的强制默认值。
3. **测试样例一律使用虚构占位数据**：例如 `示例科技`、`jobs@example-tech.test`、`mock_api_key`。

## 提交前本地校验门禁

请在发起 Pull Request 前运行并确保以下检查全部通过：

```bash
# 1. 前端语法检查
node --check public/app.js

# 2. Rust 单元与集成测试（隔离临时 SQLite 库）
cargo test --manifest-path src-tauri/Cargo.toml

# 3. 无头端到端自检
cargo run --manifest-path src-tauri/Cargo.toml -- --self-test
```

## Pull Request 规范

- 标题建议采用 Conventional Commits 风格，例如：`feat(sync): add liepin adapter`、`fix(db): preserve manual_track on migration`、`docs: improve macOS install troubleshooting`。
- 若修改了数据库 Schema 或迁移逻辑，请同步在 `src-tauri/src/tests.rs` 补充回归测试，确保老版本 `router.db` 零数据丢失平滑升级。
