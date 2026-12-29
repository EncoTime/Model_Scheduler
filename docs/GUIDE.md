# Model Scheduler Feature & Configuration Guide

<p align="center">
  <a href="../README.md">← Back to README</a> · <a href="./GUIDE.zh-CN.md">简体中文</a> · <strong>English</strong>
</p>

> This guide walks you through every tab, button, input field, and ready-to-import JSON preset in **Model Scheduler** using plain, user-friendly language. Whether you just installed the plugin or want to craft tailored workflows for different tasks, use the table of contents below to jump right in.

---

## Table of Contents

- [1. 3-Minute Quick Start](#1-3-minute-quick-start)
  - [1.1 Four-Step First-Run Loop](#11-four-step-first-run-loop)
  - [1.2 Top Status Bar & Common Controls](#12-top-status-bar--common-controls)
- [2. Complete Walkthrough of All 9 Tabs](#2-complete-walkthrough-of-all-9-tabs)
  - [2.1 Routing & Quotas (Core Scheduling Hub)](#21-routing--quotas-core-scheduling-hub)
  - [2.2 Providers & Models](#22-providers--models)
  - [2.3 API Keys (Key Pools, Rotation & Auto-Grouping)](#23-api-keys-key-pools-rotation--auto-grouping)
  - [2.4 CLI Tools (Official Coding CLI Manager)](#24-cli-tools-official-coding-cli-manager)
  - [2.5 Colab Workbench (Optional Cloud GPU / TPU)](#25-colab-workbench-optional-cloud-gpu--tpu)
  - [2.6 Triggers (On-Demand vs. Global Takeover)](#26-triggers-on-demand-vs-global-takeover)
  - [2.7 Backup (Secret-Free Config Migration)](#27-backup-secret-free-config-migration)
  - [2.8 Traces & Diagnostics (History, Logs & Updates)](#28-traces--diagnostics-history-logs--updates)
  - [2.9 Language](#29-language)
- [3. Ready-to-Import JSON Preset Library](#3-ready-to-import-json-preset-library)
  - [3.1 Four Universal Scenario Presets (Works With Any Model Setup)](#31-four-universal-scenario-presets-works-with-any-model-setup)
  - [3.2 Google Colab 4-Tier Image & Video Presets (MiniMax H3 L1–L4)](#32-google-colab-4-tier-image--video-presets-minimax-h3-l1l4)
  - [3.3 Lightweight Default General Prompts](#33-lightweight-default-general-prompts)
- [4. Import, Export, AI-Assisted Customization & Live Testing](#4-import-export-ai-assisted-customization--live-testing)
  - [4.1 How to Import & Export JSON Presets](#41-how-to-import--export-json-presets)
  - [4.2 Let AI Generate Presets or Calibrate Models for You](#42-let-ai-generate-presets-or-calibrate-models-for-you)
  - [4.3 Quick Prompts to Test Your Setup Right Away](#43-quick-prompts-to-test-your-setup-right-away)
- [5. FAQ & Privacy / Safety](#5-faq--privacy--safety)
  - [5.1 Will a missing or rate-limited preferred model break my task?](#51-will-a-missing-or-rate-limited-preferred-model-break-my-task)
  - [5.2 Can exported JSON files leak keys or personal info?](#52-can-exported-json-files-leak-keys-or-personal-info)
  - [5.3 Compliance & Account Safety Commitments](#53-compliance--account-safety-commitments)

---

## 1. 3-Minute Quick Start

### 1.1 Four-Step First-Run Loop

1. **Open the console**: Go to **Plugins → Model Scheduler** in the Antigravity desktop sidebar (or the left sidebar / right companion tab in DeepSeek Harness, or type `/ms` in OpenCode). You can also simply say `Open Model Scheduler console` in chat.
2. **Connect 1–2 providers**: Add your preferred provider in **Providers & Models**, then add an API key in **API Keys** (balances and available models refresh automatically). If you already use an official coding CLI (Antigravity, Codex, OpenCode, DeepSeek), your built-in quota works immediately without extra keys.
3. **Arrange your queues & import presets**: Order your **Detail Planning** and **Implementation** queues in **Routing & Quotas**, then copy the ready-to-import [Universal Scenario Presets JSON](#31-four-universal-scenario-presets-works-with-any-model-setup) from Section 3.
4. **Try one prompt**: Say `Use Model Scheduler to diagnose and fix the failing error in this project` and watch it match **Debug & Bugfix** automatically.

### 1.2 Top Status Bar & Common Controls

#### 1.2.1 Status Dot, Check Updates & Global Refresh

| Control | Appearance | What It Does |
| :--- | :--- | :--- |
| Health dot | Dot beside the brand name | Green means at least one usable provider is ready; yellow or red flags quota, key, or CLI attention needed. |
| Version pill | `v3.x.x` | Shows the installed plugin version for quick verification. |
| Check Updates | Top-right text button | Checks GitHub for a newer release and highlights when an update is available. |
| Refresh | Top-right refresh button | Refreshes state, active runs, and quotas immediately (with a cooldown ring to prevent rate limits). |

#### 1.2.2 Gray Info Icons (`!`) & Active-Run Config Lock

- **Gray `!` info icons**: Explanations, limits, and compatibility details live inside compact `!` buttons next to titles and parameters. Click to open; click outside or press `Esc` to dismiss.
- **Active-run config lock**: While a planning or coding task is running, a top banner appears and temporarily locks changes to queues, providers, keys, CLI setup, and imports so in-progress runs stay consistent. Click **View Runs / Abort** to monitor or cancel anytime.

---

## 2. Complete Walkthrough of All 9 Tabs

### 2.1 Routing & Quotas (Core Scheduling Hub)

![Annotated Routing & Quotas Overview](./images/guide-routing-overview-en.png)

> Red callouts in the image: ① Top update & refresh bar ② Scheduling mode & concurrency controls ③ Drag handle to reorder slots ④ Scenario Presets & Stage Prompts drawer ⑤ Failover Parameters drawer

#### 2.1.1 Live Quotas & Provider Balances

The top section shows a card per connected quota source, each with its own independent refresh button and cooldown:

- **Built-in quota cards** (Antigravity / OpenCode Go / DeepSeek Harness): Remaining percentages for 5-hour, weekly, and monthly windows with reset countdowns.
- **API balance cards**: Live remaining balance or usage across pay-as-you-go providers (DeepSeek, OpenAI, Kimi, MiniMax, etc.). Unlimited tokens display clearly as **Unlimited**.
- **Google Colab card** (when enabled): Balance in compute units (CU), hourly burn rate, active session count, estimated hours remaining, and a **Manage Runtimes →** shortcut.

#### 2.1.2 Detail Planning & Implementation Queues

Two side-by-side queues represent the two core engineering steps:

- **Detail Planning (left)**: Read-only inspection and file-level planning without modifying any source files.
- **Implementation (right)**: Makes the scoped edits in your workspace and runs checks—automatically handing off in-progress changes to the next backup slot if a provider hits a limit or fails.

#### 2.1.3 Comparing the 4 Scheduling Modes

Switch modes anytime from the dropdown on each queue header (and pick concurrency / model count 2–4 beside it):

| Mode | Queues | How It Works | Best For |
| :--- | :--- | :--- | :--- |
| **Failover** | Planning / Implementation | Uses slot `#1` first and automatically falls back to `#2`, `#3` on rate limits, low quota, or errors. | Everyday coding, saving quota, maximum reliability. |
| **Parallel** | Planning / Implementation | Splits independent, non-overlapping subtasks across different providers at the same time. | Large features, multi-module updates, batch tests. |
| **Race** | Planning | Sends the task to multiple models simultaneously, picks the first valid answer, and cancels the rest. | Urgent plans or fluctuating provider latency. |
| **Ensemble** | Planning | Asks 2–4 different models for separate plans so your main agent can compare facts and combine the best parts. | Critical architecture, tough bugs, high-risk refactors. |

#### 2.1.4 Slot Controls & "+ Add Slot" Fields

| Control / Input | What It Does | Format & Tips |
| :--- | :--- | :--- |
| 6-dot drag handle | Drag up/down to change priority (also supports `↑`/`↓` arrow keys). | Top slots run first. |
| **Edit / Disable / Remove** | Adjust a slot's model/effort, pause it without deleting, or remove it from the queue. | Use **Disable** to temporarily skip an expensive model. |
| **Provider** | Picks which configured provider this slot calls. | Required. |
| **Token Group** (Multi-group relay presets) | Selects which confirmed group this slot uses. | Required for proper protocol & official-CLI safety handling. |
| **Model ID** | Model name to call for this slot. | Pick from your saved list or type a newly released model ID; leave empty to use the provider's default model. |
| **Display Name** | Friendly label shown in the queue and run history. | Optional (defaults to provider name). |
| **Execution Mode** | **Auto** or a specific CLI / **Direct API**. | Leave on **Auto** in most cases; **Direct API** is read-only planning only. |
| **Thinking Effort** | Reasoning depth (`Default`, `None`, `Low`, `Medium`, `High`, `XHigh`, `Max`). | `High` or `Default` works well for Planning; `Medium` or `Default` balances speed and quality for Coding. |

#### 2.1.5 Scenario Presets & Stage Prompts

![Annotated Scenario Presets Panel](./images/guide-scenario-presets-en.png)

> Red callouts in the image: ① Copy AI Template ② Import JSON ③ New Preset ④ Per-preset AI Calibrate button ⑤ Folded Default General Prompts

Directly below **Detail Planning** and **Implementation**, the **Scenario Presets & Stage Prompts** drawer starts collapsed and empty (zero overhead). It lets you maintain up to **12** task-specific presets that stay isolated from each other—only the single matched preset is loaded for a given task.

- **Toolbar Buttons**

| Button | What Happens When Clicked | Best Used For |
| :--- | :--- | :--- |
| **Info `!`** | Opens a concise card explaining matching order and automatic fallback. | Quick first-time check. |
| **Copy AI Template** | Copies a prompt bundled with your live model queues and existing preset IDs/keywords. | Asking AI to generate conflict-free presets tailored to your setup (see [Section 4.2.1](#421-generate-custom-presets-with-copy-ai-template-paste-the-whole-reply)). |
| **Export All** | Opens a JSON preview with **Copy** and **Download .json** buttons. | Backups or sharing presets (guaranteed secret-free). |
| **Import JSON** | Opens the import drawer (file picker or paste box for JSON / full AI replies). | Importing the Section 3 examples in seconds (see [Section 4.1.1](#411-one-click-import-merge-vs-replace)). |
| **+ New Preset** | Opens the inline editor to create a preset manually. | Creating or tweaking presets directly. |

- **Preset Row Indicators & Actions**

| Element / Button | Meaning |
| :--- | :--- |
| Drag handle + `#1` rank | Drag to set tie-breaking priority order. |
| Match-mode pill | `KW + Intent` (keyword or semantic intent) vs `KW Only` (requires an explicit keyword). |
| Stage pill | E.g. `S1·S2·S3` shows which stages have active custom instructions. |
| **Compatibility badge** | • `Follows global` (green): Works with any queue.<br>• `Preferred ready` (green): All preferred models are active.<br>• `Calibrate advised` (blue + `!`): Active models changed since authoring, or Stage 2 uses a web-only/API-only slot.<br>• `Model mismatch · Fallback` (yellow + `!`): Preferred model isn't active or queue has fewer than 2 slots; **runs still succeed by falling back to your global queue**. |
| **Enable switch** | Turns the preset on/off without deleting it. |
| **AI Calibrate** | Copies a calibration prompt specifically for this preset with detected mismatches. |
| **Export / Edit / Remove** | Export a single preset JSON, edit fields, or delete it. |

- **Editor Fields**

| Field | What to Enter | Limits & Tips |
| :--- | :--- | :--- |
| **Preset Name** | Clear name such as `Debug & Bugfix`. | Required, ≤60 chars. |
| **Preset ID (Optional)** | Stable identifier such as `debug-fix`. | Auto-generated if blank; letters, digits, `_`, `-` (≤64 chars). |
| **Match Mode** | `Keyword or Intent (Recommended)` or `Keyword Only`. | Use **Keyword Only** when you never want automatic intent matching. |
| **Trigger Keywords** | Comma-separated phrases such as `debug, bugfix, root cause`. | Up to 12 per preset, ≤60 chars each. **No duplicates or overlapping substrings across different presets.** Short (≤2 char) words show a warning. |
| **When to Use** | One-line description for intent matching. | ≤160 chars. |
| **Stage 1 / 2 / 3 Prompts** | Independent switches + editors for **Overall (Stage 1)**, **Detail Planning (Stage 2, read-only)**, and **Implementation (Stage 3, coding & checks)**, each with **Insert Example** and **Clear**. | ≤1,500 chars each (3–5 short actionable rules work best). Secrets are blocked. |
| **Model & Routing Preferences (Optional)** | Override Stage 2/3 mode (default **Inherit global**), pick up to 4 preferred models from active slots (missing imported models appear with a removable `×` warning chip), and toggle the local file-read warning. | Unavailable preferred models automatically fall back to your global queue without blocking runs. |

- **Folded Default General Prompts (Bottom Drawer)**
  - All 3 switches default to OFF. Applies **only when no scenario preset matches**—matched presets never stack with default prompts, preventing conflicting instructions.

![Annotated Scenario Preset JSON Import Drawer](./images/guide-scenario-import-en.png)

> Red callouts in the image: ① Import mode (`Merge` / `Replace`) ② Paste box (accepts raw JSON or full AI replies) ③ Confirm Import button

#### 2.1.6 Failover Parameters (Ranges & Purpose)

| Parameter | Range | Default | Effect |
| :--- | :--- | :--- | :--- |
| **Reserve Threshold (%)** | `0`–`50` | `5` | Skips an Antigravity quota group once remaining quota drops below this percentage (unless AI credit overages are enabled). `0` disables early switching. |
| **Quota Cache (sec)** | `30`–`3600` | `120` | How long background quota results are reused to avoid rate limits. Manual refresh always fetches fresh data. |
| **429 Cooldown (sec)** | `5`–`3600` | `60` | Temporary pause duration after a rate-limit response (longer server-specified waits take precedence). |
| **5xx / Timeout Cooldown (sec)** | `5`–`1800` | `30` | Temporary pause after server errors, network drops, or timeouts. |
| **Max Provider Switches** | `1`–`10` | `5` | Upper cap on how many backup providers a single run will try before returning an error. |
| **Max Key Retries per Provider** | `1`–`10` | `3` | Maximum API key retries inside one provider pool before moving to the next provider. |

---

### 2.2 Providers & Models

![Annotated Providers & Models Tab](./images/guide-providers-models-en.png)

> Red callouts in the image: ① Provider pills (DeepSeek selected as example; click + to add more) ② Jump to `API Keys →` ③ `Fetch Models` button ④ Model picker footer (`Save Selection` + `Select All` / `Clear Selected`)

#### 2.2.1 Adding From 33 Built-In Presets or Custom Endpoints

Click **`+`** beside the provider pills to search and add from **33 ready-made provider presets** (such as DeepSeek, OpenAI, Kimi, MiniMax, coding plans, and multi-group relay channels) or choose **Custom Provider** for any compatible endpoint.

#### 2.2.2 Provider Settings, Official Endpoints & Sandbox Options

| Field / Button | What to Enter / Pick | Tips |
| :--- | :--- | :--- |
| **Base URL** + **Copy URL** | API root URL (e.g. `https://api.deepseek.com/v1`). | Some presets include 1-click official primary/backup endpoint toggles with automatic network failover; never paste a web console URL as the API endpoint. |
| **Protocol** | API wire format (`Chat Completions`, `Responses API`, `Anthropic Messages`, `Gemini Native`). | Auto-filled for built-in presets. |
| **Default Model ID** | Fallback model used when a queue slot leaves its model blank. | Pick from your saved list or type manually. |
| **Timeout (sec)** | `30`–`1800` (default `300`). | Raise slightly for large planning or refactoring jobs. |
| **Planning / Implementation Sandbox** | Planning stays read-only; Implementation allows workspace edits. | Recommended defaults protect files during planning. |
| **API Keys →** | Jumps straight to this provider's pool in the **API Keys** tab. | Handy right after saving a new provider. |
| **Delete Provider** | Removes a custom/added provider (built-in Antigravity is protected). | Remove queue slots referencing it afterward if needed. |

#### 2.2.3 3-Column Model Picker & Bulk Select / Clear Buttons

- **Fetch Models**: Pulls the live model list into local cache (multi-group channels add group filter pills).
- **Filter models...**: Filters the responsive 3/2/1-column equal-height card grid live; hover any model to inspect its full ID.
- **Footer actions**:
  - **Save Selection** (left primary button): Persists your checkbox changes.
  - **Select All Models / Clear Selected** (right gray secondary buttons): Quickly select or clear all items. When a search filter or single group is active, labels automatically switch to **Select Filtered / Clear Filtered** and update the top **`Cached X · Selected Y`** counter live.

---

### 2.3 API Keys (Key Pools, Rotation & Auto-Grouping)

![Annotated API Keys Tab](./images/guide-keys-en.png)

> Red callouts in the image: ① Add button (auto-fetches balance & models) ② Expand Bulk Import ③ Rotation mode toggle (`Ordered` / `Round Robin`) ④ Per-key reorder, Test, Disable, Reset & Delete actions

#### 2.3.1 Single Add, Bulk Import Formats & Auto-Sync

- **Single key**: Using DeepSeek as an example, enter a remark (e.g. `Primary Key`) and API key (`sk-...`), then click **Add**. Balance, usage, and available models sync automatically following provider compliance limits.
- **Bulk import**: Expand **Bulk Import** and paste one entry per line:
  - Key only: `sk-xxxx`
  - With label: `My Label | sk-yyyy`
- **Single-account channels**: OpenCode Go accepts at most 1 personal API key to keep accounts separated.

#### 2.3.2 Rotation Modes & Per-Key Actions

- **Query Balance**: Refreshes balance/quota info across all keys in the current pool.
- **Ordered vs Round Robin**: **Ordered** stays on `#1` until cooldown/exhaustion (drag to reorder); **Round Robin** spreads requests evenly across healthy keys.
- **Row actions**: **Test** (verifies connectivity and latency; restricted CLI-only groups check usage safely without probing the gateway), **Disable/Enable**, **Reset** (clears cooldown), and **Delete**.

#### 2.3.3 Optional Console Binding & Multi-Group Keys (Multi-Group Relay Presets)

- For multi-group relay channels, open **Console Account Binding (Optional)** and enter your console URL, **User ID**, and **System Access Token** (from your console's Security Settings), then click **Save & Auto-Detect**. This matches each key's exact groups and displays your account total balance (including unlimited-quota tokens).
- Keys assigned to multiple groups (e.g. `codex` + `deepseek-officially`) appear in the **Shared Multi-Group** section. Click the group dropdown to search and multi-select groups—**click anywhere outside to close it**. Mixed restricted + general groups automatically enforce official-CLI safety when models overlap.

---

### 2.4 CLI Tools (Official Coding CLI Manager)

![Annotated CLI Tools Tab](./images/guide-clis-en.png)

> Red callouts in the image: ① Detect All button ② One-click Install / Upgrade button ③ Show Google Colab toggle

#### 2.4.1 One-Click Detect, Install, Upgrade & Uninstall

- **Detect All / Check Updates**: Scans installed official CLIs (Antigravity, Google Colab, Codex, Claude Code, OpenCode, DeepSeek Harness) and checks latest available versions.
- **Install / Upgrade / Reinstall**: Runs the official installer in the background with expandable live logs.
- **Detect / Uninstall**: Re-checks a single CLI or uninstalls it with a two-step confirmation button.

#### 2.4.2 Homebrew Preference, Custom Paths & Colab Toggle

- **Manage via Homebrew** (macOS): Applies to newly installed or reinstalled CLIs; upgrades always preserve the original installation method.
- **Custom Path**: Expand to enter a full executable path when a CLI lives outside your default path (leave blank to auto-detect).
- **Show in "Routing & Quotas" (Google Colab card)**: Off by default. Turn it on to reveal the **Colab** tab and balance card immediately.

---

### 2.5 Colab Workbench (Optional Cloud GPU / TPU)

![Annotated Colab Quick Presets Tab](./images/guide-colab-presets-en.png)

> Red callouts in the image: ① Subtabs (`Runtimes & Exec`, `Quick Presets`, `Files & Settings`) ② Copy AI Template ③ Import JSON ④ Auto-fallback switch

#### 2.5.1 Top Balance Overview & Account Strip

Shows compute unit (CU) balance (amber **Low Balance** badge below your threshold), hourly burn rate, active session count, estimated hours left, and your signed-in Google account with a confirmed **Sign Out** button.

#### 2.5.2 Subtab 1: Runtimes & Exec

- **Active Runtimes**: Displays each session's hardware, **uptime**, and **estimated CU consumed** (honestly notes shared billing when multiple sessions run), plus **Open in Browser**, **Copy SSH**, **Restart Kernel**, and **Stop / Stop All**. Before stopping, it scans `/content` for large model weights or recent outputs to warn against accidental data loss.
- **New Runtime**: Optional session name, hardware tier (`CPU`, `T4`, `L4`, `G4`, `A100`, `H100`, `V5E1`, `V6E1`), **High-RAM** (`CPU`/`T4`/`A100` only), and optional **Auto-Fallback** with cancel support.
- **Remote Code Exec**: Runs Python snippets against a named runtime with selectable timeout (30s–300s) and live cancel.

#### 2.5.3 Subtab 2: Quick Presets (Field Reference)

| Field | What to Enter / Choose | Notes |
| :--- | :--- | :--- |
| **Preset Name** | Friendly label (e.g. `MiniMax H3 Quick Image (L1 Draft)`). | Required, ≤80 chars. |
| **Trigger Keywords** | Comma-separated action phrases (e.g. `h3 quick image, h3 draft image`). | Up to 12; **must not collide or overlap across different presets**. |
| **Accelerator / High-RAM** | Preferred GPU/TPU tier. | High-RAM applies to `CPU`, `T4`, `A100`. |
| **Lifecycle** | `Persistent` (reuse cached weights) or `Ephemeral` (auto-stop). | Use **Persistent** for large models. |
| **Session Name** | Optional name such as `mm-h3-img-draft`. | Letters, digits, `_`, `.`, `-` (≤40 chars). |
| **Output Mode** | `Direct to Google Drive`, `Download locally`, or `Keep on VM`. | Direct Drive uses zero local bandwidth; local dir must be relative (e.g. `outputs/h3`). |
| **Fallback Policy** | `Attempts`, `Duration`, `Either first (Recommended)`, or `Both reached`. | Max 5 attempts / 300s per tier, >=15s interval with backoff; stops immediately on auth/timeout/abuse signals. |
| **Safety Toggles** | Confirm billable start, confirm save path, auto-save every round. | Recommended ON for long creative jobs. |

#### 2.5.4 Subtab 3: Files & Settings

- **Remote Files**: Browse `/content`, upload directly to Google Drive, copy paths, or delete with two-step confirmation.
- **Monitoring Settings**: Auth mode (OAuth2 or Google Cloud ADC), low-balance alert (CU), idle warning minutes, and idle auto-stop minutes.
- **Google Drive Direct Upload**: Sends large outputs straight from Colab to Drive without touching your local bandwidth. You can authorize a **separate Google account** for Drive independently of your Colab billing account; once authorized, the console auto-refreshes to **Ready**.

---

### 2.6 Triggers (On-Demand vs. Global Takeover)

![Annotated Triggers Tab](./images/guide-triggers-en.png)

> Red callouts in the image: ① Trigger mode (`Keyword Trigger` / `Global Takeover`) ② Native Orchestrator auto-yield switch ③ Add custom trigger button

#### 2.6.1 Keyword Trigger vs. Global Takeover

- **Keyword Trigger (default)**: Model Scheduler steps in **only** when your message contains an active trigger phrase (default `Model Scheduler`). Scenario presets also match **only after** a trigger phrase activates the workflow.
- **Global Takeover**: Automatically routes coding, debugging, and code analysis tasks—while casual Q&A, plain docs, or explicit opt-outs stay on your default model.

#### 2.6.2 Independent Native Orchestrator Auto-Yield Switches

Each trigger mode has its own **auto-yield switch** (both ON by default). When ON, switching to Antigravity's native Orchestrator mode yields cleanly without conflict.

#### 2.6.3 Multilingual Custom Trigger Phrases

Add phrases in any language (1–60 chars, up to 20 total). The built-in `Model Scheduler` trigger cannot be deleted but can be toggled on/off. Changes apply in **new conversations**.

---

### 2.7 Backup (Secret-Free Config Migration)

#### 2.7.1 Generate & Download Backup

Click **Generate Backup** to create a version-tagged JSON snapshot, then **Copy** or **Download JSON**.

#### 2.7.2 Verified Import & Local Items Always Preserved

Pick a `.json` file or paste backup JSON and click **Verify & Import**. API keys and tokens are **never** exported or overwritten; your local **language preference** is always kept local, and local Colab presets are preserved if a backup omits them. Older versions safely reject backups from newer versions.

---

### 2.8 Traces & Diagnostics (History, Logs & Updates)

![Annotated Traces & Diagnostics Tab](./images/guide-runs-backup-en.png)

> Red callouts in the image: ① Conversation list ② Trace chain, preset badge & modified files ③ Copy redacted diagnostics button

#### 2.8.1 Run History, Scenario Preset Badges, Files & Token Counts

- Left sidebar groups runs by conversation (workspace name, stage dots, time, duration); click a conversation ID to copy it.
- Right cards show stage, mode, **preset badge** (e.g. `Preset: Debug & Bugfix`), **`Fallback used`** badge when a preferred model wasn't available (hover for details), attempt trace chain, modified files, and token counts.
- Running tasks show **Abort Run** / **Abort All** buttons.

#### 2.8.2 Logs & Redacted Diagnostics

- **Diagnostics**: Copies a safe report with **zero API keys, zero prompt text, and zero local paths** for troubleshooting or bug reports.
- **Logs**: Toggle logging, filter by level (`info`/`warn`/`error`) or category, adjust retention hours, or clear logs.

#### 2.8.3 GitHub Update Source & Verified In-App Upgrades

Expand the updater card at the bottom to check GitHub releases, configure a custom `owner/repo` source, and run checksum-verified background updates.

---

### 2.9 Language

#### 2.9.1 Sync App Language & English Fallback

Defaults to **Sync App Language**, updating live whenever your app language changes. Unsupported app languages fall back automatically to **English**.

#### 2.9.2 Manual Selection (6 Built-In Languages)

Switch manually anytime between **简体中文, English, 日本語, 한국어, Русский, and Latina**. Your choice stays local and is never overwritten by backups.

---

## 3. Ready-to-Import JSON Preset Library

> Every JSON snippet below is validated against the plugin's real importer and contains **zero keys or personal information**. Copy a whole block and paste it straight into **Import JSON**.

### 3.1 Four Universal Scenario Presets (Works With Any Model Setup)

#### 3.1.1 Why These Work Out of the Box on Every Setup

| Preset | Match Mode | Trigger Keywords | Routing Override | Universal Compatibility |
| :--- | :--- | :--- | :--- | :--- |
| **Debug & Bugfix** | KW + Intent | `debug`, `bugfix`, `root cause` | Inherit / Serial | Leaves preferred models blank so it never triggers mismatch warnings on any setup. |
| **Game Feature Dev** | KW + Intent | `game dev`, `gameplay`, `game feature` | Inherit | You can optionally check preferred models anytime under **Edit**. |
| **Plugin & Extension Dev** | KW + Intent | `plugin dev`, `build extension`, `plugin feature` | Inherit | Covers compatibility, error states, tests, and localization checks. |
| **Refactor & Performance** | KW + Intent | `refactor code`, `optimize perf`, `clean architecture` | Inherit | Preserves external behavior with measurable before/after checks. |

#### 3.1.2 Copy-Paste JSON

Import path: **Routing & Quotas → Scenario Presets & Stage Prompts → Import JSON**

```json
{
  "format": "model-scheduler-scenario-presets-v1",
  "presets": [
    {
      "id": "debug-bugfix",
      "name": "Debug & Bugfix",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["debug", "bugfix", "root cause"],
      "whenToUse": "Diagnose and fix crashes, errors, failing tests, or regressions",
      "routingOverride": {
        "planMode": "inherit",
        "implementMode": "serial",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- Gather exact reproduction steps, error messages, and key logs before planning.\n- Check official documentation for any relevant library or API constraints."
        },
        "plan": {
          "enabled": true,
          "text": "- Rank root-cause hypotheses, verification steps, minimal fix sites, and regression risks.\n- Mark anything unverified as [UNVERIFIED] instead of guessing."
        },
        "implement": {
          "enabled": true,
          "text": "- Confirm scope first and apply the smallest fix without touching unrelated code.\n- Run targeted checks/tests and report exact commands and outputs."
        }
      },
      "compatibility": {
        "requiresPlanFileTools": true,
        "authoredModels": []
      }
    },
    {
      "id": "game-feature-dev",
      "name": "Game Feature Dev",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["game dev", "gameplay", "game feature"],
      "whenToUse": "Build gameplay loops, combat tuning, controls, state machines, or rendering feedback",
      "routingOverride": {
        "planMode": "inherit",
        "implementMode": "inherit",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- Clarify the core loop, target feel, performance budget, and engine version constraints.\n- Confirm asset directories, config tables, or scene structure before planning."
        },
        "plan": {
          "enabled": true,
          "text": "- Break down state flow, data structures, input handling, resource cleanup, and edge collisions.\n- Highlight frame-rate or save-compatibility risks."
        },
        "implement": {
          "enabled": true,
          "text": "- Avoid unnecessary allocations inside per-frame update loops and keep logic decoupled from presentation.\n- Verify core gameplay interactions and report measured checks."
        }
      },
      "compatibility": {
        "requiresPlanFileTools": true,
        "authoredModels": []
      }
    },
    {
      "id": "plugin-ext-dev",
      "name": "Plugin & Extension Dev",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["plugin dev", "build extension", "plugin feature"],
      "whenToUse": "Build or maintain desktop plugins, editor extensions, import/export flows, and localized UIs",
      "routingOverride": {
        "planMode": "inherit",
        "implementMode": "inherit",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- Check official extension guidelines and permission boundaries first.\n- Clarify config migration needs, translation scope, and verification steps."
        },
        "plan": {
          "enabled": true,
          "text": "- Cover input validation, empty/error states, translations, and cross-platform compatibility.\n- Ensure existing config safety and packaging checks remain intact."
        },
        "implement": {
          "enabled": true,
          "text": "- Update related translations and targeted tests without adding unneeded dependencies or local paths.\n- Run build and checks, then summarize modified files and results."
        }
      },
      "compatibility": {
        "requiresPlanFileTools": true,
        "authoredModels": []
      }
    },
    {
      "id": "arch-refactor",
      "name": "Refactor & Performance",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["refactor code", "optimize perf", "clean architecture"],
      "whenToUse": "Restructure code, split modules, or improve performance without changing external behavior",
      "routingOverride": {
        "planMode": "inherit",
        "implementMode": "inherit",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- Define the refactoring goal and unchanged public behavior boundaries upfront.\n- For performance work, capture baseline timings or bottleneck evidence first."
        },
        "plan": {
          "enabled": true,
          "text": "- List affected callers, module boundaries, reversible incremental steps, and regression checks.\n- Avoid unrelated style churn."
        },
        "implement": {
          "enabled": true,
          "text": "- Preserve public APIs and behavior, apply incremental edits, and run before/after tests.\n- Report concrete measured improvements or simplifications."
        }
      },
      "compatibility": {
        "requiresPlanFileTools": true,
        "authoredModels": []
      }
    }
  ]
}
```

### 3.2 Google Colab 4-Tier Image & Video Presets (MiniMax H3 L1–L4)

#### 3.2.1 Hardware Tiers & Trigger Phrases

| Tier | Preset Name | Trigger Phrases | Preferred GPU | Auto-Fallback Chain | Best For |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **L1** | MiniMax H3 Quick Image (L1 Draft) | `h3 quick image`, `h3 draft image` | `L4` | `T4 High-RAM` → `T4` | Fast composition drafts while saving CU. |
| **L2** | MiniMax H3 Image Polish (L2 HD) | `h3 hd image`, `h3 polish image` | `A100` | `G4` → `L4` | High-resolution image polishing. |
| **L3** | MiniMax H3 Video Preview (L3 Storyboard) | `h3 video preview`, `h3 storyboard video` | `A100 High-RAM` | `A100` → `G4` | Quick motion & storyboard checks. |
| **L4** | MiniMax H3 Final Video (L4 Flagship) | `h3 hd video`, `h3 final video` | `H100` | `A100 High-RAM` → `A100` → `L4` | Final flagship video renders saved directly to Drive. |

#### 3.2.2 Copy-Paste JSON

Import path: **Colab → Quick Presets → Import JSON** (enable Colab in **CLI Tools** first)

```json
{
  "format": "model-scheduler-colab-presets-v1",
  "presets": [
    {
      "id": "preset-h3-img-draft",
      "name": "MiniMax H3 Quick Image (L1 Draft)",
      "enabled": true,
      "keywords": ["h3 quick image", "h3 draft image", "use minimax-h3 img-draft"],
      "accelerator": "L4",
      "highMem": false,
      "autoFallback": true,
      "fallbackChain": [
        { "accelerator": "T4", "highMem": true },
        { "accelerator": "T4", "highMem": false }
      ],
      "fallbackPolicy": { "mode": "any", "maxAttempts": 2, "maxDurationSec": 60, "retryIntervalSec": 15 },
      "lifecycle": "persistent",
      "sessionName": "mm-h3-img-draft",
      "confirmBeforeStart": true,
      "confirmSavePathBeforeRun": true,
      "autoSaveEveryRound": true,
      "outputMode": "drive_resumable",
      "driveFolderId": "",
      "localOutputDir": "outputs/h3-img-draft",
      "taskPrompt": "Use for quick composition drafts; save outputs to /content/outputs/ and upload to Google Drive after each round."
    },
    {
      "id": "preset-h3-img-pro",
      "name": "MiniMax H3 Image Polish (L2 HD)",
      "enabled": true,
      "keywords": ["h3 hd image", "h3 polish image", "use minimax-h3 img-pro"],
      "accelerator": "A100",
      "highMem": false,
      "autoFallback": true,
      "fallbackChain": [
        { "accelerator": "G4", "highMem": false },
        { "accelerator": "L4", "highMem": false }
      ],
      "fallbackPolicy": { "mode": "any", "maxAttempts": 2, "maxDurationSec": 60, "retryIntervalSec": 15 },
      "lifecycle": "persistent",
      "sessionName": "mm-h3-img-pro",
      "confirmBeforeStart": true,
      "confirmSavePathBeforeRun": true,
      "autoSaveEveryRound": true,
      "outputMode": "drive_resumable",
      "driveFolderId": "",
      "localOutputDir": "outputs/h3-img-pro",
      "taskPrompt": "Use for high-resolution image polishing; save outputs to /content/outputs/ and upload to Google Drive after each round."
    },
    {
      "id": "preset-h3-vid-preview",
      "name": "MiniMax H3 Video Preview (L3 Storyboard)",
      "enabled": true,
      "keywords": ["h3 video preview", "h3 storyboard video", "use minimax-h3 vid-preview"],
      "accelerator": "A100",
      "highMem": true,
      "autoFallback": true,
      "fallbackChain": [
        { "accelerator": "A100", "highMem": false },
        { "accelerator": "G4", "highMem": false }
      ],
      "fallbackPolicy": { "mode": "any", "maxAttempts": 2, "maxDurationSec": 60, "retryIntervalSec": 15 },
      "lifecycle": "persistent",
      "sessionName": "mm-h3-vid-preview",
      "confirmBeforeStart": true,
      "confirmSavePathBeforeRun": true,
      "autoSaveEveryRound": true,
      "outputMode": "drive_resumable",
      "driveFolderId": "",
      "localOutputDir": "outputs/h3-vid-preview",
      "taskPrompt": "Use for video storyboard previews; save outputs to /content/outputs/ and upload to Google Drive after each round."
    },
    {
      "id": "preset-h3-vid-master",
      "name": "MiniMax H3 Final Video (L4 Flagship)",
      "enabled": true,
      "keywords": ["h3 hd video", "h3 final video", "use minimax-h3 vid-master"],
      "accelerator": "H100",
      "highMem": false,
      "autoFallback": true,
      "fallbackChain": [
        { "accelerator": "A100", "highMem": true },
        { "accelerator": "A100", "highMem": false },
        { "accelerator": "L4", "highMem": false }
      ],
      "fallbackPolicy": { "mode": "any", "maxAttempts": 2, "maxDurationSec": 60, "retryIntervalSec": 15 },
      "lifecycle": "persistent",
      "sessionName": "mm-h3-vid-master",
      "confirmBeforeStart": true,
      "confirmSavePathBeforeRun": true,
      "autoSaveEveryRound": true,
      "outputMode": "drive_resumable",
      "driveFolderId": "",
      "localOutputDir": "outputs/h3-vid-master",
      "taskPrompt": "Use for flagship high-resolution final video renders; save outputs to /content/outputs/ and upload to Google Drive after each round."
    }
  ]
}
```

### 3.3 Lightweight Default General Prompts

#### 3.3.1 When to Use This

If you want a clean baseline **only when no scenario preset matches**, expand **Default General Prompts** at the bottom of the Scenario Presets drawer and import:

#### 3.3.2 Copy-Paste JSON

```json
{
  "format": "model-scheduler-stage-prompts-v1",
  "stagePrompts": {
    "overall": {
      "enabled": true,
      "text": "- Verify official documentation and version constraints for third-party libraries or APIs.\n- Define clear target files and measurable acceptance criteria before detail planning."
    },
    "plan": {
      "enabled": false,
      "text": ""
    },
    "implement": {
      "enabled": true,
      "text": "- Implement every item from the specification without skipping error handling or edge cases.\n- Run targeted checks and report exact results before finishing."
    }
  }
}
```

---

## 4. Import, Export, AI-Assisted Customization & Live Testing

### 4.1 How to Import & Export JSON Presets

#### 4.1.1 One-Click Import (Merge vs. Replace)

1. Copy any JSON block from [Section 3](#3-ready-to-import-json-preset-library).
2. Open **Routing & Quotas → Scenario Presets & Stage Prompts → Import JSON** (or **Colab → Quick Presets → Import JSON**).
3. Choose **Merge (recommended)** to update matching IDs while keeping other presets, or **Replace** to swap the entire list.
4. Paste the JSON (or pick a `.json` file) and click **Confirm Import**. Duplicate or overlapping keywords across presets are caught automatically.

#### 4.1.2 Single-Preset Sharing & Full Export

- Click **Export** on any row to share one preset as `.json`.
- Click **Export All** in the toolbar to save your full preset set.

### 4.2 Let AI Generate Presets or Calibrate Models for You

#### 4.2.1 Generate Custom Presets With "Copy AI Template" (Paste the Whole Reply)

1. Click **Copy AI Template** — your active model queues, routing modes, and existing preset IDs/keywords are automatically embedded so collisions are avoided.
2. Paste the template into any web-enabled AI chat and describe your workflows (e.g., React UI components, Python data pipelines, docs audits). The template instructs the AI to check up-to-date official guidance for your current models and flag rules that don't belong in read-only planning.
3. **Paste the AI's entire reply straight into Import JSON** — no need to strip surrounding prose! Model Scheduler extracts and validates the ````json` block automatically.

#### 4.2.2 Refresh Old Presets With "AI Calibrate"

Whenever you swap models or import someone else's preset, you may see **Calibrate advised** or **Model mismatch · Fallback**:

1. Click **AI Calibrate** on that preset row.
2. Send the copied prompt to AI, then paste the returned block into **Import JSON** using **Merge** mode to update the preset cleanly in place.

### 4.3 Quick Prompts to Test Your Setup Right Away

#### 4.3.1 Three Ready-to-Send Prompts

(If **Global Takeover** is enabled, you can omit `Use Model Scheduler`.)

- **Debug & Bugfix**:
  > `Use Model Scheduler to debug why this project fails on startup, propose a minimal fix, and verify tests.`
- **Game Feature Dev**:
  > `Use Model Scheduler for game dev: add a dash ability with cooldown and brief invincibility frames.`
- **Colab L1 Quick Draft** (when Colab is enabled and signed in):
  > `Use h3 quick image to generate a rainy cyberpunk cafe concept draft.`

#### 4.3.2 Verify the Match in Chat & "Traces & Diagnostics"

- When a preset matches, the assistant briefly states the matched preset name (other presets' bodies are never loaded).
- Open **Traces & Diagnostics** to inspect the **`Preset: ...`** badge on the run card—and **`Fallback used`** (hover for details) if a preferred model wasn't available.

---

## 5. FAQ & Privacy / Safety

### 5.1 Will a missing or rate-limited preferred model break my task?

**No.** Scenario model and mode preferences are soft hints. If a preferred model isn't configured, is disabled, has no usable keys, is cooling down, or the queue has only one slot, Model Scheduler falls back smoothly to your global queue and notes it transparently in run history.

### 5.2 Can exported JSON files leak keys or personal info?

**No.** Full backups, scenario presets, and Colab presets never include API keys, system tokens, Google credentials, or local usernames/paths—and imports actively reject accidentally pasted secret fragments.

### 5.3 Compliance & Account Safety Commitments

- Runs 100% locally using your own subscriptions, API keys, and official CLIs—never sharing accounts or extracting tokens.
- Restricted CLI-only groups enforce official CLI protection automatically.
- Google Colab auto-fallback uses gentle backoff and hard retry caps, stopping immediately on timeout, auth, or abuse signals; Google Drive direct upload uses minimal permissions without placing tokens inside the cloud VM.
