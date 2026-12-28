<p align="center">
  <img src="./plugin/assets/logo.png" alt="Model Scheduler" width="96" height="96" />
</p>

<h1 align="center">Model Scheduler</h1>

<p align="center">
  One visual console to combine your Antigravity quotas, API providers, and coding CLIs — with smart routing, auto-failover, multi-model acceleration, and an optional Google Colab workbench.
</p>

<p align="center">
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

---

## What Is Model Scheduler?

**Model Scheduler** is a local multi-model plugin for **Google Antigravity**. Instead of relying on a single model for every step, it lets you connect your Antigravity built-in quotas, pay-as-you-go API keys, and official coding CLIs (Antigravity, Codex, Claude Code, OpenCode, DeepSeek) into one unified priority queue and visual console.

<p align="center">
  <img src="./docs/images/console-routing-en.png" alt="Model Scheduler Console" width="100%" />
</p>

## Problems It Solves

- **Never get blocked by quotas or outages**: Watch your remaining quotas and balances in one place. When a model hits its limit, slows down, or goes offline, Model Scheduler automatically switches to the next backup model—even handing off in-progress code changes cleanly.
- **Use the right model for the right job**: Save flagship models for architecture and review, while assigning fast, cost-effective models to detailed planning or hands-on coding.
- **Speed up complex tasks**: Run multiple models in parallel on independent parts of a task, race them for the fastest answer, or compare their plans to synthesize a stronger solution.
- **Manage everything without editing config files**: Add providers from 36 built-in presets (or custom endpoints), drag-and-drop model order, test API keys, and install or update official CLIs—all from one built-in dashboard.

## Key Highlights

- **Clear 4-Step Workflow**
  1. **Understand & Scope**: Your main Antigravity agent clarifies the goal and defines what needs to change.
  2. **Read-Only Planning**: Your planning queue produces a clear file-level plan without touching your code.
  3. **Workspace Coding**: Your implementation queue edits files and runs self-checks—seamlessly switching backups if a model fails mid-way.
  4. **Final Review**: Your main agent reviews the changes and verifies tests before wrapping up.
- **4 Flexible Execution Modes**: Switch anytime between **Failover** (automatic backup switching), **Parallel** (split large tasks across models), **Race** (fastest model wins), and **Ensemble** (compare 2–4 plans and combine the best ideas).
- **All-in-One Visual Console**:
  - **Live Quotas & Balances**: Track Antigravity, OpenCode Go, Kimi, MiniMax, DeepSeek, PackyCode, and optional Google Colab balances at a glance—with per-card refresh cooldowns.
  - **Drag-and-Drop Queues & Thinking Depth**: Reorder models, pick thinking effort per model, and pool multiple API keys with automatic rotation.
  - **36 Provider Presets & 1-Click CLI Setup**: Ready-to-use templates for mainstream global and regional providers (plus custom endpoints), and one-click detection, install, and upgrade for all 5 official CLIs on macOS, Windows, and Linux.
  - **Run Traces, Safe Backups & 6 Languages**: Inspect every run's timing, model switches, and token usage; export secret-free config backups (language preference stays local); one-click updates from GitHub right in the console; and choose **Sync App Language** (defaulting to English for other languages) or pick Chinese, English, Japanese, Korean, Russian, or Latin.
- **Fits Your Habit Naturally**:
  - Trigger on demand by mentioning **`Model Scheduler`** in chat—or turn on **Global Takeover** so coding tasks route automatically while casual questions stay untouched.
  - Automatically yields by default when you switch to Antigravity's built-in **Orchestrator** mode (configurable per trigger mode).
  - Configure once and share seamlessly across Antigravity App, CLI, and IDE. The visual console opens in the **Antigravity App** (desktop), while CLI and IDE share the same saved configuration to run scheduling (local-only; not supported in Remote Agents).

## Google Colab Workbench (Optional)

Need cloud GPUs or TPUs alongside your coding workflow? Turn on the optional **Colab** tab from **CLI Tools** whenever you need it—it stays hidden by default so it never clutters your console.

<p align="center">
  <img src="./docs/images/console-colab-en.png" alt="Google Colab Workbench — Runtimes & Exec" width="100%" />
</p>

- **Live Balance & Auto Sign-In Sync**: Check compute-unit balance, hourly burn rate, and active runtimes right in the persistent overview bar. The console automatically refreshes when you sign in or sign out in your terminal.
- **Cloud GPU/TPU Runtimes & Quick Execution**: Create, open in browser, copy SSH command, restart, or stop CPU, GPU (`T4`, `L4`, `G4`, `A100`, `H100`), and TPU runtimes. Turn on optional multi-tier hardware fallback if your preferred GPU is busy, and run quick Python snippets directly from the console.
- **Reusable Quick Presets & AI-Assisted Setup**: Bind chat keywords to saved GPU/TPU specs, persistent sessions, and output preferences so mentioning a keyword invokes the right setup automatically. Click **Copy AI Template** to let AI draft a ready-to-import preset, or export/import JSON presets to share—with built-in duplicate and keyword-conflict checks.
- **Zero-Local-Bandwidth Google Drive Direct Upload**: Stream generated files straight from Colab to Google Drive without downloading through your local connection. You can sign in with a **separate Google account** for Drive (independent from your Colab billing account), and the console detects terminal authorization automatically.
- **Cost & Model-Weight Safety Guards**: Set low-balance alerts, idle warnings or auto-stop timers, and let the console scan for large model weights before stopping a runtime so cached weights are never wiped by accident.

<p align="center">
  <img src="./docs/images/console-colab-presets-en.png" alt="Google Colab Workbench — Quick Presets" width="100%" />
</p>

## Installation

### Requirements

- Node.js `>= 20.0.0`
- Google Antigravity (desktop App for the visual console; CLI and IDE share the same configuration)
- Antigravity CLI (`agy`) for one-line installation (optional—see Option B for manual extraction without `agy`)

### Option A: One-Line Quick Install (Recommended)

**macOS / Linux:**

```bash
tmp=$(mktemp -d) && curl -fsSL https://github.com/EncoTime/Model_Scheduler/releases/latest/download/model-scheduler-plugin.zip -o "$tmp/ms.zip" && unzip -q "$tmp/ms.zip" -d "$tmp/model-scheduler" && agy plugin install "$tmp/model-scheduler" && rm -rf "$tmp"
```

**Windows (PowerShell):**

```powershell
$tmp = Join-Path $env:TEMP "ms-install"; Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue; New-Item -ItemType Directory -Path $tmp | Out-Null; Invoke-WebRequest -Uri "https://github.com/EncoTime/Model_Scheduler/releases/latest/download/model-scheduler-plugin.zip" -OutFile "$tmp\ms.zip"; Expand-Archive -Path "$tmp\ms.zip" -DestinationPath "$tmp\model-scheduler" -Force; agy plugin install "$tmp\model-scheduler"; Remove-Item $tmp -Recurse -Force
```

### Option B: Manual Release Download (No `agy` CLI Required)

1. Download `model-scheduler-plugin.zip` from [GitHub Releases](https://github.com/EncoTime/Model_Scheduler/releases).
2. Extract it into your local Antigravity plugins folder:
   - **macOS / Linux**: `~/.gemini/config/plugins/model-scheduler/`
   - **Windows**: `%USERPROFILE%\.gemini\config\plugins\model-scheduler\`

### Option C: Build from Source

```bash
git clone https://github.com/EncoTime/Model_Scheduler.git
cd Model_Scheduler
npm install
npm run build
agy plugin install ./dist/plugin
```

Or run `npm run deploy` to build and deploy directly to `~/.gemini/config/plugins/model-scheduler/`.

> **Tip**: Always install the prebuilt `.zip` from Releases (Option A/B) or `./dist/plugin` after building (Option C), rather than passing the raw GitHub repo URL directly to `agy plugin install`. After installing, open **Plugins → Installed** in Antigravity and make sure **Model Scheduler** is turned on. If **Model Scheduler** shows `needs review` in Antigravity CLI, review and enable it in `/plugin` (or **Plugins → Installed**).

## Quick Start

1. Open the console from the **Antigravity App** sidebar (**Plugins → Model Scheduler**), or say `Open Model Scheduler console` in chat.
2. Add your providers and API keys (or use your logged-in official CLIs), then arrange your **Planning** and **Implementation** queues.
3. Mention **`Model Scheduler`** whenever you want multi-model scheduling:
   > `Use Model Scheduler to add a --version flag and unit tests to this project`
4. Want automatic routing without typing a trigger word? Turn on **Global Takeover** in the **Triggers** tab—simple Q&A and plain documentation edits will still stay on your default model.

## Privacy & Compliance

- **100% Local**: Runs locally on your machine (not supported in Remote Agents). API keys are stored only on your device, excluded from backups, redacted from logs, and never exposed to AI models.
- **Explicit Controls**: By default, Model Scheduler only steps in when you mention a trigger phrase (automatic routing activates only if you turn on **Global Takeover**). Official CLI installation and upgrade actions run only when you explicitly click them in the console.
- **Official & Compliant**: Uses your own subscriptions, API keys, and official CLIs as intended—no token extraction, no account sharing, and no client hijacking. Optional Google Colab and Google Drive features rely strictly on your own official CLI sign-ins with minimal permissions and never store Google credentials inside backups.
- **Disclaimer**: Model Scheduler is an independent community project and is not affiliated with or endorsed by Google, OpenAI, Anthropic, DeepSeek, OpenCode, PackyCode, or any other provider.

## License

[Apache-2.0 License](./LICENSE) · [Third-Party Notices](./THIRD_PARTY_NOTICES.md) · Contact: `CoffeeOwl@encotime.com`
