<div align="center">

<img src="assets/logo.png" width="96" alt="OfferRouter Logo" />

# OfferRouter

**通用 AI 智能求职选岗、企业风控评估与一键沟通纯原生桌面助手（Windows / macOS / Linux · Pure Rust + Tauri 2）**

基于本地 `ego-browser` 持久化浏览环境 + **纯 Rust 单文件原生应用**（`OfferRouter v1.0.0`，零 Node.js 运行时依赖、零本地 HTTP 监听端口、`~10–15MB` 静态内置 SQLite 引擎），支持任意行业与职业赛道，提供首次 3 步求职画像引导、动态能力匹配、可切换企业风控策略、多平台同步台账与 AI 回复润色。

</div>

---

## 核心特性

1. **零个人偏好绑定 · 9 大职业赛道与自定义画像**
   - 首次启动自动进入 **3 步引导向导**：选择职业赛道（通用、软件测试/AI评测、后端开发、前端开发、AI大模型/算法、产品经理、运营增长、UI/UX设计、完全自定义），自动生成技能词典与杂岗过滤规则。
   - 期望城市、最低起薪门槛、理想薪资高亮区间、经验年限档位、专题筛选标签（Smart Views）全部支持自由配置或留空不限。

2. **3 档企业风控策略按需切换 + 联网口碑补查**
   - **大众平衡模式（新用户默认）**：重点提示驻场外包、培训贷/收费实训、参保异常、画饼 JD 与负面职场舆情；大厂、上市公司、国企与 HRBP 仅做中性标识、不扣风险分。
   - **大厂 / 稳健优先模式**：优先推荐中大规模或规范融资企业，对外包与小微无融资风险加强提醒。
   - **严背调避险模式**：重点识别第三方背调、查个税/流水、央国企/金融及驻场外包信号。

3. **Ego 引擎驱动 · 低频拟人防风控与环境自检**
   - 保留 `ego-browser` 持久化 Profile 与任务队列抢占调度，触发滑块或登录验证时自动 `handOff` 人工接管并触发当日熔断保护，不误扣额度。
   - 内置 **运行环境自检面板**（Windows / macOS / Linux），一键探测 Ego 可执行路径与可用账号配置，并支持通过本地 Google Chrome 独立查看 JD 节省资源。

4. **全行业 AI 助聊 + 本地隐私零上传**
   - 预置 DeepSeek、硅基流动、智谱、通义千问、Kimi、OpenAI、Ollama 等主流接口预设，未填 Key 亦可先使用本地规则匹配与 3 套话术模板。
   - 所有简历、岗位池、黑名单与 API Key 均仅保存在本地 SQLite 数据库（`data/` 或系统本地应用数据目录）。

---

## 体验上手指南（Windows / macOS / Linux）

### 方式一：直接下载原生单文件 / 安装包体验（推荐）

从 [GitHub Releases](../../releases) 下载对应系统的纯原生发行包（无任何外部 Node 运行时或后台服务端口）：
- **Windows**：下载 `*-setup.exe` 安装（或下载便携单文件 `OfferRouter-portable-x64.exe` 直接运行）。
- **macOS**：Apple Silicon（M 芯片）下载 `*aarch64.dmg`，Intel 芯片下载 `*x64.dmg`。
  - 首次打开如遇未签名提示，拖入「应用程序」后在终端运行一次即可放行：
    ```bash
    xattr -cr /Applications/OfferRouter.app
    ```
- **Linux**：下载 `*.AppImage`（赋予执行权限 `chmod +x OfferRouter*.AppImage` 后运行）、Ubuntu/Debian 安装 `*.deb`，或直接使用独立二进制 `OfferRouter-linux-x64`。

### 前置条件：准备 Ego 浏览器
1. 在本机安装 **Ego Lite**（`ego-browser`）并在其中完成目标招聘平台登录。
2. 打开 OfferRouter 后点击左下角 **「环境自检」**，确认 Ego 状态与账号配置显示绿色即可开始巡检；若 Ego 安装在非默认目录，可在「巡检与账号设置 → 高级设置」中手动指定路径。

---

### 方式二：Linux 命令行服务器测试与源码构建

本仓库提供完整的 **无头 CLI 自检模式（`--self-test`）** 与 **纯 Rust 单元测试/集成测试**，无需桌面环境或显示器（无需启动 GTK/WebKitGUI），可直接在命令行 Linux 服务器上验证 SQLite 存储、岗位匹配、风控模型与全套 Tauri IPC 路由：

#### 1. 在 Ubuntu / Debian 命令行服务器安装构建依赖与 Rust
```bash
sudo apt-get update
sudo apt-get install -y build-essential pkg-config libssl-dev \
  libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf

curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
source "$HOME/.cargo/env"
```

#### 2. 一键运行无头测试与 CLI 全链路自检
```bash
# 运行全部 Rust 单元测试 + Tauri IPC 集成测试（隔离临时 SQLite 库）
cargo test --manifest-path src-tauri/Cargo.toml

# 无头 CLI 端到端自检（检测 OS/SQLite/Ego/Chrome 与核心接口链路，退出码 0 即通过）
cargo run --manifest-path src-tauri/Cargo.toml -- --self-test
```

#### 3. 构建原生桌面端（Windows / macOS / Linux）
```bash
npm install
node --check public/app.js

# 本地开发模式启动桌面窗口
npm run desktop:dev

# 构建当前平台的单文件可执行程序与安装包（Linux 输出 .deb 与 .AppImage）
npx tauri build --bundles deb,appimage   # Linux
npx tauri build                          # Windows / macOS
```

---

## 免责声明
本项目仅用于个人求职信息整理、岗位评估与沟通辅助，请合理控制采集与沟通频率，遵守目标招聘平台的用户协议与相关法律法规。
