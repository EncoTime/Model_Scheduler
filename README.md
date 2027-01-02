<p align="center">
  <img src="./assets/logo.png" alt="Model Scheduler" width="96" />
</p>

# Model Scheduler for Pi Coding Agent

Multi-model orchestration extension package for Pi Coding Agent with automatic failover, quota tracking, scenario presets, custom multilingual triggers, Google Colab presets, and a 6-language 11-tab visual console.

## Install

```bash
pi install git:github.com/EncoTime/Model_Scheduler@dist/pi
```

## Usage

- Run `/ms` in Pi to open the authenticated local visual console, check routing status, or toggle trigger mode (`keywords` / `global`).
- Data is stored separately in `~/.pi/agent/plugin_data/model-scheduler/` (`auth.json` and `settings.json` are never touched).

## License

Apache-2.0 — see [LICENSE](./LICENSE).
