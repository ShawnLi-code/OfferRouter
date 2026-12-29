> English version: [README.en.md](README.en.md)

> [AI 接入指南](AI.md) · 从 [GitHub Releases](https://github.com/ShawnLi-code/OfferRouter/releases/latest) 单独下载对应系统的 `OfferRouter-AI-*.tar.gz`。解压后运行 `offerrouter list` 查看 69 个操作（覆盖 7 大功能域）。CLI 和 MCP 共用本地操作权限。指定数据目录后，受信客户端可直接执行发送、清理等操作，不再弹窗。可用 OFFERROUTER_TOOLS 限定范围。

<div align="center">

<img src="assets/logo.png" width="96" alt="OfferRouter Logo" />

# OfferRouter

**本地优先的 AI 求职选岗、真实企业背调与多平台投递协同桌面应用**

Pure Rust + Tauri 2 原生单文件引擎 · 零 Node.js 依赖 · 零常驻 HTTP 端口 · 100% 本地 SQLite 隐私存储

<p>
  <a href="https://github.com/ShawnLi-code/OfferRouter/releases"><img src="https://img.shields.io/github/v/release/ShawnLi-code/OfferRouter?include_prereleases&style=flat-square&color=0ea5e9&label=Release" alt="Latest Release" /></a>
  <img src="https://img.shields.io/badge/Core-Pure%20Rust%20%2B%20Tauri%202-f97316?style=flat-square" alt="Pure Rust + Tauri 2" />
  <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-22c55e?style=flat-square" alt="Cross Platform" />
  <img src="https://img.shields.io/badge/Privacy-Local%20SQLite%20%C2%B7%20Zero%20Upload-6366f1?style=flat-square" alt="Local First Privacy" />
  <a href="LICENSE"><img src="https://img.shields.io/github/license/ShawnLi-code/OfferRouter?style=flat-square&color=64748b" alt="MIT License" /></a>
</p>

<p>
  <a href="#快速安装与上手">快速下载</a> •
  <a href="#核心特性">核心特性</a> •
  <a href="#界面预览">界面预览</a> •
  <a href="#本地隐私与架构设计">本地隐私架构</a> •
  <a href="#多平台支持与演进路线图">多平台路线图</a> •
  <a href="#开发者源码构建与无头-cli">源码构建与 CLI</a> •
  <a href="https://shawnli-code.github.io/offerrouter-site/">独立官网</a> •
  <a href="CHANGELOG.md">更新日志</a>
</p>

</div>

---

## 为什么做 OfferRouter？

在招聘平台上手动筛岗往往意味着大量重复劳动：翻几十页 JD 才能筛掉外包/培训/画饼岗，不同公司需要反复改打招呼话术，投完之后还要在多个平台之间来回翻聊天记录与邮箱回复。

**OfferRouter** 将选岗、真实企业背调、纯模型匹配、拟人沟通和多平台台账收束为一个 **~6–15MB 的纯 Rust 原生桌面工作台**，让你把时间留给真正值得聊的机会：

| 对比维度 | 手动刷招聘软件 | 常见浏览器外挂 / 云端工具 | **OfferRouter v1.1 (Pure Rust + Tauri 2)** |
| --- | --- | --- | --- |
| **运行形态与体积** | 纯人工重复翻页 | 依赖浏览器插件或 Node/Python 运行时 | **单文件原生应用（~6–15MB），零 Node 依赖、零本地端口** |
| **岗位筛选与匹配** | 肉眼读 JD、易遗漏隐性门槛 | 简单关键词匹配 | **9 大职业赛道 + 纯模型固定 Rubric 语义打分 + 灵活通勤（公交/骑行/驾车）** |
| **真实企业背调** | 投完才发现外包/单休/雷区 | 无或仅黑名单 | **三路公开证据聚合 + AI 五维结构化背调卡片（无证据明标未知）+ 7 天缓存** |
| **账号防风控保护** | — | 高频硬刷易触发封号 | **基于 `ego-browser` 持久会话、低频拟人、遇滑块自动 `handOff` + 当日熔断** |
| **数据与简历隐私** | 平台侧留存 | 简历和聊天记录上传云端 | **100% 本地 SQLite 存储，简历与 API Key 永不上传第三方服务器** |
| **扩展与自动化** | 无 | 仅界面点选 | **内置无头 `--self-test` 与 `--cli` 模式，支持服务器验证与脚本集成** |

---

## 界面预览

> 以下截图均使用虚构示例数据渲染（不包含任何真实候选人信息或真实投递记录）。

<div align="center">
  <img src="assets/screenshots/offerrouter-workspace-dark.png" alt="OfferRouter 黑金曜石主工作台预览" width="96%" />
  <p><sub>OfferRouter v1.1 主工作台（黑金曜石 × 香槟钛默认主题）：贴合雨燕 Logo 的深曜石阶梯与 1px 细描边层级、左栏矢量雨燕水印与三态主题切换、右侧 AI 深度匹配与结构化企业背调</sub></p>
</div>

<details>
<summary>☀️ 点击展开暖铂浅色模式预览（Warm Platinum Light Mode）</summary>
<div align="center">
  <img src="assets/screenshots/offerrouter-workspace-light.png" alt="OfferRouter 暖铂浅色工作台预览" width="96%" />
</div>
</details>

---

## 核心特性

> AI 客户端接入详见 [AI.md](AI.md) · 工程治理与离线验收见 [docs/V1-GOVERNANCE.md](docs/V1-GOVERNANCE.md) 与 [docs/OFFLINE-VERIFICATION.md](docs/OFFLINE-VERIFICATION.md)。

### 1. 零个人偏好绑定 · 4 步一站式新手引导与 5 秒上手工作台
- 首次启动自动进入 **4 步一站式引导向导**，无需手写配置文件：
  1. **环境与全平台登录就绪**：自动检测 Ego Lite、Chrome 与运行引擎，并列出 Boss / 智联 / 51job / 牛客 / 猎聘 / 163 邮箱状态与一键登录入口；
  2. **9 大职业赛道与通用筛选偏好**：支持 `通用 / 不限`、`软件测试 / AI 评测`、`后端`、`前端 / 全栈`、`AI 大模型 / 算法`、`产品经理`、`运营 / 增长`、`UI / UX` 与完全自定义；城市、薪资区间、关键词、排除词全部可配（留空即不限）；
  3. **账号、AI 助聊与 HR 回复实时邮件提醒**：一次配好 AI 服务商（支持一键测通）与邮件通道（163 / QQ / Gmail / Outlook / 自定义公网 SMTP SSL·STARTTLS，本机 DPAPI 加密授权码）；
  4. **首投就绪确认**：汇总 5 项就绪态，确认参与自动投递的平台与后台刷新开关，一键直达首投。
- 主工作台内置 **可折叠 4 步快速上手条** 与 **零岗位空态首投起跑卡**，任何人打开软件即可直接开始搜岗与投递。

### 2. 全平台搜投闭环 + 三级容错兜底 + 8 平台原生聊天状态适配
- **全平台自动投递与独立兜底**：统一支持 **Boss 直聘、智联招聘、前程无忧 51job、牛客网、猎聘** 搜岗、去重筛选与自动投递/首招呼，具备 **L1 自动核验回执 → L2 弹窗/改版自动 `handOff` 人工交接 → L3 平台熔断外部浏览器兜底**；单平台遇风控/登录过期独立熔断，不阻塞其余平台。
- **多平台原生聊天状态动态切换与隔离**：在「沟通跟进」与「投递台账」中切换不同平台时，状态过滤胶囊、实时计数、阶段徽章与同步/操作按钮均动态适配该平台原生语义（例如 Boss 显示新招呼/仅沟通/有交换/有面试/不合适，智联与 51job 显示已投递/被查看/有意向/沟通中/面试邀约，牛客显示筛选中/初筛通过/笔试测评/面试/Offer，猎聘显示猎头·HR 回复/面试推荐），切平台自动重置子状态、绝不串台。

### 3. 合规准实时回复刷新 + 通用安全邮件直达（如 163/QQ/Gmail → Gmail）
- 后台支持 **2–60 分钟** 合规增量多平台刷新（默认 5 分钟，带 ±15% 拟人抖动）、支持全天 `00:00-23:59` 或自定义活跃时段，以及休眠/重启断线唤醒补偿。
- 支持 **实时直发模式**（新回复立即邮件直达，同 HR 2 分钟内自动防刷屏合并）与 **智能分级模式**（面试/主动联系/异常立即通知，普通回复定时合并 + 晚间汇总）；凭据仅本机加密存储，强制 TLS 证书校验并拒绝内网地址。

### 4. 三路真实企业背调 + 极简 AI 协同（CLI / MCP stdio）
- **三路真实企业背调**：联网聚合「工商参保 / 主营业务与融资 / 双休口碑」公开证据，生成 5 维结构化企业背调卡片（无证据明标未知）并按公司 7 天本地缓存，内置主体归一化防重复投递。
- **AI 协同全能力可控接入**：同一 `offerrouter` 程序提供 CLI 与 MCP stdio，覆盖环境诊断、偏好配置、多平台搜岗评估、全平台投递（预览 SHA-256 + 显式确认）、多平台原生状态跟进、监控启停与邮件测试 7 大域；设置页内置 **「AI 协同与 MCP 一键接入」** 卡片，一键复制无密钥配置到 Claude Desktop / Cursor / Codex。

---

## 本地隐私与架构设计

OfferRouter 坚持 **Local-First（本地优先）** 架构原则：所有岗位池、企业背调缓存、个人简历、聊天快照与 LLM API Key 均仅保存在你的本地 SQLite 数据库中，前端与 Rust 后端完全通过 **Tauri 2 进程内 IPC** 通信，不开启任何本地 HTTP 监听端口。

```mermaid
flowchart LR
    UI["Tauri 2 Native WebView<br/>(HTML / CSS / Vanilla JS)"]
    IPC["Tauri IPC<br/>api_dispatch · 零本地 HTTP 端口"]
    RUST["Pure Rust Engine<br/>语义匹配 · 企业背调 · 灵活通勤 · 多平台归档"]
    DB[("Local SQLite (WAL)<br/>router.db + resume-assets/")]
    EGO["Local ego-browser (Ego Lite)<br/>持久化登录态 · 拟人防风控"]
    LLM["可选 LLM API<br/>(用户自配 Key / 本地 Ollama)"]

    UI <--> IPC <--> RUST
    RUST <--> DB
    RUST <--> EGO
    RUST -. 仅在你主动触发 AI 助聊/评估时调用 .-> LLM
```

**默认本地数据目录**：
- **Windows**：`%LOCALAPPDATA%\OfferRouter\data\`
- **macOS**：`~/Library/Application Support/OfferRouter/data/`
- **Linux**：`${XDG_DATA_HOME:-~/.local/share}/OfferRouter/data/`
- 可通过环境变量 `OFFERROUTER_DATA_DIR` 指定自定义数据目录。

---

## 快速安装与上手

### 方式一：下载跨平台原生安装包（推荐）

前往 [GitHub Releases](https://github.com/ShawnLi-code/OfferRouter/releases) 下载对应系统版本（无需安装 Node.js 或任何运行时）：

| 操作系统 | 推荐下载产物 | 说明 |
| --- | --- | --- |
| **Windows (x64)** | `OfferRouter_*_x64-setup.exe` / `*.msi` / `OfferRouter-portable-x64.exe` | 支持标准安装或单文件免安装便携运行 |
| **macOS (Apple Silicon)** | `OfferRouter_*_aarch64.dmg` | 适配 M1 / M2 / M3 / M4 |
| **macOS (Intel)** | `OfferRouter_*_x64.dmg` | 适配 Intel Mac |
| **Linux (x64)** | `OfferRouter_*.AppImage` / `*.deb` / `OfferRouter-linux-x64` | 全发行版免安装或 Debian/Ubuntu 包 |

<details>
<summary>🛠️ 安装与首次运行常见问题排查</summary>

1. **macOS 提示“无法验证开发者 / 已损坏”**：
   将应用拖入「应用程序」后，在终端执行一次隔离属性移除即可：
   ```bash
   xattr -cr /Applications/OfferRouter.app
   ```
2. **Linux AppImage 无法双击启动**：
   赋予执行权限后运行：
   ```bash
   chmod +x OfferRouter*.AppImage && ./OfferRouter*.AppImage
   ```
3. **抓岗 / 自动沟通提示未找到 Ego 浏览器**：
   - **Windows / macOS**：前往官方站 [lite.ego.app](https://lite.ego.app/) 下载安装 **Ego Lite**，打开后完成一次首次初始化引导（会自动注册 `ego-browser` 命令）并登录目标招聘平台；回到 OfferRouter 点击左下角 **「环境自检 → 重新检测」** 变绿即用，无需重启。
   - **Linux / 其他环境**：Ego Lite 官方安装包目前主推 Windows 与 macOS；如你在 Linux 下有自定义 `ego-browser` 路径可直接在「新手引导 / 环境自检 / 设置」中填写路径或配置 `EGO_BROWSER_BIN`。**即使暂不安装 Ego**，依然可以在 OfferRouter 中完整使用手动导入 JD、9 大赛道匹配、真实企业背调、简历管理、AI 助聊与 `--self-test` / `--cli` 无头模式。

</details>

---

## 多平台支持与能力矩阵

| 平台 / 能力 | 当前状态 | 说明 |
| --- | :---: | --- |
| **Boss 直聘** | ✅ 完整闭环 | 岗位巡检抓取、纯模型单次深度匹配、三路企业背调、拟人首招呼（可选先图后文）、实时增量回复同步、原生 6 阶段筛选与 AI 助聊 |
| **智联招聘** | ✅ 搜投 + 状态同步 | 多词巡检入库、自动原生投递与 `handOff` 兜底、收件箱/IM 状态同步与智联专属原生阶段筛选 |
| **前程无忧 51job** | ✅ 搜投 + 状态同步 | 低频安全巡检入库、自动原生申请与人工交接兜底、投递进展与专属原生状态筛选 |
| **牛客网** | ✅ 搜投 + 状态同步 | 校招/社招巡检与自动申请、筛选/初筛通过/笔试测评/面试/Offer 全原生状态追踪 |
| **猎聘** | ✅ 搜投 + 收件箱同步 | 巡检抓取、投简历/聊一聊双模兜底、只读收件箱同步与猎头/HR 专属原生状态筛选 |
| **163 邮箱 / ATS 追踪** | ✅ 邮件收信同步 | 自动识别招聘回复、笔试测评与面试邀约邮件，关联公司与岗位台账 |
| **通用安全 SMTP 实时提醒** | ✅ V2.0 新增 | 支持 163 / QQ / Gmail / Outlook / 自定义公网 SMTP（SSL 465 / STARTTLS 587），提供实时直发与智能分级双模式 |
| **统一 AI CLI & MCP stdio** | ✅ V2.0 升级 | `offerrouter` 单文件覆盖 7 大功能域与权限分级，设置页一键生成 Claude / Cursor / Codex 无密钥配置 |
| **独立产品官网** | ✅ 已上线 | [shawnli-code.github.io/offerrouter-site](https://shawnli-code.github.io/offerrouter-site/)（纯静态，GitHub Pages 托管，源码在 [offerrouter-site](https://github.com/ShawnLi-code/offerrouter-site)） |

---

## 开发者源码构建与无头 CLI

### 1. 环境准备
- **Rust**：stable toolchain (`rustup`)
- **Node.js**：`>= 20`（仅用于打包期 Tauri CLI 与前端语法校验，运行时零 Node 依赖）
- **Linux 桌面构建额外依赖（Ubuntu / Debian）**：
  ```bash
  sudo apt-get update
  sudo apt-get install -y build-essential pkg-config libssl-dev \
    libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf
  ```

### 2. 测试与无头 CLI 验证（支持纯命令行服务器）
```bash
# 前端语法检查
node --check public/app.js

# 运行全部 Rust 单元测试 + 集成测试（隔离临时 SQLite 库）
cargo test --manifest-path src-tauri/Cargo.toml

# 无头端到端自检（0 HTTP 端口 / 0 GUI 依赖，退出码 0 即通过）
cargo run --manifest-path src-tauri/Cargo.toml -- --self-test

# 无头 CLI 接口（可用于定时预检或脚本集成）
cargo run --manifest-path src-tauri/Cargo.toml -- --cli health
cargo run --manifest-path src-tauri/Cargo.toml -- --cli precheck --platforms boss,zhaopin,job51,nowcoder,email163
```

### 3. 本地开发与跨平台打包

日常改动默认运行 `pwsh -File scripts/windows-release.ps1 -RunTests`，复用本机 Cargo 缓存，按需更新本机。固定工作目录、Rust 工具链和目标目录，避免多个环境交替编译。普通提交不触发云端打包。

需要向其他用户分发、交付重要修复或明确要求上线时，再准备正式版本。先统一版本号和更新日志，在干净提交上创建版本标签。推送标签后按 [Windows 发布说明](docs/windows-release.md) 在本机打包和上传。Linux、Apple 芯片 Mac、Intel Mac 分别在云端并行构建。各平台通过公共测试和自身验证后独立发布。缺少完整产物的平台在官网继续显示此前的可用版本。

云端单个平台失败时，在 Release Desktop App 中选择对应标签和平台重试。Windows 可重新执行 Publish 复用已验证的本机包。发布后核对版本清单、官网下载链接和 SHA-256。
```bash
npm install

# 本地开发模式启动桌面窗口
npm run desktop:dev

# 打包发布当前平台原生产物
npx tauri build                          # Windows / macOS
npx tauri build --bundles deb,appimage   # Linux
```

---

## 参与贡献与安全

- 贡献流程、测试门禁与隐私规范请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。
- 本地数据保护与漏洞反馈渠道请阅读 [SECURITY.md](SECURITY.md)。
- 遇到 Bug 或想支持新的招聘平台，欢迎直接提交 [GitHub Issue](https://github.com/ShawnLi-code/OfferRouter/issues/new/choose)。

## 免责声明与开源协议

- 本项目仅用于个人求职信息整理、岗位分析、企业风险提示与沟通辅助，请合理控制采集与沟通频率，严格遵守各招聘平台用户协议及适用法律法规。
- 本项目基于 [MIT License](LICENSE) 开源。
