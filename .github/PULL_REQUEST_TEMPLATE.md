## 变更摘要

<!-- 简要说明本次 PR 解决了什么问题或新增了什么能力 -->

## 关联 Issue

Closes #

## 本地验证清单

- [ ] `node --check public/app.js` 通过
- [ ] `cargo test --manifest-path src-tauri/Cargo.toml` 全部通过
- [ ] `cargo run --manifest-path src-tauri/Cargo.toml -- --self-test` 通过
- [ ] 如涉及数据库迁移，已补充向下兼容测试且验证老库零数据丢失
- [ ] 已自查 diff：**零个人隐私、零本机硬编码路径、零真实 API Key / `router.db`**
