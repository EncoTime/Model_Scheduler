<p align="center">
  <img src="./assets/logo.png" alt="Model Scheduler" width="96" height="96" />
</p>

<h1 align="center">Model Scheduler for DeepSeek Harness</h1>

<p align="center">
  Multi-model priority routing, automatic failover, quota & balance dashboard, official CLI manager, custom multilingual triggers, optional Google Colab workbench, and a 6-language 11-tab Web Client console for <strong>DeepSeek Harness</strong>.
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/EncoTime/Model_Scheduler/main/docs/images/console-dsh-routing-en.png" alt="Model Scheduler Console — DeepSeek Harness" width="100%" />
</p>

## Requirements

- DeepSeek Harness (`dsh`) `>= 0.4.0-rc.1`
- Node.js `>= 24.0.0`

## Installation

**Option A: Install from release tarball**

```bash
dsh plugin --profile web add ./dist/dsh-model-scheduler-3.7.1.tgz
```

Use `--profile desktop` when installing into the DeepSeek Harness desktop app.

**Option B: Custom Plugin Index (Discover Page)**

In DeepSeek Harness, open **Plugins → Experimental → Custom Plugin Index**, then add this index URL under **Discover → Add Index Source**:

```text
https://raw.githubusercontent.com/EncoTime/Model_Scheduler/main/adapters/dsh/market/index.json
```

**Option C: Release Archive**

Download `dsh-model-scheduler-3.7.1.tgz` from the [GitHub Releases](https://github.com/EncoTime/Model_Scheduler/releases) page, verify it against `SHA256SUMS.txt`, and install it with `dsh plugin --profile web add`.

## Usage

- **Two Native Entry Points**: Open the full-page console from the DeepSeek Harness left sidebar, or keep a companion tab docked in the right sidebar during sessions.
- **Workflow & Failover Modes**: Toggle **Detail Planning & Implementation** on for 4-stage multi-model collaboration, or turn it off for direct failover-only model routing in chat.
- **Optional Google Colab Workbench**: Enable Colab monitoring in **CLI Tools** to check compute balance, manage runtimes, run quick presets, and browse remote files.
- **6 Languages**: Choose **Sync App Language** (defaulting to English for other languages) or manually select Chinese, English, Japanese, Korean, Russian, or Latin.

## Privacy & Compliance

- Runs locally on your machine. API keys stay on your device, are excluded from backups, redacted from logs, and never exposed to AI models.
- Uses your own accounts, API keys, and official CLIs without token extraction or account sharing.

## License

[Apache-2.0 License](https://github.com/EncoTime/Model_Scheduler/blob/main/LICENSE) · [Third-Party Notices](https://github.com/EncoTime/Model_Scheduler/blob/main/THIRD_PARTY_NOTICES.md) · Contact: `CoffeeOwl@encotime.com`
