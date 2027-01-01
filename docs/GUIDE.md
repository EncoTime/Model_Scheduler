# Model Scheduler Feature & Configuration Guide

<p align="center">
  <a href="../README.md">← Back to README</a> · <a href="./GUIDE.zh-CN.md">简体中文</a> · <strong>English</strong> · <a href="./TEMPLATES.md">🧩 Preset &amp; Template Library</a>
</p>

> This guide walks you through every tab, button, input field, and ready-to-import JSON preset in **Model Scheduler** using plain, user-friendly language. Whether you just installed the plugin or want to craft tailored workflows for different tasks, use the table of contents below to jump right in.

---

## Table of Contents

- [1. 3-Minute Quick Start](#1-3-minute-quick-start)
  - [1.1 Four-Step First-Run Loop](#11-four-step-first-run-loop)
  - [1.2 Top Status Bar & Common Controls](#12-top-status-bar--common-controls)
- [2. Complete Walkthrough of All 11 Tabs](#2-complete-walkthrough-of-all-11-tabs)
  - [2.1 Quotas (Live Balances & Adaptive API Grid)](#21-quotas-live-balances--adaptive-api-grid)
  - [2.2 Routing (Queues, Dual Switches & Scenario Presets)](#22-routing-queues-dual-switches--scenario-presets)
  - [2.3 Providers & Models](#23-providers--models)
  - [2.4 API Keys (Key Pools, Rotation & Auto-Grouping)](#24-api-keys-key-pools-rotation--auto-grouping)
  - [2.5 CLI Tools (Official Coding CLI Manager)](#25-cli-tools-official-coding-cli-manager)
  - [2.6 Colab Workbench (Optional Cloud GPU / TPU)](#26-colab-workbench-optional-cloud-gpu--tpu)
  - [2.7 Triggers (On-Demand vs. Global Takeover)](#27-triggers-on-demand-vs-global-takeover)
  - [2.8 Stats (Token Trends, Session Breakdown & Range Cleanup)](#28-stats-token-trends-session-breakdown--range-cleanup)
  - [2.9 Backup (Secret-Free Config Migration)](#29-backup-secret-free-config-migration)
  - [2.10 Traces & Diagnostics (History, Logs & Updates)](#210-traces--diagnostics-history-logs--updates)
  - [2.11 Language](#211-language)
- [3. Ready-to-Import JSON Preset Library (Links)](#3-ready-to-import-json-preset-library-links)
  - [3.1 Engineering Scenario Presets (6-Preset Starter Pack + 4 Extensions)](#31-engineering-scenario-presets-6-preset-starter-pack--4-extensions)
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

1. **Open the console**: Go to **Plugins → Model Scheduler** in the Antigravity desktop sidebar (or the left sidebar / right companion tab in DeepSeek Harness, or type `/ms` in OpenCode, Pi, or Hermes). You can also simply say `Open Model Scheduler console` in chat.
2. **Connect 1–2 providers**: Add your preferred provider in **Providers & Models**, then add an API key in **API Keys** (balances and available models refresh automatically). If you already use an official coding CLI (Antigravity, Codex, OpenCode, DeepSeek, Pi), your built-in quota works immediately without extra keys.
3. **Arrange your queues & import presets**: Check live balances in **Quotas**, then open **Routing** to order your **Detail Planning** and **Implementation** queues and copy the ready-to-import [6-Preset Core Starter Pack](./TEMPLATES.md#21-one-click-import-6-preset-core-starter-pack-recommended) from the template library.
4. **Try one prompt**: Say `Use Model Scheduler to diagnose error: find why this project fails to start and fix it` and watch it match **Systematic Debug** automatically.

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
- **Active-run config lock**: While a planning or coding task is running, a top banner appears and temporarily locks changes to queues, providers, keys, CLI setup, Colab edits, and imports so in-progress runs stay consistent. Click **View Runs / Abort** to monitor or cancel anytime.

---

## 2. Complete Walkthrough of All 11 Tabs

### 2.1 Quotas (Live Balances & Adaptive API Grid)

![Annotated Quotas Dashboard](./images/guide-quotas-en.png)

> Red callouts in the image: ① 6-dot drag handle to reorder quota cards ② Card-level refresh button with cooldown ③ Adaptive **API Provider Balances** grid & `?` layout rules tip

#### 2.1.1 Built-In Quota Cards & Drag Reordering

Each connected quota source renders its own card with an independent refresh button and cooldown, while unauthenticated or unused channels stay hidden automatically until signed in:

- **Built-in quota cards** (Antigravity / OpenAI Codex / OpenCode Go / DeepSeek Harness): Remaining percentages for 5-hour, weekly, and monthly windows with reset countdowns (Codex shows your signed-in ChatGPT/API mode and usage windows automatically when running on Codex).
- **Drag & keyboard reordering**: Use the 6-dot handle on the left of each card (or `↑`/`↓` keys when focused) to pin your preferred cards at the top. Your order persists across restarts while preserving hidden cards' slots.
- **Google Colab card** (when enabled): Balance in compute units (CU), hourly burn rate, active session count, estimated hours remaining, and a **Manage Runtimes →** shortcut.

#### 2.1.2 Adaptive "API Provider Balances" Grid

The **API Provider Balances** card unifies enabled API-key providers that support balance queries (such as DeepSeek, OpenRouter, Kimi, MiniMax Token Plan, and balance-capable multi-group relays—providers without balance APIs are hidden automatically) with a rule-driven adaptive layout—click the **`?`** icon beside the title to review layout rules anytime:

- **Balance only, 4 per row**: Each card shows just the provider name and its current balance (e.g., `Remaining $86.70`). Usage bars, used/total amounts, and group chips are gone, so up to 4 cards fit on each row. The amount badge turns yellow or red when the balance runs low.
- **Horizontal-first & responsive**: With fewer than 4 providers, cards line up in a single row that spans the full width; narrower panels automatically drop to 3 / 2 / 1 columns, and long lists switch to compact spacing.
- **Minimalist filter & search**: When cards exceed the scroll height budget, an inline **All / Issues & Low** filter and live search input appear automatically.
- **2D drag & keyboard reorder**: Drag any provider card (or use arrow keys) to customize display order. Unlimited tokens display clearly as **Unlimited**.

---

### 2.2 Routing (Queues, Dual Switches & Scenario Presets)

![Annotated Routing Overview](./images/guide-routing-overview-en.png)

> Red callouts in the image: ① Top update & refresh bar ② Scheduling mode & concurrency controls ③ Drag handle to reorder slots ④ Scenario Presets & Stage Prompts drawer ⑤ Failover Parameters drawer

#### 2.2.1 Independent Dual Switches (DSH, OpenCode, Codex, Pi & Hermes)

On **DeepSeek Harness**, **OpenCode**, **OpenAI Codex**, **Pi Coding Agent**, and **Hermes Agent**, two independent switches sit at the top of the **Routing** tab (Antigravity keeps the standard multi-model workflow only, strictly following platform guidelines):

- **Detail Planning & Implementation**: Controls the 4-step multi-model planning and coding workflow.
- **Connect to Main Chat Model**: Exposes **Auto Failover** and your configured pay-as-you-go providers directly in your app's chat model picker via a local loopback failover queue. Turn either switch on independently, or enable both together. On **Codex** and **Hermes**, an inline **Local Gateway Sync** bar lets you explicitly sync or cleanly restore your local config with automatic backups.

#### 2.2.2 Detail Planning & Implementation Queues

Two side-by-side queues represent the two core engineering steps:

- **Detail Planning (left)**: Read-only inspection and file-level planning without modifying any source files.
- **Implementation (right)**: Makes the scoped edits in your workspace and runs checks—automatically handing off in-progress changes to the next backup slot if a provider hits a limit or fails.

#### 2.2.3 Comparing the 4 Scheduling Modes

Switch modes anytime from the dropdown on each queue header (and pick concurrency / model count 2–4 beside it):

| Mode | Queues | How It Works | Best For |
| :--- | :--- | :--- | :--- |
| **Failover** | Planning / Implementation | Uses slot `#1` first and automatically falls back to `#2`, `#3` on rate limits, low quota, or errors. | Everyday coding, saving quota, maximum reliability. |
| **Parallel** | Planning / Implementation | Splits independent, non-overlapping subtasks across different providers at the same time. | Large features, multi-module updates, batch tests. |
| **Race** | Planning | Sends the task to multiple models simultaneously, picks the first valid answer, and cancels the rest. | Urgent plans or fluctuating provider latency. |
| **Ensemble** | Planning | Asks 2–4 different models for separate plans so your main agent can compare facts and combine the best parts. | Critical architecture, tough bugs, high-risk refactors. |

#### 2.2.4 Slot Controls & "+ Add Slot" Fields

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

#### 2.2.5 Scenario Presets & Stage Prompts

![Annotated Scenario Presets Panel](./images/guide-scenario-presets-en.png)

> Red callouts in the image: ① Copy AI Template ② Import JSON ③ New Preset ④ Per-preset Calibrate button ⑤ Folded Default General Prompts

Directly below **Detail Planning** and **Implementation**, the **Scenario Presets & Stage Prompts** drawer starts collapsed and empty (zero overhead) and remembers whether you left it open or collapsed across saves and reopens. It lets you maintain up to **12** task-specific presets that stay isolated from each other—only the single matched preset is loaded for a given task.

- **Toolbar Buttons**

| Button | What Happens When Clicked | Best Used For |
| :--- | :--- | :--- |
| **Info `!`** | Opens a concise card explaining matching order and automatic fallback. | Quick first-time check. |
| **Calibrate All** | Automatically calibrates and saves every preset needing adaptation in one click while keeping the drawer open. | Best right after swapping models or editing your queue. |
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
| **Calibrate** | Automatically repairs and saves missing preferred models, downgraded modes, HTTP-only Stage 2 file-tool warnings, and stale authored model snapshots against your live routing queue. To have AI revise prompt prose as well, click **Copy AI Calibrate Prompt** inside the preset editor footer. |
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
  - All 3 switches default to OFF, and the drawer also remembers its open/collapsed state. Applies **only when no scenario preset matches**—matched presets never stack with default prompts, preventing conflicting instructions.

![Annotated Scenario Preset JSON Import Drawer](./images/guide-scenario-import-en.png)

> Red callouts in the image: ① Import mode (`Merge` / `Replace`) ② Paste box (accepts raw JSON or full AI replies) ③ Confirm Import button

#### 2.2.6 Failover Parameters (Ranges & Purpose)

| Parameter | Range | Default | Effect |
| :--- | :--- | :--- | :--- |
| **Reserve Threshold (%)** | `0`–`50` | `5` | Skips an Antigravity quota group once remaining quota drops below this percentage (unless AI credit overages are enabled). `0` disables early switching. |
| **Quota Cache (sec)** | `30`–`3600` | `120` | How long background quota results are reused to avoid rate limits. Manual refresh always fetches fresh data. |
| **429 Cooldown (sec)** | `5`–`3600` | `60` | Temporary pause duration after a rate-limit response (longer server-specified waits take precedence). |
| **5xx / Timeout Cooldown (sec)** | `5`–`1800` | `30` | Temporary pause after server errors, network drops, or timeouts. |
| **Max Provider Switches** | `1`–`10` | `5` | Upper cap on how many backup providers a single run will try before returning an error. |
| **Max Key Retries per Provider** | `1`–`10` | `3` | Maximum API key retries inside one provider pool before moving to the next provider. |

---

### 2.3 Providers & Models

![Annotated Providers & Models Tab](./images/guide-providers-models-en.png)

> Red callouts in the image: ① Provider pills (DeepSeek selected as example; click + to add more) ② Jump to `API Keys →` ③ `Fetch Models` button ④ Model picker footer (`Save Selection` + `Select All` / `Clear Selected`)

#### 2.3.1 Adding From 33 Built-In Presets or Custom Endpoints

Click **`+`** beside the provider pills to search and add from **33 ready-made provider presets** (such as DeepSeek, OpenAI, Kimi, MiniMax, coding plans, and multi-group relay channels) or choose **Custom Provider** for any compatible endpoint.

#### 2.3.2 Provider Settings, Official Endpoints & Sandbox Options

| Field / Button | What to Enter / Pick | Tips |
| :--- | :--- | :--- |
| **Base URL** + **Copy URL** | API root URL (e.g. `https://api.deepseek.com/v1`). | Some presets include 1-click official primary/backup endpoint toggles with automatic network failover; never paste a web console URL as the API endpoint. |
| **Protocol** | API wire format (`Chat Completions`, `Responses API`, `Anthropic Messages`, `Gemini Native`). | Auto-filled for built-in presets. |
| **Default Model ID** | Fallback model used when a queue slot leaves its model blank. | Pick from your saved list or type manually. |
| **Timeout (sec)** | `30`–`1800` (default `300`). | Raise slightly for large planning or refactoring jobs. |
| **Planning / Implementation Sandbox** | Planning stays read-only; Implementation allows workspace edits. | Recommended defaults protect files during planning. |
| **API Keys →** | Jumps straight to this provider's pool in the **API Keys** tab. | Handy right after saving a new provider. |
| **Delete Provider** | Removes a custom/added provider (built-in Antigravity is protected). | Remove queue slots referencing it afterward if needed. On Hermes Agent (no pre-bound default provider), this tab opens directly to **+ Add Provider**. |

#### 2.3.3 3-Column Model Picker & Bulk Select / Clear Buttons

- **Fetch Models**: Pulls the live model list into local cache (multi-group channels add group filter pills).
- **Filter models...**: Filters the responsive 3/2/1-column equal-height card grid live; hover any model to inspect its full ID.
- **Footer actions**:
  - **Save Selection** (left primary button): Persists your checkbox changes.
  - **Select All Models / Clear Selected** (right gray secondary buttons): Quickly select or clear all items. When a search filter or single group is active, labels automatically switch to **Select Filtered / Clear Filtered** and update the top **`Cached X · Selected Y`** counter live.

---

### 2.4 API Keys (Key Pools, Rotation & Auto-Grouping)

![Annotated API Keys Tab](./images/guide-keys-en.png)

> Red callouts in the image: ① Add button (auto-fetches balance & models) ② Expand Bulk Import ③ Rotation mode toggle (`Ordered` / `Round Robin`) ④ Per-key reorder, Test, Disable, Reset & Delete actions

#### 2.4.1 Single Add, Bulk Import Formats & Auto-Sync

- **Single key**: Using DeepSeek as an example, enter a remark (e.g. `Primary Key`) and API key (`sk-...`), then click **Add**. Balance, usage, and available models sync automatically following provider compliance limits.
- **Bulk import**: Expand **Bulk Import** and paste one entry per line:
  - Key only: `sk-xxxx`
  - With label: `My Label | sk-yyyy`
- **Single-account channels**: OpenCode Go accepts at most 1 personal API key to keep accounts separated.

#### 2.4.2 Rotation Modes & Per-Key Actions

- **Query Balance**: Refreshes balance/quota info across all keys in the current pool.
- **Ordered vs Round Robin**: **Ordered** stays on `#1` until cooldown/exhaustion (drag to reorder); **Round Robin** spreads requests evenly across healthy keys.
- **Row actions**: **Test** (verifies connectivity and latency; restricted CLI-only groups check usage safely without probing the gateway), **Disable/Enable**, **Reset** (clears cooldown), and **Delete**.

#### 2.4.3 Optional Console Binding & Multi-Group Keys (Multi-Group Relay Presets)

- For multi-group relay channels, open **Console Account Binding (Optional)** and enter your console URL, **User ID**, and **System Access Token** (from your console's Security Settings), then click **Save & Auto-Detect**. This matches each key's exact groups and displays your account total balance (including unlimited-quota tokens).
- Keys assigned to multiple groups (e.g. `codex` + `deepseek-officially`) appear in the **Shared Multi-Group** section. Click the group dropdown to search and multi-select groups—**click anywhere outside to close it**. Mixed restricted + general groups automatically enforce official-CLI safety when models overlap.

---

### 2.5 CLI Tools (Official Coding CLI Manager)

![Annotated CLI Tools Tab](./images/guide-clis-en.png)

> Red callouts in the image: ① Detect All button ② One-click Install / Upgrade button ③ Show Google Colab toggle ④ 6-dot drag handle to reorder CLIs ⑤ Hidden CLIs tray button

- **Install logs collapse automatically**: Clicking Install / Upgrade expands a live install log under the card. Model Scheduler keeps tracking the job, and **once the install or update succeeds the log collapses on its own** so the card returns to its compact state (failed installs keep the log open so you can see why).

#### 2.5.1 One-Click Detect, Install, Upgrade & Uninstall

- **Detect All / Check Updates**: Scans installed official CLIs (Antigravity, Google Colab, Codex, Claude Code, OpenCode, DeepSeek Harness, Pi) and checks latest available versions.
- **Install / Upgrade / Reinstall**: Runs the official installer in the background with expandable live logs.
- **Detect / Uninstall**: Re-checks a single CLI or uninstalls it with a two-step confirmation button.

#### 2.5.2 Reorder CLIs & Hide the Ones You Don't Use

- **Drag to reorder**: Drag the 6-dot handle to the left of each CLI card title up or down, or focus the handle and press `↑` / `↓`. The order is saved automatically.
- **Hide a CLI**: Click **Hide** at the end of a card's button row. The CLI leaves the list and is collected under the **Hidden CLIs · N** button at the top right.
- **Show it again**: Open **Hidden CLIs · N** and click **Show** next to any CLI, or **Show all** when several are hidden. Hiding only affects this page—it never uninstalls the tool or changes routing.

#### 2.5.3 Homebrew Preference, Custom Paths & Colab Toggle

- **Manage via Homebrew** (macOS): Applies to newly installed or reinstalled CLIs; upgrades always preserve the original installation method.
- **Custom Path**: Expand to enter a full executable path when a CLI lives outside your default path (leave blank to auto-detect).
- **Show in "Quotas" (Google Colab card)**: Off by default. Turn it on to reveal the **Colab** tab and balance card immediately.

---

### 2.6 Colab Workbench (Optional Cloud GPU / TPU)

![Annotated Colab Quick Presets Tab](./images/guide-colab-presets-en.png)

> Red callouts in the image: ① Subtabs (`Runtimes & Exec`, `Quick Presets`, `Files & Settings`) ② Copy AI Template ③ Import JSON ④ Auto-fallback switch

#### 2.6.1 Top Balance Overview & Account Strip

Shows compute unit (CU) balance (amber **Low Balance** badge below your threshold), hourly burn rate, active session count, estimated hours left, and your signed-in Google account with a confirmed **Sign Out** button.

#### 2.6.2 Subtab 1: Runtimes & Exec

- **Active Runtimes**: Displays each session's hardware, **uptime**, and **estimated CU consumed** (honestly notes shared billing when multiple sessions run), plus **Open in Browser**, **Copy SSH**, **Restart Kernel**, and **Stop / Stop All**. Before stopping, it scans `/content` for large model weights or recent outputs to warn against accidental data loss.
- **New Runtime**: Optional session name, hardware tier (`CPU`, `T4`, `L4`, `G4`, `A100`, `H100`, `V5E1`, `V6E1`), **High-RAM** (`CPU`/`T4`/`A100` only), and optional **Auto-Fallback** with cancel support.
- **Remote Code Exec**: Runs Python snippets against a named runtime with selectable timeout (30s–300s) and live cancel.

#### 2.6.3 Subtab 2: Quick Presets (Field Reference)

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

#### 2.6.4 Subtab 3: Files & Settings

- **Remote Files**: Browse `/content`, upload directly to Google Drive, copy paths, or delete with two-step confirmation.
- **Monitoring Settings**: Auth mode (OAuth2 or Google Cloud ADC), low-balance alert (CU), idle warning minutes, and idle auto-stop minutes.
- **Google Drive Direct Upload**: Sends large outputs straight from Colab to Drive without touching your local bandwidth. You can authorize a **separate Google account** for Drive independently of your Colab billing account; once authorized, the console auto-refreshes to **Ready**.

---

### 2.7 Triggers (On-Demand vs. Global Takeover)

![Annotated Triggers Tab](./images/guide-triggers-en.png)

> Red callouts in the image: ① Trigger mode (`Keyword Trigger` / `Global Takeover`) ② Native Orchestrator auto-yield switch ③ Add custom trigger button

#### 2.7.1 Keyword Trigger vs. Global Takeover

- **Keyword Trigger (default)**: Model Scheduler steps in **only** when your message contains an active trigger phrase (default `Model Scheduler`). Scenario presets also match **only after** a trigger phrase activates the workflow.
- **Global Takeover**: Automatically routes coding, debugging, and code analysis tasks—while casual Q&A, plain docs, or explicit opt-outs stay on your default model.

#### 2.7.2 Independent Native Orchestrator Auto-Yield Switches

Each trigger mode has its own **auto-yield switch** (both ON by default). When ON, switching to Antigravity's native Orchestrator mode yields cleanly without conflict.

#### 2.7.3 Multilingual Custom Trigger Phrases

Add phrases in any language (1–60 chars, up to 20 total). The built-in `Model Scheduler` trigger cannot be deleted but can be toggled on/off. Changes apply in **new conversations**.

---

### 2.8 Stats (Token Trends, Session Breakdown & Range Cleanup)

![Annotated Stats Tab](./images/guide-stats-en.png)

> Red callouts in the image: ① 8 time-range presets (`5m` to `1Y`) ② Range-based data cleanup trigger ③ Stacked input/output trend chart & provider/model breakdown ④ Per-session (`conversationId`) task drill-down

#### 2.8.1 Eight Time Windows, Actual Usage Accounting & Platform Scope

- **8 Time Windows**: Switch instantly between **5m / 15m / 1h / 6h / 12h / 1d / 1M / 1Y**. Four KPI cards summarize total tokens (with period-over-period delta), input tokens (with cache reads), output tokens (with reasoning tokens), and active sessions/tasks.
- **Actual Usage Accounting**: Accumulates all real tokens incurred across every executed attempt, including retries, failover hops, and race/ensemble branches.
- **Stage & Multi-Model Attribution**: A compact stage summary strip sits in the toolbar alongside stage filter pills. Under **All**, each **Provider · Model** bar shows its per-stage breakdown, and multi-model tasks (ensemble / race / parallel / failover) list per-model split chips directly in the session task table.
- **Platform Scope**:
  - On **Google Antigravity**, for compliance reasons Model Scheduler never reads or probes Antigravity's native main conversation usage—a compact `!` compliance info-tip next to the toolbar stage filter clarifies that only plugin-dispatched tasks are counted, with **All / Detail Plan / Implement** stage filtering.
  - On **DeepSeek Harness / OpenCode / Codex / Pi / Hermes**, stage filters adapt automatically to your active routing switches and recorded history (**All / Detail Plan / Implement / Main Chat**), letting you combine or isolate plugin-routed main chat calls and workflow stages.

#### 2.8.2 Session-Level (`conversationId`) & Per-Task Drill-Down

- The lower master-detail panel groups usage by `conversationId` on the left (with live search, copyable session ID, and sorting by **Most Tokens** or **Most Recent**).
- Selecting any session displays its per-task breakdown table on the right—showing stage/source badge, provider & model, attempt count, duration, input/output/total tokens, and timestamp.

#### 2.8.3 Range-Based Local Data Cleanup

- Click **Clear Data** to open the cleanup drawer with 4 modes: **Last (`5m`–`1M`)**, **Older than (`1d`–`90d`)**, **Custom Start/End Range**, or **Clear All**.
- Every selection runs a live preview showing how many events will be deleted and how many remain before you confirm. Clearing stats only affects local token statistics and never removes config or run history.

---

### 2.9 Backup (Secret-Free Config Migration)

#### 2.9.1 Generate & Download Backup

Click **Generate Backup** to create a version-tagged JSON snapshot, then **Copy** or **Download JSON**.

#### 2.9.2 Verified Import & Local Items Always Preserved

Pick a `.json` file or paste backup JSON and click **Verify & Import**. API keys, tokens, and local token statistics are **never** exported or overwritten; your local **language preference** is always kept local, and local Colab presets are preserved if a backup omits them. Older versions safely reject backups from newer versions.

---

### 2.10 Traces & Diagnostics (History, Logs & Updates)

![Annotated Traces & Diagnostics Tab](./images/guide-runs-backup-en.png)

> Red callouts in the image: ① Conversation list ② Trace chain, preset badge & modified files ③ Copy redacted diagnostics button

#### 2.10.1 Run History, Scenario Preset Badges, Files & Token Counts

- Left sidebar groups runs by conversation (workspace name, stage dots, time, duration); click a conversation ID to copy it.
- Right cards show stage (`plan`, `implement`, non-AGY `chat`, plus `colab` and `policy` traces when present), mode, **preset badge** (e.g. `Preset: Debug & Bugfix`), **`Fallback used`** badge when a preferred model wasn't available (hover for details), attempt trace chain, `TTFB`, `tok/s`, cache hit rate, reasoning share, wasted tokens, key slot index, cooldown duration, modified/out-of-scope files, and token counts.
- Click **View Logs** on any run card to expand the logs drawer and filter directly to that run (with a clearable filter badge).
- Below the workbench, a collapsible **Auto Diagnostics Insights** card highlights recurring failures, slow slots, truncations, preset fallbacks, wasted tokens, low cache hit rate, and high reasoning share locally with zero LLM cost.
- Running tasks show **Abort Run** / **Abort All** buttons.

#### 2.10.2 Logs & Redacted Diagnostics

- **Diagnostics**: Copies a safe report with **zero API keys, zero prompt text, and zero local paths**, including up to 40 enriched recent traces, `token-stats` summary, aggregated `warn`/`error` log issues, and deterministic insights for troubleshooting and tuning.
- **Logs**: Toggle logging, filter by level (`info`/`warn`/`error`) or category, adjust retention hours, or clear logs.

#### 2.10.3 GitHub Update Source & Verified In-App Upgrades

Expand the updater card at the bottom to check GitHub releases, configure a custom `owner/repo` source, and run checksum-verified background updates. On Hermes Agent, updates are managed directly via `hermes plugins update model-scheduler` (no in-app update button).

---

### 2.11 Language

#### 2.11.1 Sync App Language & English Fallback

Defaults to **Sync App Language**, updating live whenever your app language changes. Unsupported app languages fall back automatically to **English**.

#### 2.11.2 Manual Selection (6 Built-In Languages)

Switch manually anytime between **简体中文, English, 日本語, 한국어, Русский, and Latina**. Your choice stays local and is never overwritten by backups.

---

## 3. Ready-to-Import JSON Preset Library (Links)

> To keep this UI guide focused and easy to scan, all copy-paste JSON blocks live in the standalone **[🧩 Preset & Template Library](./TEMPLATES.md)**. Every block is verified against the real import validators with **zero secrets, zero model lock-in, and out-of-the-box compatibility**.

### 3.1 Engineering Scenario Presets (6-Preset Starter Pack + 4 Extensions)

#### 3.1.1 Core Starter Pack (Recommended One-Click Import)

Copy the **[2.1 6-Preset Core Starter Pack](./TEMPLATES.md#21-one-click-import-6-preset-core-starter-pack-recommended)** (leaves 6 custom slots free and avoids host-budget truncation), or jump to any standalone single preset for **Merge** import:

| Order | Preset Name | Trigger Keywords | Direct Link |
| :--- | :--- | :--- | :--- |
| `#1` | Security & ToS Audit | `compliance` / `tos audit` / `security audit` | [Copy JSON →](./TEMPLATES.md#221-security--tos-audit) |
| `#2` | Deep Code Audit | `deep audit` / `convergent fix` | [Copy JSON →](./TEMPLATES.md#222-deep-code-audit) |
| `#3` | Systematic Debug | `debug` / `diagnose` / `root cause` | [Copy JSON →](./TEMPLATES.md#223-systematic-debug) |
| `#4` | Safe Refactor & Perf | `refactor` / `perf tuning` | [Copy JSON →](./TEMPLATES.md#224-safe-refactor--perf) |
| `#5` | Feature Design & Dev | `new feature` / `feature design` | [Copy JSON →](./TEMPLATES.md#225-feature-design--dev) |
| `#6` | UI Copy, i18n & Docs | `ui copy` / `localize` / `sync docs` | [Copy JSON →](./TEMPLATES.md#226-ui-copy-i18n--docs) |

#### 3.1.2 Specialized Extension Packs (Merge On Demand)

| Domain | Trigger Keywords | Direct Link |
| :--- | :--- | :--- |
| Boundary Test Hardening | `harden tests` / `edge case suite` / `regression coverage` | [Copy JSON →](./TEMPLATES.md#231-boundary-test-hardening) |
| API & Safe Data Migration | `api migration` / `data migration` / `legacy config compat` | [Copy JSON →](./TEMPLATES.md#232-api--safe-data-migration) |
| Cross-Platform Plugin Dev | `plugin dev` / `build extension` / `sdk adapter` | [Copy JSON →](./TEMPLATES.md#233-cross-platform-plugin-dev) |
| Game & Real-Time Loop Dev | `game dev` / `gameplay loop` / `realtime simulation` | [Copy JSON →](./TEMPLATES.md#234-game--real-time-loop-dev) |

### 3.2 Google Colab 4-Tier Image & Video Presets (MiniMax H3 L1–L4)

| Tier | Preset Name | Trigger Phrases | Preferred GPU → Fallback Chain |
| :--- | :--- | :--- | :--- |
| **L1** | MiniMax H3 Quick Image (L1 Draft) | `h3 quick image`, `h3 draft image` | `L4` → `T4 High-RAM` → `T4` |
| **L2** | MiniMax H3 Image Polish (L2 HD) | `h3 hd image`, `h3 polish image` | `A100` → `G4` → `L4` |
| **L3** | MiniMax H3 Video Preview (L3 Storyboard) | `h3 video preview`, `h3 storyboard video` | `A100 High-RAM` → `A100` → `G4` |
| **L4** | MiniMax H3 Final Video (L4 Flagship) | `h3 hd video`, `h3 final video` | `H100` → `A100 High-RAM` → `A100` → `L4` |

→ [Open the Template Library to copy the 4-tier Colab JSON](./TEMPLATES.md#42-copy-paste-json)

### 3.3 Lightweight Default General Prompts

Prefer a single lightweight fallback instead of multiple scenario presets? Copy the [Default General Prompts JSON](./TEMPLATES.md#32-copy-paste-json) (leave it turned **OFF** if you imported the 6-preset starter pack to avoid double stacking).

---

## 4. Import, Export, AI-Assisted Customization & Live Testing

### 4.1 How to Import & Export JSON Presets

#### 4.1.1 One-Click Import (Merge vs. Replace)

1. Copy any JSON block from the [Preset & Template Library](./TEMPLATES.md).
2. Open **Routing → Scenario Presets & Stage Prompts → Import JSON** (or **Colab → Quick Presets → Import JSON**).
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

#### 4.2.2 Refresh Old Presets With One-Click "Calibrate"

Whenever you swap models or import someone else's preset, you may see **Calibrate advised** or **Model mismatch · Fallback**:

1. Click **Calibrate** on that preset row to automatically remap or prune unavailable preferred models, reset incompatible multi-slot modes to inherit, clear HTTP-only Stage 2 file-tool warnings, sync the authored model snapshot, and save immediately.
2. If you also want AI to rewrite the prompt prose for the new models, click **Edit**, use **Copy AI Calibrate Prompt** in the editor footer, and paste the returned block into **Import JSON** (**Merge** mode) to update the preset in place.

### 4.3 Quick Prompts to Test Your Setup Right Away

#### 4.3.1 Three Ready-to-Send Prompts

(If **Global Takeover** is enabled, you can omit `Use Model Scheduler`.)

- **Systematic Debug**:
  > `Use Model Scheduler to debug why this project fails on startup, propose a minimal fix, and verify tests.`
- **Deep Code Audit**:
  > `Use Model Scheduler to run a deep audit on recent changes, reproduce confirmed defects in a sandbox, and fix them.`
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
