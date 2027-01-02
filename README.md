<p align="center">
  <img src="./assets/logo.png" alt="Model Scheduler" width="96" />
</p>

# Model Scheduler for OpenCode

Multi-model orchestration plugin for OpenCode v2 with automatic failover, quota tracking, custom trigger words, Google Colab presets, and a 6-language 11-tab visual console.

## Requirements

- OpenCode v2 (`>= 2.0.0`)
- Node.js `>= 20.0.0`

## Installation

Add this package as a plugin in OpenCode:

```sh
opencode plugin add opencode-model-scheduler
```

Or add a local folder path to `opencode.jsonc`:

```jsonc
{
  "plugins": ["./path/to/opencode-model-scheduler"]
}
```

## Usage

- In the OpenCode TUI, run `/ms` (or `/model-scheduler`) to open the 11-tab visual console, view the routing summary, or toggle trigger mode.
- In OpenCode Desktop, click **Model Scheduler** in the titlebar to open the embedded console panel.

## License

Apache-2.0. See [LICENSE](https://github.com/EncoTime/Model_Scheduler/blob/main/LICENSE) and [THIRD_PARTY_NOTICES.md](https://github.com/EncoTime/Model_Scheduler/blob/main/THIRD_PARTY_NOTICES.md).
