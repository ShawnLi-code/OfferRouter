# 安全与隐私政策 (Security Policy)

## 本地优先隐私原则

OfferRouter 是一款 **Local-First（本地优先）** 的桌面软件：

- **零云端数据收集**：你的简历、岗位池、企业背调缓存、黑名单、沟通记录以及 LLM API Key 均仅保存在本机 SQLite 数据库中，项目本身不设任何后端采集或遥测服务器。
- **零常驻 HTTP 监听端口**：v1.0.0 起桌面端采用纯 Rust + Tauri 2 进程内 IPC 通信，默认不监听任何本地 TCP/HTTP 端口，降低本机跨站或本地端口暴露风险。
- **外部网络请求透明可控**：仅在你主动触发“联网企业口碑补查”、“AI 助聊/评估（使用你自配的 LLM 接口）”或“检查 GitHub Release 更新”时发起必要请求。

## 个人数据安全建议

- 请勿将本地 `data/router.db`、`resume-assets/` 或包含真实 API Key 的配置提交到任何公开代码仓库。
- 在升级或更换大版本前，建议先备份本地数据目录（Windows 默认位于 `%LOCALAPPDATA%\OfferRouter\data\`）。

## 漏洞反馈方式

如果你发现了安全漏洞（如本地命令注入、路径穿越、敏感信息意外泄露、跨站脚本等）：

1. **请勿**直接在公开 Issue 中披露可被直接利用的细节。
2. 请优先通过本仓库的 [GitHub Security Advisories](https://github.com/ShawnLi-code/boss-ai-router/security/advisories/new) 私密上报；如暂不可用，可先提一个不含利用细节的 Issue 请求私下联系。
3. 请尽量附上影响版本、复现步骤与潜在影响范围，我们会在确认后尽快评估并发布修复版本。
