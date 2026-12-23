> English version: [README.en.md](README.en.md)

> [AI 接入指南](AI.md) · 从 [GitHub Releases](https://github.com/ShawnLi-code/OfferRouter/releases/latest) 单独下载对应系统的 `OfferRouter-AI-*.tar.gz`。解压后运行 `offerrouter list` 查看 61 个操作。CLI 和 MCP 共用本地操作权限。指定数据目录后，受信客户端可直接执行发送、清理等操作，不再弹窗。可用 OFFERROUTER_TOOLS 限定范围。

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

### 1. 零个人偏好绑定 · 9 大职业赛道与 3 步冷启动向导
- 首次启动自动进入 **3 步引导向导**，无需手写配置文件：
  - 内置 **9 大职业赛道预设**：`通用 / 不限赛道`、`软件测试 / AI 应用评测`、`后端开发 / 服务端`、`前端 / 全栈 / 客户端`、`AI 大模型 / 算法 / Agent`、`产品经理 / AI 产品`、`运营 / 增长 / 市场营销`、`UI / UX / 视觉设计`、`完全自定义`。
  - 自由配置期望城市、最低起薪门槛、理想薪资高亮区间、经验年限档位与自定义专题标签（Smart Views），留空即不限。
- 支持 **5 维度简历匹配评分**（核心技能、经验匹配、薪资贴合、行业场景、硬性门槛）并给出 `推荐沟通 / 匹配良好 / 匹配偏低` 分级建议。

### 2. 三路真实企业背调 + 2 档企业背调偏好
- **通用企业背调（默认推荐）**：联网聚合「工商参保 / 主营业务与盈利融资 / 双休福利与口碑」三路公开证据，由大模型提炼 5 维结构化企业背调卡片（无公开证据明标未知，严禁编造），重点提示驻场外包、培训贷/收费实训、参保异常与负面职场舆情；大厂、上市公司与 HRBP 仅做中性标识。
- **大厂 / 稳健优先模式**：优先突出上市公司、中大规模及规范融资的自研团队，强化小微无融资与外包提示。
- 内置 **按公司 7 天本地缓存**、**企业黑名单与名称主体归一化**（自动识别集团/分公司马甲）与 **防重复投递保护**，并提供爱企查/天眼查/企查查/脉脉/知乎一键直达核验。

### 3. Ego 引擎驱动 · 低频拟人防风控与环境自检
- 复用本机 `ego-browser`（Ego Lite）持久化登录态，内置同账号任务串行队列与交互抢占调度。
- 触发滑块、验证码或登录失效时自动 `handOff` 交由人工处理，并触发 **当日自动熔断保护**，避免误扣额度或伤号。
- 支持一键通过本机 Chrome 打开职位 JD，节省资源并降低平台特征风险。

### 4. 全行业 AI 助聊 + 高清图片简历 + 多平台台账
- **8+ 大模型接口预设**：开箱内置 DeepSeek、硅基流动、智谱 BigModel、通义千问、Moonshot Kimi、OpenAI、Ollama 本地模型与自定义 OpenAI-Compatible 接口；**不填 API Key 亦可离线使用本地规则引擎与 3 套沟通模板**。
- **在线简历管理与高清图片简历**：支持上传 PDF 简历自动转为高清长图，或在 Boss 聊天窗口一键发送文字 + 图片简历。
- **统一投递漏斗与沟通台账**：集中追踪打招呼、HR 回复、未读提醒与面试进展，并同步汇总多平台投递状态。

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

## 多平台支持与演进路线图

| 平台 / 能力 | 当前状态 | 说明 |
| --- | :---: | --- |
| **Boss 直聘** | ✅ 正式支持 | 岗位巡检抓取、纯模型单次深度匹配、三路真实企业背调、单/批量拟人打招呼、图片简历发送、定时同步回复与 AI 助聊 |
| **智联招聘** | 🧪 同步台账（Beta） | 通过 Ego 会话同步历史投递与 HR 回复状态到统一漏斗；完整选岗/投递闭环开发中 |
| **前程无忧 51job** | 🧪 同步台账（Beta） | 投递进展与简历查看状态同步；岗位抓取与筛选闭环规划中 |
| **牛客网** | 🧪 同步台账（Beta） | 校招/社招投递与笔面试状态同步；后续补齐定向筛选 |
| **163 邮箱 / ATS 追踪** | 🧪 同步台账（Beta） | 自动识别招聘回复与面试邀约邮件，关联公司与职位记录 |
| **Rust 无头 CLI 自动化** | ✅ v1.0 新增 | `--self-test`、`--cli health / precheck / dispatch` 支持无 GUI 巡检与本地脚本编排 |
| **猎聘 / 拉勾 / 通用 IMAP 邮箱** | 🗺️ 路线图规划 | 社区按需共建，欢迎提交 [Feature Request](https://github.com/ShawnLi-code/OfferRouter/issues/new/choose) |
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
