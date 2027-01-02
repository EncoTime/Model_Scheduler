<p align="center">
  <img src="./assets/logo.png" alt="Model Scheduler" width="96" />
</p>

# Model Scheduler for OpenAI Codex

Multi-model orchestration plugin for OpenAI Codex with automatic failover, quota tracking, custom multilingual triggers, Google Colab presets, and a 6-language 11-tab visual console.

## Requirements

- OpenAI Codex CLI (`codex`) or ChatGPT Desktop app
- Node.js `>= 20.0.0`

## Installation

Add the local or remote marketplace and install the plugin:

```sh
codex plugin marketplace add <path-to-codex-marketplace>
codex plugin add model-scheduler@model-scheduler-marketplace
```

Or review and trust lifecycle hooks inside Codex using `/hooks`.

## Usage

- Ask Codex to **Open the Model Scheduler console** to launch the 11-tab local visual console.
- Ask Codex to **Show the Model Scheduler routing summary** to check active queues and quotas.
- Trigger the 4-stage workflow with `Model Scheduler` or `$tri-model-workflow`.

## License

Apache-2.0. See [LICENSE](https://github.com/EncoTime/Model_Scheduler/blob/main/LICENSE) and [THIRD_PARTY_NOTICES.md](https://github.com/EncoTime/Model_Scheduler/blob/main/THIRD_PARTY_NOTICES.md).
