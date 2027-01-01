<p align="center">
  <img src="./plugin/assets/logo.png" alt="Model Scheduler" width="96" height="96" />
</p>

<h1 align="center">Model Scheduler</h1>

<p align="center">
  One visual console to combine your built-in quotas, API providers, and official coding CLIs — with smart routing, automatic failover, multi-model acceleration, and an optional Google Colab workbench.
</p>

<p align="center">
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="./docs/GUIDE.md"><strong>📖 Feature &amp; Configuration Guide</strong></a>
  &nbsp;·&nbsp;
  <a href="./docs/TEMPLATES.md"><strong>🧩 Preset &amp; Template Library</strong></a>
  &nbsp;·&nbsp;
  <a href="#installation">Installation</a>
  &nbsp;·&nbsp;
  <a href="#quick-start">Quick Start</a>
</p>

---

## What Is Model Scheduler?

**Model Scheduler** is a local multi-model scheduling plugin for **Google Antigravity**<!-- GITHUB-DSH-ONLY-START -->, **DeepSeek Harness**<!-- GITHUB-DSH-ONLY-END --><!-- GITHUB-ONLY-START -->, **OpenCode**, **OpenAI Codex**, **Pi Coding Agent**, and **Hermes Agent**<!-- GITHUB-ONLY-END -->. Instead of relying on a single model for every step, it connects your built-in account quotas, pay-as-you-go API keys, and official coding CLIs (Antigravity, Codex, OpenCode, DeepSeek, Pi) into one priority queue and visual console.

<p align="center">
  <img src="./docs/images/console-routing-en.png" alt="Model Scheduler Console — Google Antigravity" width="100%" />
</p>

## Problems It Solves

- **Never get blocked by quotas or outages**: Monitor remaining quotas and balances in one place. When a model hits its limit, slows down, or goes offline, Model Scheduler automatically switches to the next backup model—even handing off in-progress code changes cleanly.
- **Use the right model for the right job**: Save flagship models for architecture and final review, while assigning faster, cost-effective models to detailed planning or hands-on coding.
- **Speed up complex tasks**: Split independent parts across multiple models in parallel, race them for the fastest answer, or compare multiple plans to combine the best ideas.
- **Manage everything visually**: Add providers from 33 built-in presets (or custom endpoints), reorder model priority by drag-and-drop, automatically verify balances and models after adding API keys, and install or upgrade official CLIs—without hand-editing config files.

## Key Highlights

Start in the dedicated **Quotas** and **Routing** tabs to monitor balances and orchestrate your multi-model workflow cleanly:

1. **Live Quotas & Adaptive API Provider Balances (`Quotas` Tab)**
   Check remaining quotas and balances for Antigravity, OpenAI Codex, OpenCode Go, DeepSeek Harness, DeepSeek, OpenAI, Kimi, MiniMax, and optional Google Colab in one place—unauthenticated cards stay cleanly hidden until signed in. Drag cards to reorder them, and manage dozens of pay-as-you-go endpoints comfortably inside the rule-driven **API Provider Balances** grid (automatic column balancing, `+N` group folding, instant low-balance filter & search, 2D drag reorder, and a `?` rules tip).

<p align="center">
  <img src="./docs/images/console-quotas-en.png" alt="Model Scheduler Quotas Dashboard — Live Quotas & Adaptive API Provider Balances" width="100%" />
</p>

2. **Detail Planning & Implementation Queues (`Routing` Tab — 4 Scheduling Modes)**
   Assign the best model to each job: first produce a clear plan in a **read-only** environment without touching code, then let your implementation queue apply edits and run checks before your main agent reviews the result. Switch modes anytime:
   - **Failover**: Runs slot `#1` first and automatically falls back to `#2` and `#3` on rate limits or errors—best for everyday reliability and cost control.
   - **Parallel**: Splits independent parts across multiple providers simultaneously to finish large tasks faster.
   - **Race**: Sends the same planning task to multiple models and picks the fastest valid answer.
   - **Ensemble**: Gathers 2–4 plans from different models so your main agent can compare facts and combine the strongest ideas.
3. **Scenario Presets & Stage Prompts (On-Demand, Zero Cross-Talk)**
   Different tasks need different working styles—stuffing bug-fixing, game dev, and plugin rules into one global prompt gets noisy fast. Now you can keep multiple isolated presets (**empty by default, zero clutter**):
   - **Keyword or Intent Matching**: Define triggers like `debug`, `game dev`, or `plugin dev` with a short description. Each task loads **only the single preset that matches**, keeping unrelated rules out of the way.
   - **Smooth Automatic Fallback**: Optionally attach preferred modes or models to a preset. If an imported preset lists a model you haven't set up—or one hits a limit—Model Scheduler automatically falls back to your active global queue without failing.
   - **AI-Assisted Setup & One-Click Calibration**: Click **Copy AI Template** to have AI build ready-to-import presets for your exact active models; later, when you switch models, click **Calibrate** to automatically repair and save preset parameters (and **Copy AI Calibrate Prompt** stays in the preset editor if you want AI to revise prompt prose).
   - **Want ready-made examples?** Copy the [6-Preset Core Starter Pack](./docs/TEMPLATES.md#21-one-click-import-6-preset-core-starter-pack-recommended) from the template library and import in seconds.

<p align="center">
  <img src="./docs/images/console-scenario-presets-en.png" alt="Scenario Presets & Stage Prompts — Isolated On-Demand Presets & Compatibility Checks" width="100%" />
</p>

4. **Failover Protection & Seamless Handoff**
   Tune quota reserve thresholds, rate-limit and timeout cooldowns, max provider switches, and per-provider key retries. Even if a provider fails mid-edit, in-progress changes hand off cleanly to the next backup model.
5. **Token Usage Statistics (`Stats` Tab — 8 Time Windows, Session Drill-Down & Range Cleanup)**
   Track input, output, cache-read, and reasoning token usage across **5m / 15m / 1h / 6h / 12h / 1d / 1M / 1Y** windows with stacked trend charts, provider/model breakdowns, and per-session (`conversationId`) task drill-downs (counting all actual tokens consumed, including retries and failed attempts). Preview and clear local stats by preset or custom date range anytime; non-Antigravity platforms support filtering by **All / Workflow / Chat**, while Antigravity strictly tracks plugin-routed workflow tasks with a clear compliance notice.

<p align="center">
  <img src="./docs/images/console-stats-en.png" alt="Token Usage Statistics — Multi-Window Trends, Model Breakdown & Session Drill-Down" width="100%" />
</p>

### All-in-One Visual Console

- **33 Provider Presets & 3-Column Model Picker**: Add major global and regional providers or coding plans (such as DeepSeek, OpenAI, Kimi, MiniMax, multi-group relays, or custom endpoints); adding an API key automatically checks balance and syncs models; pick models easily in a clean 3-column equal-height grid with live search plus **Select All / Clear Selected** buttons.

<p align="center">
  <img src="./docs/images/console-providers-en.png" alt="Providers & Models — 33 Presets, 3-Column Model Grid & Bulk Selection" width="100%" />
</p>

- **1-Click CLI Setup, Run Traces & Secret-Free Backups**: Detect, install, and upgrade official coding CLIs on macOS, Windows, and Linux; inspect matched scenario presets, model switch chains, and token usage in **Traces & Diagnostics**; export backups without API keys (language stays local); and update directly from GitHub inside the console.
- **6 Languages & Natural Workflow Fit**: Choose **Sync App Language** (defaulting to English for other languages) or pick Chinese, English, Japanese, Korean, Russian, or Latin. Trigger on demand with **`Model Scheduler`**—or enable **Global Takeover** in **Triggers**—while automatically yielding to Antigravity's native **Orchestrator** mode by default.
- **Shared Across Surfaces**: Configure once and share seamlessly across Antigravity App, CLI, and IDE. The visual console opens in the **Antigravity App** (desktop), while CLI and IDE share the same saved configuration to run scheduling (local-only; not supported in Remote Agents).

<!-- GITHUB-DSH-ONLY-START -->
## DeepSeek Harness Edition

Model Scheduler also provides a native plugin for **DeepSeek Harness**, bringing the same visual routing console, quota dashboard, and optional Google Colab workbench directly inside DeepSeek Harness.

<p align="center">
  <img src="./docs/images/console-dsh-routing-en.png" alt="Model Scheduler Console — DeepSeek Harness" width="100%" />
</p>

- **Two Native Entry Points**: Open the full-page console from the DeepSeek Harness left sidebar, or keep a companion panel docked/floating in the session right sidebar—plus a quick launch button on the plugin details page.
- **Independent Dual Switches (Also on OpenCode, Codex, Pi & Hermes)**: Toggle **Detail Planning & Implementation** (4-step multi-model workflow) and **Connect to Main Chat Model** (direct failover queue exposing **Auto Failover** and your configured third-party models directly in the chat model picker) independently—use either one alone, or turn both on together. Automatically yields when a DeepSeek Harness native **Agent Teams** session is active, while keeping direct model calls concurrency-safe across teammates.
- **Built-In Account Balance & Seamless Sync**: Displays your signed-in DeepSeek Harness account and CNY/USD wallet balances at the top (falling back cleanly to your global DeepSeek API key), with in-app SHA-256-verified updates and copyable `dsh plugin` fallback commands.
- **Shared Across All DSH Surfaces**: One local configuration is shared across DeepSeek Harness Desktop, Web, and Headless CLI.

<!-- GITHUB-DSH-ONLY-END -->
## Google Colab Workbench (Optional)

Need cloud GPU or TPU power for heavy creative or compute work? Enable the optional **Colab** tab in **CLI Tools** whenever you need it—it stays hidden by default so your workspace stays clean.

<p align="center">
  <img src="./docs/images/console-colab-en.png" alt="Google Colab Workbench — Runtimes & Exec" width="100%" />
</p>

- **Tiered Quick Presets for Image & Video Creation**: Set up dedicated tiers for every stage of your creative workflow—use a fast, economical GPU for quick image drafts (L1 Draft), step up for high-resolution image polishing (L2 HD) and video storyboard previews (L3 Storyboard), and reserve flagship GPUs for final video rendering (L4 Flagship). Just say the matching phrase in chat to launch the right hardware tier automatically—saving compute balance on drafts while delivering top quality for finals.
- **Reusable Cloud Environments, Auto-Fallback & AI-Assisted Setup**: Each preset can reuse an existing cloud environment so large models stay cached and ready, and automatically fall back to backup GPU tiers during peak hours with configurable retry limits. Click **Copy AI Template** to have AI generate a ready-to-import preset for you, or export and share setups with built-in duplicate-phrase checks.
- **Direct Save to Google Drive (Zero Local Bandwidth)**: Send generated images, videos, and large outputs straight from Colab to your Google Drive without using your local internet bandwidth. You can connect a **separate Google account** for Drive (independent of your Colab billing account), and the console refreshes authorization status automatically.
- **Live Balance Tracking & Safety Guards**: Check remaining compute units, hourly burn rate, and active cloud sessions—along with each session's runtime duration and estimated compute units consumed—at a glance with automatic sign-in/sign-out sync. Turn on low-balance alerts, idle warnings, or auto-stop timers—and let Model Scheduler scan for unsaved outputs and cached large models before shutting down so nothing important is lost by accident.

<p align="center">
  <img src="./docs/images/console-colab-presets-en.png" alt="Google Colab Workbench — Tiered Image & Video Quick Presets" width="100%" />
</p>

## Installation

### For Google Antigravity

**Requirements:** Node.js `>= 20.0.0`, Google Antigravity (desktop App for the visual console; CLI and IDE share the same configuration).

**Option A: One-Line Verified Installer (Recommended)**

macOS / Linux:

```bash
curl -fsSL https://raw.githubusercontent.com/EncoTime/Model_Scheduler/main/scripts/install.sh | bash -s -- --platform agy
```

Windows (PowerShell):

```powershell
& ([scriptblock]::Create((Invoke-RestMethod "https://raw.githubusercontent.com/EncoTime/Model_Scheduler/main/scripts/install.ps1"))) -Platform agy
```

**Option B: Manual Release Download**

1. Download `model-scheduler-plugin.zip` from [GitHub Releases](https://github.com/EncoTime/Model_Scheduler/releases).
2. Extract it into your local Antigravity plugins folder:
   - **macOS / Linux**: `~/.gemini/config/plugins/model-scheduler/`
   - **Windows**: `%USERPROFILE%\.gemini\config\plugins\model-scheduler\`

**Option C: Build from Source**

```bash
git clone https://github.com/EncoTime/Model_Scheduler.git
cd Model_Scheduler
npm install
npm run deploy
```

> **Tip**: Always install the prebuilt `.zip` from Releases (Option A/B) or build locally (Option C), rather than passing the raw repository URL directly to `agy plugin install`. After installing, open **Plugins → Installed** in Antigravity and make sure **Model Scheduler** is enabled.

<!-- GITHUB-DSH-ONLY-START -->
### For DeepSeek Harness

**Requirements:** Node.js `>= 24.0.0`, DeepSeek Harness `>= 0.4.0-rc.1`.

**Option A: One-Line Verified Installer (Recommended)**

macOS / Linux (add `--profile desktop` for the desktop app):

```bash
curl -fsSL https://raw.githubusercontent.com/EncoTime/Model_Scheduler/main/scripts/install.sh | bash -s -- --platform dsh
```

Windows (PowerShell, add `-Profile desktop` for the desktop app):

```powershell
& ([scriptblock]::Create((Invoke-RestMethod "https://raw.githubusercontent.com/EncoTime/Model_Scheduler/main/scripts/install.ps1"))) -Platform dsh
```

**Option B: Install from Release Tarball**

Download `dsh-model-scheduler-3.7.0.tgz` from [GitHub Releases](https://github.com/EncoTime/Model_Scheduler/releases), then run:

```bash
dsh plugin --profile web add ./dsh-model-scheduler-3.7.0.tgz
```

Use `--profile desktop` if you are installing into the DeepSeek Harness desktop app.

**Option C: Custom Plugin Index (Discover Page)**

In DeepSeek Harness, open **Plugins → Experimental → Custom Plugin Index**, then add this index URL under **Discover → Add Index Source**:

```text
https://raw.githubusercontent.com/EncoTime/Model_Scheduler/main/adapters/dsh/market/index.json
```

**Option D: Build from Source**

```bash
git clone https://github.com/EncoTime/Model_Scheduler.git
cd Model_Scheduler
npm install
npm run pack:dsh
dsh plugin --profile web add ./dist/dsh-model-scheduler-3.7.0.tgz
```

<!-- GITHUB-DSH-ONLY-END -->
<!-- GITHUB-ONLY-START -->
### For OpenCode

**Requirements:** Node.js `>= 20.0.0`, OpenCode v2 (`>= 2.0.0`).

macOS / Linux:

```bash
curl -fsSL https://raw.githubusercontent.com/EncoTime/Model_Scheduler/main/scripts/install.sh | bash -s -- --platform opencode
```

Windows (PowerShell):

```powershell
& ([scriptblock]::Create((Invoke-RestMethod "https://raw.githubusercontent.com/EncoTime/Model_Scheduler/main/scripts/install.ps1"))) -Platform opencode
```

Then add the printed folder path to your `opencode.jsonc` `plugins` list, and run `/ms` in OpenCode (or click **Model Scheduler** in OpenCode Desktop).

### For OpenAI Codex

**Requirements:** Node.js `>= 20.0.0`, OpenAI Codex CLI (`codex`) or ChatGPT Desktop app.

macOS / Linux:

```bash
curl -fsSL https://raw.githubusercontent.com/EncoTime/Model_Scheduler/main/scripts/install.sh | bash -s -- --platform codex
```

Windows (PowerShell):

```powershell
& ([scriptblock]::Create((Invoke-RestMethod "https://raw.githubusercontent.com/EncoTime/Model_Scheduler/main/scripts/install.ps1"))) -Platform codex
```

Alternatively, download `codex-model-scheduler-3.7.0.zip` from [GitHub Releases](https://github.com/EncoTime/Model_Scheduler/releases), unzip it, and add the extracted folder via `codex plugin marketplace add <unzipped-folder>`.

### For Pi Coding Agent

**Requirements:** Node.js `>= 22.19.0`, Pi Coding Agent (`pi`).

**Option A: Direct Install via Pi CLI (Recommended)**

```bash
pi install git:github.com/EncoTime/Model_Scheduler@dist/pi
```

**Option B: One-Line Verified Installer**

macOS / Linux:

```bash
curl -fsSL https://raw.githubusercontent.com/EncoTime/Model_Scheduler/main/scripts/install.sh | bash -s -- --platform pi
```

Windows (PowerShell):

```powershell
& ([scriptblock]::Create((Invoke-RestMethod "https://raw.githubusercontent.com/EncoTime/Model_Scheduler/main/scripts/install.ps1"))) -Platform pi
```

Alternatively, download `pi-model-scheduler-3.7.0.tgz` from [GitHub Releases](https://github.com/EncoTime/Model_Scheduler/releases), extract it to a permanent folder, and run `pi install <folder>`. Run `/ms` in Pi to open the visual console, check routing status, or switch modes.

### For Hermes Agent

**Requirements:** Node.js `>= 20.0.0`, Python `>= 3.9`, Hermes Agent (`>= 1.1.0`).

**Option A: One-Line Verified Installer (Recommended)**

macOS / Linux:

```bash
curl -fsSL https://raw.githubusercontent.com/EncoTime/Model_Scheduler/main/scripts/install.sh | bash -s -- --platform hermes
```

Windows (PowerShell):

```powershell
& ([scriptblock]::Create((Invoke-RestMethod "https://raw.githubusercontent.com/EncoTime/Model_Scheduler/main/scripts/install.ps1"))) -Platform hermes
```

**Option B: Manual Release Download**

1. Download `hermes-model-scheduler-3.7.0.zip` from [GitHub Releases](https://github.com/EncoTime/Model_Scheduler/releases) and extract it to `~/.hermes/plugins/model-scheduler/`.
2. Enable it with `hermes plugins enable model-scheduler`.
3. Run `/ms` in Hermes to open the visual console, check routing status, or switch modes. To update later, run `hermes plugins update model-scheduler` (or re-run the installer above).

<!-- GITHUB-ONLY-END -->
## Quick Start

1. Open the console from **Plugins → Model Scheduler** in the **Antigravity App** sidebar<!-- GITHUB-DSH-ONLY-START --> (or from the **DeepSeek Harness** left sidebar / right companion tab)<!-- GITHUB-DSH-ONLY-END --><!-- GITHUB-ONLY-START -->, or run `/ms` in OpenCode, Pi, or Hermes<!-- GITHUB-ONLY-END -->, or say `Open Model Scheduler console` in chat.
2. Add your providers and API keys (or reuse your logged-in official CLIs), then arrange your **Planning** and **Implementation** queues.
3. Mention **`Model Scheduler`** whenever you want multi-model scheduling:
   > `Use Model Scheduler to add a --version flag and unit tests to this project`
4. Prefer automatic routing? Turn on **Global Takeover** in the **Triggers** tab—simple Q&A and plain documentation edits still stay on your default model.
5. For a button-by-button walkthrough, read the [📖 Feature & Configuration Guide](./docs/GUIDE.md). For copy-paste **6-Preset Core Starter Pack / Specialized Extensions / MiniMax H3 4-Tier Colab Presets**, open the [🧩 Preset & Template Library](./docs/TEMPLATES.md).

## Privacy & Compliance

- **100% Local**: Runs locally on your machine (not supported in Remote Agents). API keys stay on your device, are excluded from backups, redacted from logs, and never exposed to AI models.
- **Explicit Controls**: By default, Model Scheduler only steps in when you mention a trigger phrase (automatic routing activates only if you turn on **Global Takeover**). Official CLI installation and upgrade run only when you explicitly click them in the console.
- **Official & Compliant**: Uses your own subscriptions, API keys, and official CLIs as intended—no token extraction, no account sharing, and no client hijacking. Optional Google Colab and Google Drive features rely strictly on your own official CLI sign-ins with minimal permissions and never store Google credentials in backups.
- **Disclaimer**: Model Scheduler is an independent community project and is not affiliated with or endorsed by Google, DeepSeek, OpenAI, Anthropic, OpenCode, Nous Research, or any other provider.

## License

[Apache-2.0 License](./LICENSE) · [Third-Party Notices](./THIRD_PARTY_NOTICES.md) · Contact: `CoffeeOwl@encotime.com`
