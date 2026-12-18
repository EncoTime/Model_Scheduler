<p align="center">
  <img src="./plugin/assets/logo.png" alt="Model Scheduler" width="96" height="96" />
</p>

<h1 align="center">Model Scheduler</h1>

<p align="center">
  Compliant multi-model orchestrator and priority scheduler for Google Antigravity
</p>

<p align="center">
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

---

## Overview

**Model Scheduler** is a local, Terms-of-Service-compliant multi-model plugin for **Google Antigravity**. It brings together your Antigravity built-in quotas, pay-as-you-go API providers, and official CLIs into one priority queue and visual console — without extracting OAuth tokens or proxying official clients.

## Features

- **4-Stage On-Demand Workflow**
  1. **Overall Planning**: The main Antigravity agent clarifies requirements, researches context, and scopes target files.
  2. **Detailed Planning**: Generates a file-level specification in strict read-only mode via your planning priority queue.
  3. **Code Implementation**: Runs official CLIs in the workspace to implement changes and self-tests, with automatic Git diff handoff on failover.
  4. **Independent Verification**: The main agent reviews `git diff` and runs build/test checks before sign-off.
- **Quota-Aware Routing & Automatic Failover**
  - Monitors Antigravity quotas, OpenCode Go limits, and pay-as-you-go provider balances.
  - Displays real-time DeepSeek peak and off-peak pricing status across supported providers.
  - Automatically rotates keys, retries transient errors, and fails over to the next priority provider when limits or outages occur.
- **Built-In Visual Console**
  - **Routing & Quota**: Quota dashboards, drag-and-drop priority queues, and failover settings.
  - **Providers & Models**: 22 mainstream provider templates, custom endpoints, and searchable model selection.
  - **API Keys**: Ordered failover or round-robin pooling, connectivity tests, and local-only secret storage.
  - **CLI Tools**: Cross-platform detection, one-click install, upgrade, and uninstall for official CLIs across macOS, Windows, and Linux.
  - **Triggers & Customization**: Custom multilingual trigger phrases, secret-free config backup, sanitized logs and diagnostics, and 6 UI languages.

## Installation

### Prerequisites

- Node.js `>= 20.0.0`
- Google Antigravity

### Option A: Prebuilt Release Package (Recommended)

1. Download `model-scheduler-plugin.zip` from [GitHub Releases](https://github.com/EncoTime/Model_Scheduler/releases) and verify it with `SHA256SUMS.txt` if desired.
2. Extract to a local folder and install with the official Antigravity CLI:

```bash
agy plugin validate --strict ./model-scheduler
agy plugin install ./model-scheduler
agy plugin list
```

### Option B: Build from Source

```bash
git clone https://github.com/EncoTime/Model_Scheduler.git
cd Model_Scheduler
npm install
npm run build
agy plugin install ./dist/plugin
```

Or run `npm run deploy` to build and sync directly into `~/.gemini/config/plugins/model-scheduler/`.

## Quick Start

1. Open the console from Antigravity's sidebar via **Plugins → Model Scheduler**, or say `Open Model Scheduler console` in chat.
2. Configure your providers, API keys, and priority queues.
3. Include **`Model Scheduler`** in your prompt whenever you want to run the multi-model workflow:
   > `Use Model Scheduler to add a --version flag and unit tests to this project`
4. Messages without a trigger phrase stay on Antigravity's native single-model flow.

## Security & Compliance

- API keys and tokens are stored locally in `secrets.json` with `0600` permissions, excluded from config backups, and hidden from LLMs.
- All logs, traces, and subprocess outputs are redacted, and third-party CLI subprocesses run with isolated environments.
- Strictly follows single-account subscription rules and upstream client requirements.
- **Disclaimer**: Model Scheduler is an independent open-source project and is not affiliated with or endorsed by Google, OpenAI, Anthropic, DeepSeek, OpenCode, PackyCode, or any other provider.

## License

[MIT License](./LICENSE) · Contact: `CoffeeOwl@encotime.com`
