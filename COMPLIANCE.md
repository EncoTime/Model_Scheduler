# Architecture & Compliance Boundaries

`Model_Scheduler` uses a **Common Core + Platform Adapter** architecture inside a single repository so both **Google Antigravity (AGY)** and **DeepSeek Harness (DSH)** share core routing, quota monitoring, CLI management, redaction, console UI, and 6-language localization while keeping platform-specific capabilities strictly isolated.

## 1. Repository Layout

```text
packages/
  core/        Shared domain engine (router, runners, store factory, balance, quotas, redactor, CLI/Colab ops)
  ui/          Shared 9-tab console controller, DOM scoping helper, layered base CSS, core 6-locale dicts
  compliance/  Automated boundary, style-rule, and locale parity validators
adapters/
  agy/         Google Antigravity MCP server, Hooks, Marketplace-aware updater, Orchestrator yield UI overlay
  dsh/         DeepSeek Harness Cordis bundle, owner-only RPC, optional LlmAdapter, pnpm updater, DSH UI overlay
scripts/
  build.mjs                AGY single-file server & CSP-compliant UI bundler (+ --deploy / --pack)
  pack-all.mjs             Unified AGY + DSH packer and combined SHA256SUMS.txt generator
  export-dist-branches.mjs Clean orphan distribution tree exporter for dist/agy & dist/dsh
  install.sh               macOS / Linux installer with mandatory SHA-256 verification
  install.ps1              Windows PowerShell installer with mandatory SHA-256 verification
```

## 2. Hard Isolation Rules

### AGY Compliance Redlines (`A1`–`A6`)
- **A1**: No main-chat takeover or LLM adapter hijacking (`registerAdapter`, `workflowEnabled`, `routing.direct`, `llm-stream`, `llm-adapter`) inside `packages/core/`, `packages/ui/`, or `adapters/agy/`.
- **A2**: No undocumented host RPCs or self-restart hacks (`RefreshMcpServers`, `JetboxWriteState`, `DeletePlugin`, `InstallCustomization`, `pluginManager`, `hmr.reconcileProfile`).
- **A3**: Preserve Antigravity native `Orchestrator` dual-mode auto-yield and `PreToolUse` hard guardrails in `adapters/agy/`.
- **A4**: Preserve official Antigravity Marketplace managed/read-only detection and never overwrite `${PLUGIN_ROOT}` when Marketplace-managed.
- **A5**: Keep AGY UI self-contained without DSH private CSS tokens (`--dsw-alias-*`), lazy-CJS loader (`window.__ModuleLoader__`), or ungated global `overflow: hidden`.
- **A6**: Enforce `openLinks` capability gating (zero `window.open()` in `packages/ui/` and `adapters/agy/`), `app_*` surface isolation, and default `agy` built-in provider.

### DSH Compliance Redlines (`D1`–`D4`)
- **D1**: Never overwrite DSH `node_modules` directly with ZIP extraction or rewrite physical `SKILL.md` files; DSH uses profile-native `pnpm` updates and dynamic `ctx.skills.register()` + `invalidate()`.
- **D2**: Never expose `app_*` administrative write tools to `ctx.tools`; all admin operations stay behind owner-only `/model-scheduler` RPC (`peer.principal.kind === 'owner'`).
- **D3**: Do not import AGY external hook scripts, `orchestratorYield`, or default `agy` built-in provider into DSH.
- **D4**: DSH client UI must use semantic `--dsw-alias-*` tokens, pass strict CSS rules (zero color literals), and scope all DOM IDs for simultaneous multi-instance mounting (`main` + `sidebar.right.pane.tab`).

### Shared Redlines (`C1`–`C4`)
- **C1**: Config backups never export or overwrite `uiLanguage` (preserving local client language preference).
- **C2**: User-facing UI copy and READMEs avoid internal engineering jargon across all 6 languages.
- **C3**: Zero local absolute paths, drive letters, personal usernames, or secrets in code, tests, docs, or release bundles.
- **C4**: Version bumps, Git commits/tags, and Releases happen only on explicit user release requests.

## 3. Automated Verification Gates

| Gate | Command | What It Enforces |
| :--- | :--- | :--- |
| AGY Boundary Scan | `npm run verify:agy-boundary` | Scans `dist/plugin/` for forbidden DSH/internal host tokens (0 violations) |
| Shared CSS Rules | `npm run verify:style:base` | Ensures `packages/ui/` uses semantic tokens and zero color literals |
| DSH CSS Rules | `npm run verify:style:dsh` | Ensures DSH layered CSS satisfies `--dsw-alias-*` and strict rules |
| Strict AGY Manifest | `agy plugin validate --strict dist/plugin` | Validates AGY manifest, MCP server, hooks, agents, and skills |
| Dual Test Suites | `npm run test:all` | Runs full AGY and DSH test suites |
| Dist Branch Export | `npm run export:dist:dry` | Validates isolated `dist/agy` and `dist/dsh` orphan distribution trees |

## 4. Adding a Future Platform Adapter

To add a new host adapter (e.g. `adapters/<host>/`):
1. Provide a store profile (`createStoreModule(profile)`) and platform runtime entry importing from `#core/*`.
2. Provide an i18n wrapper (`createI18n`), CSS `tokens.css`, thin host bridge (`callTool`, `openExternalUrl`, `getHostLocale`), and optional `extensions` factory mounting `#ui/controller.js`.
3. Add a dedicated build target and boundary validator in `packages/compliance/src/` without adding host-specific branches to `packages/core/` or `packages/ui/`.
