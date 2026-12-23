# Windows 本机发布操作

正式发布 Windows 版本只在本机打包，不使用云编译。脚本仅操作 Windows 本机与 GitHub Release，不安装桌面程序，也不调用任何真实招聘平台。

## 前置

- Windows + PowerShell 7（`pwsh`），Rust stable（目标 `x86_64-pc-windows-msvc`）、Node.js 24 / npm、`tar`。
- 正式模式的产物目录之外没有未提交改动；仓库版本 `package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml` 一致，且 HEAD 正好指向 `v<version>` tag。
- 发布前已登录 GitHub：`gh auth login`，或进程环境已有 `GH_TOKEN` / `GITHUB_TOKEN`。脚本只把现有凭据用于 `gh` / manifest 子进程，不打印、不落盘。

## 日常（默认，不上传、不安装）

```powershell
pwsh -File scripts/windows-release.ps1
pwsh -File scripts/windows-release.ps1 -RunTests   # 可选：追加现有测试
```

默认执行本机 `cargo build --locked --manifest-path src-tauri/Cargo.toml`（debug、增量）。日常模式不要求干净工作区，不打包、不上传、不安装依赖。

## 正式打包（-Mode Package，不上传）

```powershell
pwsh -File scripts/windows-release.ps1 -Mode Package
```

- 门槛：工作区干净、版本与 `v<version>` tag 指向 HEAD、锁文件存在；执行 `npm ci` 与 Node/前端语法/Rust（含 AI 示例）测试，且 `--locked` 构建。
- 本机执行 `npm run desktop:build -- --target x86_64-pc-windows-msvc --bundles nsis,msi`，保留现有签名配置与环境变量（不绕过签名、不覆盖配置、不记录签名值）；另构建 release 版 `offerrouter.exe`，运行 `scripts/test-ai.mjs` 后打成 `OfferRouter-AI-x86_64-pc-windows-msvc.tar.gz`。
- 默认输出独立目录 `dist/windows-release/v<version>/`，内含四件完整包（NSIS `*-setup.exe`、MSI `*.msi`、`OfferRouter-portable-x64.exe`、AI tar）及本机元数据 `.windows-release.json`。不上传、不发布。

## 正式发布（-Mode Publish）

```powershell
pwsh -File scripts/windows-release.ps1 -Mode Publish
```

1. 与 Package 相同门槛和测试；若输出目录已有同一干净 tag/commit、哈希校验通过的本机产物，则直接复用（否则重新本机打包）。
2. 检查远程 `origin` 的该 tag 已推送且指向同一提交，并检查该 tag 对应的远程 `release.yml` 运行中 `test` job 全部通过。
3. 首发且无 Release 时先创建 draft；只上传缺失的四件本机产物，**从不强制覆盖已有资产**。远程同名资产会核对大小与 SHA-256：一致则跳过，不一致则中止。四件齐全并复核后才把 draft 发布为正式 Release。
4. 使用现有凭据调用：

```powershell
node scripts/release-manifest.mjs refresh --tag <tag> --repo <owner/repo> --platform windows
```

## 重试与边界

- 上传中断或 draft 未发布：重新运行 `-Mode Publish`，复用同版本本机产物，只补缺失资产后发布。
- Release 已发布但 manifest 刷新失败：重新运行 `-Mode Publish`，跳过已一致的四件资产并重试 manifest。
- 已发布 Release 存在同名但内容不同的资产时脚本拒绝覆盖；不要手工强制覆盖，应使用正确版本产物或升级版本号。
- 本脚本不修改云端 workflow；正式 Windows 发布必须在本机执行上述 Publish 步骤。
