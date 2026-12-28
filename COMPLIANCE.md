# Architecture & Compliance Boundaries

`Model_Scheduler` uses a **Common Core + Platform Adapter** architecture inside a single repository so **Google Antigravity (AGY)**, **DeepSeek Harness (DSH)**, **OpenCode**, and **OpenAI Codex** share core routing, quota monitoring, CLI management, redaction, loopback console server, host service base, console UI, and 6-language localization while keeping platform-specific capabilities strictly isolated.

## 1. Repository Layout

```text
packages/
  core/        Shared domain engine (router, runners, store factory, host-service, loopback-console-server, quotas, CLI/Colab ops)
  ui/          Shared 9-tab console controller, DOM scoping helper, layered base CSS, core 6-locale dicts
  compliance/  Automated 4-platform boundary, style-rule, and locale parity validators
adapters/
  agy/         Google Antigravity MCP server, Hooks, Marketplace-aware updater, Orchestrator yield UI overlay
  dsh/         DeepSeek Harness Cordis bundle, owner-only RPC, optional LlmAdapter, pnpm updater, DSH UI overlay
  opencode/    OpenCode v2 plugin (`dist/{server,rpc,tui}.js`), Contract 1.22 GUI embed, loopback console wrapper
  codex/       OpenAI Codex portable Agent Plugins package & local marketplace, stdio MCP server, lifecycle hooks
scripts/
  build.mjs                AGY single-file server & CSP-compliant UI bundler (+ --deploy / --pack)
  pack-all.mjs             Unified 4-platform packer and combined SHA256SUMS.txt generator
  export-dist-branches.mjs Clean orphan distribution tree exporter for dist/{agy,dsh,opencode,codex}
  install.sh               macOS / Linux installer (agy/dsh/opencode/codex) with mandatory SHA-256 verification
  install.ps1              Windows PowerShell 5.1 / 7+ installer with TLS 1.2 & mandatory SHA-256 verification
```

## 2. Hard Isolation Rules

### AGY Compliance Redlines (`A1`–`A6`)
- **A1**: No main-chat takeover or LLM adapter hijacking (`registerAdapter`, `workflowEnabled`, `routing.direct`, `llm-stream`, `llm-adapter`) inside `packages/core/`, `packages/ui/`, or `adapters/agy/`.
- **A2**: No undocumented host RPCs or self-restart hacks (`RefreshMcpServers`, `JetboxWriteState`, `DeletePlugin`, `InstallCustomization`, `pluginManager`, `hmr.reconcileProfile`).
- **A3**: Preserve Antigravity native `Orchestrator` dual-mode auto-yield and `PreToolUse` hard guardrails in `adapters/agy/`.
- **A4**: Preserve official Antigravity Marketplace managed/read-only detection and never overwrite `${PLUGIN_ROOT}` when Marketplace-managed or when `agy plugin list` fails to respond.
- **A5**: Keep AGY UI self-contained without DSH private CSS tokens (`--dsw-alias-*`), lazy-CJS loader (`window.__ModuleLoader__`), or ungated global `overflow: hidden`.
- **A6**: Enforce `openLinks` capability gating (zero `window.open()` in `packages/ui/` and `adapters/agy/`), `app_*` surface isolation, and default `agy` built-in provider.

### DSH Compliance Redlines (`D1`–`D4`)
- **D1**: Never overwrite DSH `node_modules` directly with ZIP extraction or rewrite physical `SKILL.md` files; DSH uses profile-native `pnpm` updates and dynamic `ctx.skills.register()` + `invalidate()`.
- **D2**: Never expose `app_*` administrative write tools to `ctx.tools`; all admin operations stay behind owner-only `/model-scheduler` RPC (`peer.principal.kind === 'owner'`).
- **D3**: Do not import AGY external hook scripts, `orchestratorYield`, `model-scheduler-plugin.zip`, or default `agy` built-in provider into DSH.
- **D4**: DSH client UI must use semantic `--dsw-alias-*` tokens, pass strict CSS rules (zero color literals), and scope all DOM IDs for simultaneous multi-instance mounting (`main` + `sidebar.right.pane.tab`).

### OpenCode Compliance Redlines (`O1`–`O4`)
- **O1**: Never read private `opencode/auth.json` credentials or mutate `opencode.config.policy`.
- **O2**: Never expose `app_*` administrative tools to LLMs via `ctx.tool.transform`; all admin endpoints stay behind the authenticated loopback console server (single-use `?token=` exchange + `HttpOnly; SameSite=Lax` cookie + `X-MS-CSRF: 1` + Host/Origin checks).
- **O3**: Keep `gui/plugin.toml` at Contract `1.22` with minimal capabilities (`["server-rpc", "embeds"]`) and zero `workspace:*` dependencies.
- **O4**: Generate skills in memory via `ctx.skill.transform()` without mutating host skill files on disk.

### OpenAI Codex Compliance Redlines (`X1`–`X4`)
- **X1**: Never read private `.codex/auth.json` credentials; invoke native Codex CLI via isolated environments stripping cross-provider secrets.
- **X2**: Never expose `app_*` administrative tools via stdio MCP `registerTool()`; maintain strict stdio protocol hygiene (zero stray `stdout` writes).
- **X3**: Declare `extensions["com.openai"].requires_local_executor = true` in `plugin.json` and distribute ready-to-add marketplace archives (`.agents/plugins/marketplace.json` + `plugins/model-scheduler/`).
- **X4**: Keep lifecycle hooks zero-dependency, fail-open on unexpected errors, and instant no-op when `MODEL_SCHEDULER_DEPTH >= 1` or `MODEL_SCHEDULER_DISABLE_HOOKS=1`.

### Shared Redlines (`C1`–`C4`)
- **C1**: Config backups never export or overwrite `uiLanguage` (preserving local client language preference).
- **C2**: User-facing UI copy and READMEs avoid internal engineering jargon across all 6 languages.
- **C3**: Zero local absolute paths, drive letters, personal usernames, or secrets in code, tests, docs, or release bundles.
- **C4**: Version bumps, Git commits/tags, and Releases happen only on explicit user release requests.

## 3. Automated Verification Gates

| Gate | Command | What It Enforces |
| :--- | :--- | :--- |
| Full Gate Suite | `npm run verify:all` | Runs all 4 style checks, all 4 boundary scans, and `export:dist:dry` |
| AGY Boundary Scan | `npm run verify:agy-boundary` | Scans `dist/plugin/` for required files & forbidden cross-platform/host tokens |
| DSH Boundary Scan | `npm run verify:dsh-boundary` | Scans `dist/dsh/` for required files, zero `workspace:*`, zero `app_*` tools, zero leaks |
| OpenCode Boundary Scan | `npm run verify:opencode-boundary` | Scans `dist/opencode/` for Contract 1.22 minimal caps, exports, required files, zero leaks |
| Codex Boundary Scan | `npm run verify:codex-boundary` | Scans `dist/codex/` (+ optional marketplace) for manifests, required files, zero leaks |
| Style Rules | `npm run verify:style:{base,dsh,opencode,codex}` | Enforces layered CSS rules, hover media gating, `corner-shape`, and theme-attr bans |
| Strict AGY Manifest | `agy plugin validate --strict dist/plugin` | Validates AGY manifest, MCP server, hooks, agents, and skills |
| All 4 Test Suites | `npm run test:all` | Runs AGY, DSH, OpenCode, and Codex test suites |
| Dist Branch Export | `npm run export:dist:dry` | Validates isolated `dist/{agy,dsh,opencode,codex}` orphan distribution trees & version parity |

## 4. Adding a Future Platform Adapter

To add a new host adapter (e.g. `adapters/<host>/`):
1. Provide a store profile (`createStoreModule(profile)`) and thin `ModelSchedulerHostService` subclass importing from `#core/*`.
2. Provide an i18n wrapper (`createI18n`), CSS `tokens.css`, thin host bridge (`callTool`, `openExternalUrl`, `getHostLocale`), and optional `extensions` factory mounting `#ui/controller.js`.
3. Add a dedicated build target, installer support, and boundary validator in `packages/compliance/src/` without adding host-specific branches to `packages/core/` or `packages/ui/`.
