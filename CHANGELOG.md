# Changelog

All notable changes to **OfferRouter** (`ShawnLi-code/OfferRouter`) are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.1.0] - 2026-12-07

### Added
- **全新「午夜曜石 × 温润瓷白」极简视觉体系与「午夜曜石 · 液态银白雨燕」新 Logo**：重塑左侧边栏（短标题 + 1.8px 线性 SVG 图标 + 底部紧凑配额进度条 + 单行防折行工具栏）、全面清除 UI Emoji，并同步更新三端桌面应用图标（`.ico` / `.icns` / 多尺寸 PNG）。
- **真实打工人企业背调流水线（统一「企业风险」→「企业背调」）**：Boss 抓取新增原生福利标签与作息线索；联网检索升级为「工商参保 / 主营业务与盈利融资 / 双休福利与口碑」三路证据包，按公司 7 天本地缓存；配置 AI 模型时单次打包提炼 5 维结构化企业背调卡片（无公开证据严禁编造，明确标注未知并附原始来源链接）。
- **纯模型单次打包深度分析（`POST /api/jobs/:id/ai-enrich`）**：支持在抓岗或详情页一键由模型基于固定 Rubric 量表与真实简历生成语义匹配分、一句话依据、自然真人感首轮打招呼语与针对性 HR 追问（内置 `fact_guard_check` 防虚构校验）；未配置模型时彻底不输出系统套话模板，支持保存最多 3 条用户自定义个人常用语。
- **AI 模型厂商预设升级与实时拉取模型（`POST /api/settings/fetch-models`）**：下拉仅展示干净厂商名（保留 `Command Code GOAT` 与主流国内/国际/本地厂商），支持一键拉取服务商 `/models` 列表填入下拉建议。
- **灵活多模式通勤测算与全国动态城市解析**：支持选择 `公交地铁 / 骑行 / 驾车`（不再强绑单车+地铁），百度地图动态识别全国城市编码；未填写居住地址时界面彻底隐藏通勤相关控件。
- **内置定时自动同步岗位回复调度器**：支持在设置中开启并自定义同步间隔（10/15/30/60 分钟 + ±15% 拟人抖动）、活跃时段（默认 09:00-21:30）及增量/全量双模式，遇安全验证自动熔断保护。

### Changed
- **极简首页与详情页减法重构**：首页顶栏收敛为单行（`巡检新岗` + 搜索 + 折叠 `筛选 ▾` 浮层），状态分类精简为 `待看 / 已收藏 / 已沟通 / 已过滤` 4 项，移除默认写死的 `语音/外呼` 等预设专题标签；右侧详情合并为 `岗位与打招呼` 与 `企业背调` 双标签页，移除 5 维进度条、分类筛选芯片墙、提示词库与硬编码 4 连问。
- 移除旧版「严背调避险」模式，历史配置自动兼容映射至「通用企业背调」。

## [1.0.5] - 2026-12-07

### Fixed
- **彻底解决软件内检查更新 `GitHub API HTTP 403` 匿名限流报错**：`check_github_update` 升级为三层免限流探测链路——优先读取 Release 附件 `latest.json` 与官网同源 `release.json`，降级解析 `github.com/.../releases/latest` 的 `302 Location` 重定向，最后才回退 GitHub REST API 并提供清晰中文提示。
- **修复软件内一键热更新无法落地重启的问题**：
  - Windows 自动区分单文件便携版与 NSIS 安装版：便携版自动拉取 `OfferRouter-portable-x64.exe`，通过 **HTTPS 域名白名单（含 302 跳转后最终域名复核）+ PE `MZ` 头 + 纯 Rust 流式 SHA-256 强校验**，再由无窗口 PowerShell 脚本执行**强制备份校验 → 先暂存 `.new`（重试防杀软占用）→ 原位替换并自动重启**；任意失败路径自动从 `.bak` 回滚并写 `update-error.log`，零影响本地 `data/` 且绝不变砖。安装版拉起安装向导后自动退出当前进程释放文件锁。
  - 修复 macOS 更新包选择未区分 `aarch64`（Apple Silicon）与 `x64`（Intel）芯片的问题。
  - 更新弹窗内「前往 GitHub」链接统一校验 `https://`、补全 `rel="noopener noreferrer"` 并通过 `/api/system/open-url` 唤起系统浏览器，同时展示实时下载 MB 体积与进度。

### Changed
- CI 发布流水线新增 `publish-manifest` 步骤，每次发布 Release 自动生成并上传 `latest.json` 清单。

## [1.0.4] - 2026-12-05

### Fixed
- **两页 PDF 简历长图预览被拉伸压扁**（社区 Issue #1）：`.image-lightbox-body` 补上 `align-items: flex-start`，避免 flex 默认的 `stretch` 把长图压到容器高度而变形且无法滚动。保留 `max-width: 100%; height: auto`，窄图不会被放大变糊。实测 1428×4058 长图渲染为 807×2294、宽高比与原图一致、可滚动到底。

### Added
- **岗位详情新增「公司评价与背景」标签页**（社区 PR #2）：公司画像、按公司维度统计、四组分类筛选、8 条评价要点、10 条背调提示词库（一键复制自动代入上下文）与 6 个背调入口；默认仍停在第一栏，不影响存量用户。

## [1.0.3] - 2026-12-04

### Fixed
- **163 邮箱同步不再误熔断**：只有命中登录页正向特征（登录表单或登录 URL）才判「登录态失效」并触发当日熔断；页面未就绪时返回新状态 `NOT_READY`，只跳过本轮、不熔断、下一轮照常同步。
- **智联招聘发送方判定**：未读为 0 时进入会话读取最后一条真实消息（己方气泡带 `im-message__bubble--me`），自己发出的回复不再被标成 HR。
- **系统模板与未知会话不再误报「新回复」**：仅 `last_sender == "HR"` 才产生 `NEW_REPLY` 事件；Rust 与 Node 双端均原样保留 `ME / HR / SYSTEM / UNKNOWN`，不再把非己方一律折算为 HR。
- **对话气泡按真实发送方渲染**：己方显示「我」、对方显示「HR」、系统模板与未知显示「系统」，不再把系统消息画成 HR 气泡。
- **Rust 引擎熔断补写 `BREAKER_TRIPPED` 事件**（dedup_key `breaker:{platform}:{date}:{status}`），与 Node 侧对齐。

### Changed
- 智联同步切换会话后校验会话标题，避免极端卡顿时串读上一会话；单轮深查上限 25 条，避免大账号逼近脚本超时。

## [1.0.2] - 2026-12-04

### Fixed
- 修复窗口固定 1440×920 在 768p / 1080p 屏幕（尤其 125% 缩放、含任务栏）下超出可用区域、导致侧栏底部「环境自检 / 新手引导 / 检查更新 / 明暗切换」被任务栏遮挡点不到的问题：窗口尺寸改为按系统工作区自适应，侧栏在窗口变矮时可滚动且底部入口保持可见。
- 修复新手引导一弹出就被误跳过的问题：引导默认焦点落在页头的「跳过引导」按钮上，敲一下回车或空格即被标记为永久完成；现改为焦点落在标题上。

## [1.0.1] - 2026-12-04

### Added
- **跨平台 Ego Lite 新人引导与环境自检**：新手引导第 1 步与环境自检弹窗内置按系统分标签（Windows / macOS / Linux 及其他环境）的 Ego Lite 安装指引，提供直达 `lite.ego.app`、一键重新检测与折叠式自定义路径；未安装 Ego 也可一键进入离线模式继续体验。
- **安全外链打开接口**：新增 `POST /api/system/open-url`，严格仅放行合法 `https://` 链接，供桌面端在系统浏览器中打开官网与下载页。

### Changed
- 仓库更名为 `ShawnLi-code/OfferRouter`：默认更新源、设置项与旧库中的 `github_repo` 均自动迁移到新仓库名。
- 扩展 Windows / macOS / Linux 的 `ego-browser` 自动探测路径，并统一支持 `EGO_BROWSER_BIN` / `EGO_BROWSER_PATH` 环境变量。
- 独立官网已上线并由 GitHub Pages 托管：[shawnli-code.github.io/offerrouter-site](https://shawnli-code.github.io/offerrouter-site/)（源码仓库 [ShawnLi-code/offerrouter-site](https://github.com/ShawnLi-code/offerrouter-site)）。

### Fixed
- 修复 macOS 在环境自检中被误识别为 Windows 的问题。

## [1.0.0] - 2026-12-04

### Added
- **Pure Rust + Tauri 2 原生单文件引擎**：完整将 SQLite 存储、岗位匹配评分、企业风控评估、通勤测算、LLM 助聊、多平台状态归档与 Ego 调度重写为纯 Rust 后端，彻底移除运行期 Node.js 依赖与本地 HTTP 监听端口。
- **9 大职业赛道预设与 3 步冷启动向导**：新增通用、软件测试/AI评测、后端、前端、AI大模型/算法、产品、运营增长、UI/UX设计与完全自定义画像，零个人偏好硬编码。
- **3 档企业风控策略**：支持按需切换大众平衡模式（默认）、大厂/稳健优先模式与严背调避险模式。
- **无头自检与纯 Rust CLI 模式**：新增 `--self-test`、`--verify-db-smoke` 与 `--cli <health|precheck|dispatch>`，支持在无桌面环境的 Linux/Windows 命令行完成全链路验证与自动化脚本集成。
- **多平台同步台账基础架构**：统一纳入 Boss 直聘、智联招聘、51job、牛客网与 163 邮箱/ATS 状态归档与事件去重。

### Fixed
- 修复旧库迁移时 `migrate_single_account_v1` 误覆盖 `jobs.manual_track` 为推荐文案的问题，并对齐 `job_profile_key` 与 `job_profile_preset`。
- 修复纯 Rust 引擎未读取/回写 `resume-assets/meta.json` 导致图片简历元信息（源文件名、分辨率、更新时间、PDF 状态）缺失的问题。
- 修复后端状态筛选 `CONTACTED_ALL` 遗漏 `DELIVERED` 与 `PREPARED` 状态岗位的问题。
- 统一旧过渡脚本数据目录解析逻辑，优先收敛至系统本地应用数据目录（`OfferRouter/data`），杜绝多库分裂。
- 清理公开测试与脚本中的本机路径和示例耦合，确保开源仓库零个人隐私残留。

## [0.7.2] - 2026-11-24

### Fixed
- 修复 Windows 桌面端单实例跨桌面焦点劫持，并将窗口激活调度回主线程执行。

## [0.7.1] - 2026-11-24

### Fixed
- 修复单实例窗口聚焦与 WebView2 用户数据目录锁冲突 fallback，避免 `0x800700AA` 启动崩溃。

## [0.7.0] - 2026-11-24

### Added
- 全新 Boss 风格在线简历管理视图与弹窗编辑体验。
- 支持上传 PDF 简历自动渲染为高清图片简历，并在沟通打招呼时自动附带图片简历。

## [0.6.2] - 2026-11-23

### Fixed
- 优化流式抓岗断线恢复与长任务超时处理，完善巡检留存遥测统计。

## [0.6.1] - 2026-11-23

### Added
- 支持 Boss 原生筛选参数拼接与分段深度巡检。

## [0.6.0] - 2026-11-23

### Added
- 增量去重抓岗（跳过已入库职位）、防封号频控预算与企业口碑避坑探测。
