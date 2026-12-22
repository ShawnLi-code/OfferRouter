> Chinese version: [README.md](README.md)

> **AI integration** · Download the separate `OfferRouter-AI-*.tar.gz` for your platform from [Releases](https://github.com/ShawnLi-code/OfferRouter/releases/latest). Extract it and run `offerrouter list` for all 56 operations or `offerrouter mcp` for stdio. Set `OFFERROUTER_DATA_DIR` to an absolute directory. MCP exposes health by default. Enable individual tools with `OFFERROUTER_TOOLS=jobs,job,search`. Standard delivery and messaging require interactive confirmation. On Windows, the optional chat_batch tool can verify a scoped approval from the account owner’s chat. [Configuration examples](AI.md)

<div align="center">

<img src="assets/logo.png" width="96" alt="OfferRouter Logo" />

# OfferRouter

**Local-first desktop app for AI-assisted job screening, real company background checks and multi-platform application coordination**

Pure Rust + Tauri 2 native single-file engine · Zero Node.js dependency · Zero resident HTTP port · 100% local SQLite privacy storage

<p>
  <a href="https://github.com/ShawnLi-code/OfferRouter/releases"><img src="https://img.shields.io/github/v/release/ShawnLi-code/OfferRouter?include_prereleases&style=flat-square&color=0ea5e9&label=Release" alt="Latest Release" /></a>
  <img src="https://img.shields.io/badge/Core-Pure%20Rust%20%2B%20Tauri%202-f97316?style=flat-square" alt="Pure Rust + Tauri 2" />
  <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-22c55e?style=flat-square" alt="Cross Platform" />
  <img src="https://img.shields.io/badge/Privacy-Local%20SQLite%20%C2%B7%20Zero%20Upload-6366f1?style=flat-square" alt="Local First Privacy" />
  <a href="LICENSE"><img src="https://img.shields.io/github/license/ShawnLi-code/OfferRouter?style=flat-square&color=64748b" alt="MIT License" /></a>
</p>

<p>
  <a href="#quick-install-and-getting-started">Quick download</a> •
  <a href="#core-features">Core features</a> •
  <a href="#ui-preview">UI preview</a> •
  <a href="#local-privacy-and-architecture">Local privacy architecture</a> •
  <a href="#multi-platform-support-and-roadmap">Platform roadmap</a> •
  <a href="#developer-build-from-source-and-headless-cli">Source build &amp; CLI</a> •
  <a href="https://shawnli-code.github.io/offerrouter-site/">Official website</a> •
  <a href="CHANGELOG.md">Changelog</a>
</p>

</div>

---

## Why OfferRouter?

Manually screening jobs on recruiting platforms usually means a lot of repetitive work: paging through dozens of JDs just to filter out outsourced / bootcamp / all-talk jobs, rewriting your greeting message for every company, and after you apply, jumping back and forth between platforms to dig through chat logs and email replies.

**OfferRouter** folds job screening, real company background checks, pure-model matching, humanized outreach and multi-platform application ledgers into a single **~6–15MB pure Rust native desktop workbench**, so you can spend your time on the opportunities actually worth talking about:

| Comparison dimension | Browsing job apps by hand | Typical browser extensions / cloud tools | **OfferRouter v1.1 (Pure Rust + Tauri 2)** |
| --- | --- | --- | --- |
| **Runtime model & footprint** | Fully manual, repetitive paging | Depends on a browser extension or a Node/Python runtime | **Single-file native app (~6–15MB), zero Node dependency, zero local port** |
| **Job screening & matching** | Reading JDs by eye, easy to miss implicit requirements | Simple keyword matching | **9 career tracks + pure-model fixed-rubric semantic scoring + flexible commute (transit / bike / drive)** |
| **Real company background checks** | You only find out after applying: outsourced, one-day-off, red flags | None, or blocklists only | **Three-source public-evidence aggregation + AI five-dimension structured background-check card (explicitly marked unknown when there is no evidence) + 7-day cache** |
| **Account anti-ban protection** | — | High-frequency hard scraping easily triggers bans | **Persistent `ego-browser` sessions, low-frequency humanized pacing, automatic `handOff` on sliders + same-day circuit breaker** |
| **Data & resume privacy** | Retained on the platform side | Resumes and chat logs uploaded to the cloud | **100% local SQLite storage; resumes and API keys are never uploaded to third-party servers** |
| **Extensibility & automation** | None | UI clicking only | **Built-in headless `--self-test` and `--cli` modes for server-side verification and script integration** |

---

## UI Preview

> All screenshots below are rendered with fictional sample data (they contain no real candidate information and no real application records).

<div align="center">
  <img src="assets/screenshots/offerrouter-workspace-dark.png" alt="OfferRouter Obsidian main workspace preview" width="96%" />
  <p><sub>OfferRouter v1.1 main workspace (Obsidian × Champagne default theme): deep obsidian steps that match the swift logo, 1px hairline layering, a vector swift watermark and a three-state theme switcher in the left rail, AI deep matching and structured company background checks on the right</sub></p>
</div>

<details>
<summary>☀️ Click to expand the Warm Platinum light mode preview (Warm Platinum Light Mode)</summary>
<div align="center">
  <img src="assets/screenshots/offerrouter-workspace-light.png" alt="OfferRouter Warm Platinum light workspace preview" width="96%" />
</div>
</details>

---

## Core Features

### 1. Zero personal-preference lock-in · 9 career tracks and a 3-step cold-start wizard
- On first launch you are dropped straight into a **3-step onboarding wizard**, with no hand-written config file:
  - **9 built-in career track presets**: `General / any track`, `QA / AI app testing`, `Backend / server-side`, `Frontend / full-stack / client`, `AI / LLM / algorithm / Agent`, `Product / AI product`, `Ops / growth / marketing`, `UI / UX / visual design`, `Custom track (resume + keyword driven)`.
  - Freely configure expected cities, minimum salary threshold, ideal salary highlight range, years-of-experience buckets and custom topic tags (Smart Views); leave a field blank for no limit.
- **5-dimension resume matching score** (core skills, experience match, salary fit, industry context, hard requirements) with graded advice: `Recommended to talk / Good match / Weak match`.

### 2. Three-source real company background check + 2 background-check profiles
- **General background check (recommended by default)**: aggregates three sources of public evidence online — "business registration & insured headcount / core business, profitability & funding / weekends-off, benefits & reputation" — and distills them into a 5-dimension structured company background check card via the LLM (explicitly marked unknown when there is no public evidence, never fabricated), highlighting on-site outsourcing, training loans / paid bootcamps, abnormal insured headcount and negative workplace sentiment; big tech, listed companies and HRBP are only tagged neutrally.
- **Big-tech / stability-first mode**: prioritizes listed companies and mid-to-large in-house teams with regular funding, and highlights micro/small companies without funding as well as outsourcing risk.
- Built-in **7-day local cache per company**, **company blocklist and legal-entity name normalization** (auto-detects group / branch shell companies) and **duplicate-application protection**, plus one-click direct verification links to AiQicha / Tianyancha / QCC / Maimai / Zhihu.

### 3. Ego engine driven · low-frequency humanized anti-ban and environment self-check
- Reuses the local `ego-browser` (Ego Lite) persisted login state, with a built-in serial task queue and interactive pre-emption scheduler per account.
- Automatically `handOff`s to a human when a slider, captcha or expired login is detected, and triggers **same-day automatic circuit breaker protection**, avoiding wasted quota or account damage.
- One-click opening of job JDs in the local Chrome, saving resources and lowering platform fingerprinting risk.

### 4. AI chat assist across all industries + high-resolution image resumes + multi-platform ledger
- **8+ LLM API presets**: DeepSeek, SiliconFlow, Zhipu BigModel, Alibaba DashScope, Moonshot Kimi, OpenAI, local Ollama models and custom OpenAI-compatible endpoints, ready out of the box; **the local rule engine and 3 reply templates work offline even without an API key**.
- **Online resume management and high-resolution image resumes**: upload a PDF resume and it is auto-converted into a high-resolution long image, or send text + image resume with one click in the Boss chat window.
- **Unified application funnel and communication ledger**: track greetings, HR replies, unread reminders and interview progress in one place, with multi-platform application status aggregated.

---

## Local Privacy and Architecture

OfferRouter sticks to the **Local-First** architecture principle: all job pools, company background check caches, personal resumes, chat snapshots and LLM API keys are stored only in your local SQLite database, and the front end talks to the Rust back end purely through **in-process Tauri 2 IPC**, with no local HTTP listening port ever opened.

```mermaid
flowchart LR
    UI["Tauri 2 Native WebView<br/>(HTML / CSS / Vanilla JS)"]
    IPC["Tauri IPC<br/>api_dispatch · zero local HTTP port"]
    RUST["Pure Rust Engine<br/>semantic matching · company background check · flexible commute · multi-platform archiving"]
    DB[("Local SQLite (WAL)<br/>router.db + resume-assets/")]
    EGO["Local ego-browser (Ego Lite)<br/>persisted login state · humanized anti-ban"]
    LLM["Optional LLM API<br/>(user-supplied key / local Ollama)"]

    UI <--> IPC <--> RUST
    RUST <--> DB
    RUST <--> EGO
    RUST -. only called when you trigger AI chat assist / evaluation .-> LLM
```

**Default local data directory**:
- **Windows**: `%LOCALAPPDATA%\OfferRouter\data\`
- **macOS**: `~/Library/Application Support/OfferRouter/data/`
- **Linux**: `${XDG_DATA_HOME:-~/.local/share}/OfferRouter/data/`
- A custom data directory can be set through the `OFFERROUTER_DATA_DIR` environment variable.

---

## Quick Install and Getting Started

### Option 1: Download the cross-platform native installer (recommended)

Head to [GitHub Releases](https://github.com/ShawnLi-code/OfferRouter/releases) and download the build for your system (no Node.js or any runtime required):

| Operating system | Recommended artifact | Notes |
| --- | --- | --- |
| **Windows (x64)** | `OfferRouter_*_x64-setup.exe` / `*.msi` / `OfferRouter-portable-x64.exe` | Standard installer or single-file portable run |
| **macOS (Apple Silicon)** | `OfferRouter_*_aarch64.dmg` | For M1 / M2 / M3 / M4 |
| **macOS (Intel)** | `OfferRouter_*_x64.dmg` | For Intel Macs |
| **Linux (x64)** | `OfferRouter_*.AppImage` / `*.deb` / `OfferRouter-linux-x64` | Distro-agnostic AppImage or Debian/Ubuntu package |

<details>
<summary>🛠️ Installation and first-run troubleshooting</summary>

1. **macOS reports "cannot verify developer / the app is damaged"**:
   after dragging the app into Applications, remove the quarantine attribute once in a terminal:
   ```bash
   xattr -cr /Applications/OfferRouter.app
   ```
2. **The Linux AppImage does not start on double-click**:
   grant the executable bit, then run it:
   ```bash
   chmod +x OfferRouter*.AppImage && ./OfferRouter*.AppImage
   ```
3. **Job scraping / auto outreach reports that the Ego browser was not found**:
   - **Windows / macOS**: download and install **Ego Lite** from the official site [lite.ego.app](https://lite.ego.app/), open it once and complete the first-run onboarding (this registers the `ego-browser` command), then log into the target recruiting platforms; back in OfferRouter, click **"Environment self-check → Re-check"** in the bottom-left corner — once it turns green you are ready, no restart needed.
   - **Linux / other environments**: the official Ego Lite installer currently targets Windows and macOS; if you have a custom `ego-browser` path on Linux you can enter it under "Onboarding / Environment self-check / Preferences" or set the `EGO_BROWSER_BIN` environment variable. **Even without installing Ego**, you can still fully use manual JD import, 9-track matching, real company background checks, resume management, AI chat assist and the `--self-test` / `--cli` headless modes inside OfferRouter.

</details>

---

## Multi-Platform Support and Roadmap

| Platform / capability | Current status | Notes |
| --- | :---: | --- |
| **Boss Zhipin** | ✅ Official support | Job patrol scraping, single-pass pure-model deep matching, three-source real company background check, single/batch humanized greetings, image resume sending, scheduled reply sync and AI chat assist |
| **Zhaopin** | 🧪 Sync ledger (Beta) | Syncs historical applications and HR reply status into the unified funnel through an Ego session; the full screening / application loop is under development |
| **51job** | 🧪 Sync ledger (Beta) | Application progress and resume-view status sync; job scraping and screening loop planned |
| **Nowcoder** | 🧪 Sync ledger (Beta) | Campus / social recruiting application and written-interview / interview status sync; targeted filtering to follow |
| **163 Mail / ATS tracking** | 🧪 Sync ledger (Beta) | Auto-detects recruiting replies and interview invitation emails and links them to the company and job records |
| **Rust headless CLI automation** | ✅ New in v1.0 | `--self-test`, `--cli health / precheck / dispatch` for GUI-less inspection and local script orchestration |
| **Liepin / Lagou / generic IMAP mail** | 🗺️ Roadmap | Built with the community as needed — feel free to open a [Feature Request](https://github.com/ShawnLi-code/OfferRouter/issues/new/choose) |
| **Standalone product website** | ✅ Live | [shawnli-code.github.io/offerrouter-site](https://shawnli-code.github.io/offerrouter-site/) (purely static, hosted on GitHub Pages, source at [offerrouter-site](https://github.com/ShawnLi-code/offerrouter-site)) |

---

## Developer Build from Source and Headless CLI

### 1. Prerequisites
- **Rust**: stable toolchain (`rustup`)
- **Node.js**: `>= 20` (only needed for the Tauri CLI at packaging time and front-end syntax checks; zero Node dependency at runtime)
- **Extra dependencies for Linux desktop builds (Ubuntu / Debian)**:
  ```bash
  sudo apt-get update
  sudo apt-get install -y build-essential pkg-config libssl-dev \
    libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf
  ```

### 2. Tests and headless CLI verification (pure command-line server)
```bash
# Front-end syntax check
node --check public/app.js

# Run all Rust unit tests + integration tests (isolated temporary SQLite database)
cargo test --manifest-path src-tauri/Cargo.toml

# Headless end-to-end self-test (0 HTTP ports / 0 GUI dependencies, exit code 0 means pass)
cargo run --manifest-path src-tauri/Cargo.toml -- --self-test

# Headless CLI interface (usable for scheduled prechecks or script integration)
cargo run --manifest-path src-tauri/Cargo.toml -- --cli health
cargo run --manifest-path src-tauri/Cargo.toml -- --cli precheck --platforms boss,zhaopin,job51,nowcoder,email163
```

### 3. Local development and cross-platform packaging
```bash
npm install

# Launch the desktop window in local dev mode
npm run desktop:dev

# Package native artifacts for the current platform
npx tauri build                          # Windows / macOS
npx tauri build --bundles deb,appimage   # Linux
```

---

## Contributing and Security

- For the contribution flow, test gates and privacy rules, please read [CONTRIBUTING.md](CONTRIBUTING.md).
- For local data protection and the vulnerability reporting channel, please read [SECURITY.md](SECURITY.md).
- Found a bug, or want support for a new recruiting platform? Feel free to open a [GitHub Issue](https://github.com/ShawnLi-code/OfferRouter/issues/new/choose) directly.

## Disclaimer and License

- This project is only intended for personal job-search information organization, job analysis, company risk alerts and communication assistance; please keep scraping and outreach frequency reasonable, and strictly follow each recruiting platform's terms of use and applicable laws.
- This project is open source under the [MIT License](LICENSE).
