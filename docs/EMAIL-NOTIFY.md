# OfferRouter 邮件通知（独立模块说明）

日期：2026-12-24。范围：本仓库工作树新增的独立邮件通知模块；未修改 `api.rs` / `db.rs` / `auto_greet.rs` / `lib.rs` 等在途文件，未读取真实 `.env`、凭据、生产数据库或聊天。

## 1. 接入位置与隔离

- 新模块：`src-tauri/src/email_summary/notifier.rs`（独立状态库 `email_notify_state.db`，位于 OfferRouter data 目录，不改 `router.db` schema）。
- 最小接入：仅将 `src-tauri/src/email_summary.rs` 的既有 `trigger_after_sync` / `status_payload` 委托给新模块；复用 `api.rs` 已有两处桌面同步触发点与 `/api/email-summary/status`、`/api/state` 入口。
- 复用现有安全配置入口（环境变量结构见 `.env.example`）：`OFFERROUTER_SMTP_HOST`、`OFFERROUTER_SMTP_USER`、`OFFERROUTER_SMTP_PASS`、`OFFERROUTER_SMTP_TO`、`OFFERROUTER_SMTP_FROM`（可选 `OFFERROUTER_PYTHON`）。全部留空时静默不发送；授权码/收件地址由用户自行在本机输入，不写入仓库。
- 163 SMTP 示例（仅占位）：`HOST=smtp.163.com`、`USER/FROM=本人163邮箱`、`PASS=本人163客户端授权码`、`TO=已配置的 Gmail 地址`。发送器保持 SMTP_SSL 465 + 校验证书，不关闭证书校验。

## 2. 分类、合并与主题标识

| 类别 | 触发/分类 | 发送时机 | 主题必须包含的连续标识 |
|---|---|---|---|
| 面试/笔试邀请 | `INTERVIEW_INVITE` 或文本匹配面试/笔试/测评邀约 | 发现即通知 | `ORJobInvite7Q92` |
| HR 主动联系/询问意向 | 意向/简历/沟通/薪资/到岗等询问，或 HR 先发起的首条会话 | 发现即通知 | `ORJobContact7Q92` |
| 普通回复 | 其余 HR 回复（`NEW_REPLY` 等） | 每 30 分钟合并一封；同一 HR 连发合并 | `ORJobReply7Q92` |
| 异常 | `BREAKER_TRIPPED`、风控/验证/错误/失败/历史不完整等 | 去重后通知（同一签名同一本地日最多一次） | `ORJobReply7Q92` |
| 拒绝/不合适 + 投递统计 | 拒绝文本/状态 `REJECTED`/`NOT_INTERESTED` + 当日实际发送统计与累计漏斗 | 每晚合并一封（默认本地 21:30，可由 settings `email_daily_time` 设为 `HH:MM`） | `ORJobDaily7Q92` |

- 同一 HR/会话在同一轮事件中同时出现邀请与普通消息时，升级为邀请并合并消息数；已排队的普通回复若随后收到同 HR 邀请/主动联系，会被合并吸收，避免二次邮件；立即通知后 30 分钟内同 HR 的普通回复不再单独提醒。
- 已读回执、`UNREAD_INCREASED`、招呼成功事件/文案、自己发送（`ME`）的消息不发邮件。
- 完整聊天不进入邮件和状态库正文；邮件只含清洗、截断后的短摘要（最多 120 字）与公司/岗位/HR/平台，完整聊天仍只留本地 `router.db`。状态库只存去重键、短摘要与发件箱正文摘要。
- 状态库持久化 `seen`、`pending`、`outbox`、`hr_burst`；跨重启/跨同步轮次去重。发件采用 `PENDING -> SENDING -> SENT/FAILED` 原子认领，失败不会自动重发，避免模糊超时造成重复邮件。

## 3. 避免旧通道与历史轰炸

- 旧 `email_summary` 摘要发送逻辑不再由 `trigger_after_sync` 调用；新模块只处理激活后的新事件/新状态。
- 首次初始化记录 `sync_events` 最大 id 为水位线（若首次由带新事件的同步钩子触发，则水位线设在新事件之前）；历史事件不再发送。
- 初始化时把旧通道 `event_email_log` 中已处理的事件 id 标记为 legacy 并跳过；已有 `REJECTED` 岗位只作为历史基线，不进入当晚日报。
- 旧 `build_summary_email` 等辅助函数保留以兼容原有单元测试，但不在生产触发路径中执行。

## 4. 触发路径与限制

- 生产触发：`sync_boss_chats_once` / `/api/deliveries/sync-platforms` 在桌面模式下调用 `email_summary::trigger_after_sync`；`/api/state` 与 `/api/email-summary/status` 调用 `status_payload` 初始化水位并启动 60 秒周期调度线程。
- 周期线程每 60 秒检查：新 `sync_events` 水位、到期普通回复（30 分钟）、每晚日报时间、待发 outbox；发送在后台线程执行。
- 未配置 SMTP 时不做任何初始化/发送/调度线程启动。测试通过 `tick_with_sender` 注入发送器，离线验证真实模块行为，不触网、不启用调度线程。
- 限制：仅依赖现有 `sync_events` 与 `jobs`/`delivery_logs` 数据契约；若后续上游新增未写入 `sync_events` 的独立通知表，需要在该写入点主动调用 `trigger_after_sync` 或补适配。调度线程依赖应用进程保持运行；应用关闭期间到期批次在下次启动后由周期线程补发。SMTP 发送失败会记录 `FAILED` 与错误码，不自动重试，失败批次的待发项也不会跨日重排。日报发送失败后当晚不重发，待发项标记失败。
- `status_payload` 保留既有 `configured/last_status/last_error/updated_at/recent/event_types` 键；`recent` 仅含批次元数据与摘要，不含正文、凭据或收件地址。

## 5. 离线验证与回退

- 行为测试：`src-tauri/tests/email_notify_behavior.rs`（虚构公司/HR/摘要，临时 SQLite，注入假发送器）。
- 兼容静态/发送器检查：`tests/email-summary-offline.py`（假 `smtplib`/`ssl`，并校验新模块接线与主题标识）。
- 回退：删除新增 `src-tauri/src/email_summary/notifier.rs`、`src-tauri/tests/email_notify_behavior.rs`、`docs/EMAIL-NOTIFY.md`；从 `src-tauri/src/email_summary.rs` 移除 `pub mod notifier;` 并恢复 `status_payload`/`trigger_after_sync` 到上一版本实现（或通过 Git 检出对应提交）。无需回退数据库 schema（未改 `router.db`）。
