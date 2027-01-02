<p align="center">
  <img src="./assets/logo.png" alt="Model Scheduler" width="96" />
</p>

# Model Scheduler for Hermes Agent

Multi-model orchestration plugin for NousResearch Hermes Agent powered by a thin `hermes_sdk` Python shell and a shared Node.js scheduling core, with automatic failover, quota tracking, scenario presets, custom multilingual triggers, Google Colab presets, and a 6-language 11-tab visual console.

## Requirements

- Hermes Agent `>= 1.1.0` (`hermes_sdk`)
- Node.js `>= 20.0.0` in `PATH` (for the local bridge worker and visual console)

## Usage

- Run `/ms` in Hermes to open the authenticated local visual console, check routing status (`/ms status`), or switch trigger mode (`/ms mode keywords|global`).
- Configure your model providers and API keys inside the **Providers & Models** and **Keys** tabs of the console.

## Disclosures

- **Local Node.js bridge process**: On first tool/command/hook invocation, the Python shell lazily launches `dist/bridge.mjs` via `node` over stdio NDJSON and shuts it down cleanly on unload.
- **Loopback console server**: Opening the console starts an authenticated HTTP server bound strictly to `127.0.0.1:0` with a one-time session token cookie (`HttpOnly; SameSite=Lax`) and CSRF protection.
- **External services & CLIs**: Depending on the providers you configure, tasks and prompts are sent to your chosen provider APIs or official CLIs you install and sign in to separately. Downstream CLI install/uninstall actions (via `npm`, `brew`, `uv`, `pipx`, or official vendor installers) run only when you explicitly click them in the **CLI Environment** tab. Optional Google Colab Drive uploads invoke the local `gcloud` CLI using your own ADC/OAuth login.
- **Isolated storage**: All configuration and API keys are stored separately inside your active Hermes profile data directory (`plugin-data/model-scheduler/`). Hermes credential files are never read or modified.
- **No self-updates or in-app update fetching**: This plugin contains no updater or GitHub release polling. Upgrade exclusively via `hermes plugins update model-scheduler`.

## License

Apache-2.0 — see [LICENSE](./LICENSE).
