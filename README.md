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

---

## What Is Model Scheduler?

**Model Scheduler** is a local multi-model scheduling plugin for **Google Antigravity**<!-- GITHUB-DSH-ONLY-START -->, **DeepSeek Harness**<!-- GITHUB-DSH-ONLY-END --><!-- GITHUB-ONLY-START -->, **OpenCode**, and **OpenAI Codex**<!-- GITHUB-ONLY-END -->. Instead of relying on a single model for every step, it connects your built-in account quotas, pay-as-you-go API keys, and official coding CLIs (Antigravity, Codex, OpenCode, DeepSeek) into one priority queue and visual console.

<p align="center">
  <img src="./docs/images/console-routing-en.png" alt="Model Scheduler Console — Google Antigravity" width="100%" />
</p>

## Problems It Solves

- **Never get blocked by quotas or outages**: Monitor remaining quotas and balances in one place. When a model hits its limit, slows down, or goes offline, Model Scheduler automatically switches to the next backup model—even handing off in-progress code changes cleanly.
- **Use the right model for the right job**: Save flagship models for architecture and final review, while assigning faster, cost-effective models to detailed planning or hands-on coding.
- **Speed up complex tasks**: Split independent parts across multiple models in parallel, race them for the fastest answer, or compare multiple plans to combine the best ideas.
- **Manage everything visually**: Add providers from 33 built-in presets (or custom endpoints), reorder model priority by drag-and-drop, automatically verify balances and models after adding API keys, and install or upgrade official CLIs—without hand-editing config files.

## Key Highlights

- **Clear 4-Step Collaboration Flow**
  1. **Understand & Scope**: Your main agent clarifies the goal and defines what needs to change.
  2. **Read-Only Planning**: Your planning queue produces a clear file-level plan without touching your code.
  3. **Workspace Coding**: Your implementation queue edits files and runs self-checks—automatically switching backups if a provider fails mid-way.
  4. **Final Review**: Your main agent inspects the changes and verifies tests before delivering the result.
- **4 Flexible Scheduling Modes**: Switch anytime between **Failover** (automatic backup switching), **Parallel** (split large tasks across models), **Race** (fastest model wins), and **Ensemble** (compare 2–4 plans and synthesize the best approach).
- **All-in-One Visual Console**:
  - **Live Quotas & Balances**: Track Antigravity, OpenCode Go, Kimi, MiniMax, DeepSeek, PackyCode, and optional Google Colab balances at a glance, with independent refresh cooldowns.
  - **Drag-and-Drop Queues & Thinking Depth**: Reorder models, pick thinking depth per slot, and pool multiple API keys with automatic rotation and failover.
  - **33 Provider Presets & 1-Click CLI Setup**: Ready-to-use templates for mainstream global and regional providers (including unified multi-group PackyCode keys and custom endpoints), optional per-stage custom guidance with AI-assisted optimization templates, and one-click detection, install, and upgrade for official coding CLIs on macOS, Windows, and Linux.
  - **Run Traces, Secret-Free Backups & 6 Languages**: Review timing, model switches, and token usage for every task; export backups without API keys (language preference stays local); update directly from GitHub inside the console; and choose **Sync App Language** (defaulting to English for other languages) or pick Chinese, English, Japanese, Korean, Russian, or Latin.
- **Fits Your Workflow Naturally**:
  - Trigger on demand by mentioning **`Model Scheduler`** in chat—or turn on **Global Takeover** so coding tasks route automatically while casual Q&A and plain documentation edits stay untouched.
  - Automatically yields by default when you switch to Antigravity's built-in **Orchestrator** mode (configurable per trigger mode).
  - Configure once and share seamlessly across Antigravity App, CLI, and IDE. The visual console opens in the **Antigravity App** (desktop), while CLI and IDE share the same saved configuration to run scheduling (local-only; not supported in Remote Agents).

<!-- GITHUB-DSH-ONLY-START -->
## DeepSeek Harness Edition

Model Scheduler also provides a native plugin for **DeepSeek Harness**, bringing the same visual routing console, quota dashboard, and optional Google Colab workbench directly inside DeepSeek Harness.

<p align="center">
  <img src="./docs/images/console-dsh-routing-en.png" alt="Model Scheduler Console — DeepSeek Harness" width="100%" />
</p>

- **Two Native Entry Points**: Open the full-page console from the DeepSeek Harness left sidebar, or keep a companion panel docked/floating in the session right sidebar—plus a quick launch button on the plugin details page.
- **Two Switchable Modes**: Keep **Detail Planning & Implementation** on for the full 4-step multi-model workflow, or turn it off to switch into **Direct Failover Gateway** mode—exposing **Auto Failover** and your configured third-party models right inside DeepSeek Harness's composer model picker.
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

Download `dsh-model-scheduler-3.1.0.tgz` from [GitHub Releases](https://github.com/EncoTime/Model_Scheduler/releases), then run:

```bash
dsh plugin --profile web add ./dsh-model-scheduler-3.1.0.tgz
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
dsh plugin --profile web add ./dist/dsh-model-scheduler-3.1.0.tgz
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

Alternatively, download `codex-model-scheduler-3.1.0.zip` from [GitHub Releases](https://github.com/EncoTime/Model_Scheduler/releases), unzip it, and add the extracted folder via `codex plugin marketplace add <unzipped-folder>`.

<!-- GITHUB-ONLY-END -->
## Quick Start

1. Open the console from **Plugins → Model Scheduler** in the **Antigravity App** sidebar<!-- GITHUB-DSH-ONLY-START --> (or from the **DeepSeek Harness** left sidebar / right companion tab)<!-- GITHUB-DSH-ONLY-END -->, or say `Open Model Scheduler console` in chat.
2. Add your providers and API keys (or reuse your logged-in official CLIs), then arrange your **Planning** and **Implementation** queues.
3. Mention **`Model Scheduler`** whenever you want multi-model scheduling:
   > `Use Model Scheduler to add a --version flag and unit tests to this project`
4. Prefer automatic routing? Turn on **Global Takeover** in the **Triggers** tab—simple Q&A and plain documentation edits still stay on your default model.

## Privacy & Compliance

- **100% Local**: Runs locally on your machine (not supported in Remote Agents). API keys stay on your device, are excluded from backups, redacted from logs, and never exposed to AI models.
- **Explicit Controls**: By default, Model Scheduler only steps in when you mention a trigger phrase (automatic routing activates only if you turn on **Global Takeover**). Official CLI installation and upgrade run only when you explicitly click them in the console.
- **Official & Compliant**: Uses your own subscriptions, API keys, and official CLIs as intended—no token extraction, no account sharing, and no client hijacking. Optional Google Colab and Google Drive features rely strictly on your own official CLI sign-ins with minimal permissions and never store Google credentials in backups.
- **Disclaimer**: Model Scheduler is an independent community project and is not affiliated with or endorsed by Google, DeepSeek, OpenAI, Anthropic, OpenCode, PackyCode, or any other provider.

## License

[Apache-2.0 License](./LICENSE) · [Third-Party Notices](./THIRD_PARTY_NOTICES.md) · Contact: `CoffeeOwl@encotime.com`
