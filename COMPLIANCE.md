# Architecture & Compliance Boundaries

`Model_Scheduler` uses a **Common Core + Platform Adapter** architecture inside a single repository so **Google Antigravity (AGY)**, **DeepSeek Harness (DSH)**, **OpenCode**, **OpenAI Codex**, **Pi Coding Agent**, and **Hermes Agent** share core routing, quota monitoring, CLI management, redaction, loopback console server, host service base, console UI, and 6-language localization while keeping platform-specific capabilities strictly isolated.

## 1. Repository Layout

```text
packages/
  core/           Shared domain engine (router, runners, store factory, host-service, loopback-console-server, quotas, CLI/Colab ops)
  direct-gateway/ Optional main-chat direct failover gateway (`#direct-gateway/*`, strictly isolated from core/ui/AGY; used by DSH/OpenCode/Codex/Pi/Hermes)
  ui/             Shared 11-tab console controller (Quotas, Routing, Providers, Keys, CLIs, Colab, Triggers, Stats, Backup, Runs, Language), DOM scoping helper, layered base CSS, core 6-locale dicts
  compliance/     Automated 6-platform boundary, style-rule, and locale parity validators
adapters/
  agy/            Google Antigravity MCP server, Hooks, Marketplace-aware updater, Orchestrator yield UI overlay
  dsh/            DeepSeek Harness Cordis bundle, owner-only RPC, decoupled dual-switch LlmAdapter, pnpm updater, DSH UI overlay
  opencode/       OpenCode v2 plugin (`dist/{server,rpc,tui}.js`), Contract 1.22 GUI embed, direct provider gateway, loopback console wrapper
  codex/          OpenAI Codex portable Agent Plugins package & local marketplace, stdio MCP server, `/v1/responses` direct gateway & opt-in config sync, Codex quota card, lifecycle hooks
  pi/             Pi Coding Agent extension package (`dist/extension.js`), direct provider gateway, loopback console wrapper, lifecycle hooks
  hermes/         Hermes Agent plugin (`plugin.yaml` v2 + zero-dep Python `hermes_sdk` shell + Node NDJSON stdio bridge), direct gateway & opt-in config sync
scripts/
  build.mjs                AGY single-file server & CSP-compliant UI bundler (+ --deploy / --pack)
  pack-all.mjs             Unified 6-platform packer and combined SHA256SUMS.txt generator
  export-dist-branches.mjs Clean orphan distribution tree exporter for dist/{agy,dsh,opencode,codex,pi,hermes}
  install.sh               macOS / Linux installer (agy/dsh/opencode/codex/pi/hermes) with mandatory SHA-256 verification
  install.ps1              Windows PowerShell 5.1 / 7+ installer with TLS 1.2 & mandatory SHA-256 verification
```

## 2. Hard Isolation Rules

### AGY Compliance Redlines (`A1`–`A6`)
- **A1**: No main-chat takeover, LLM adapter hijacking, or main-chat token-usage/trace probing (`registerAdapter`, `workflowEnabled`, `directModelEnabled`, `routing.direct`, `DirectGatewayServer`, `direct-gateway`, `llm-stream`, `llm-adapter`, `recordChatTokenUsage`, `recordChatRun`, `buildChatRunRecord`, `supportsSourceFilter: true`, `transcript.jsonl`, `.gemini/antigravity/brain`, `state.vscdb`, `/api/conversations`) inside `packages/core/`, `packages/ui/`, or `adapters/agy/`. On AGY, `app_get_token_stats` strictly enforces `source: "workflow"` and the UI displays the mandatory compliance notice (`statsAgyComplianceTip`).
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

### Pi Coding Agent Compliance Redlines (`P1`–`P4`)
- **P1**: Never read private Pi agent credential files; invoke native `pi` CLI via `0o700` isolated temp config directories using `$MODEL_SCHEDULER_PI_API_KEY` env references (zero plaintext keys on disk).
- **P2**: Never expose `app_*` administrative tools via `pi.registerTool()`; all admin endpoints stay behind the authenticated loopback console server (`ms_pi_session` cookie + `X-MS-CSRF: 1`).
- **P3**: Keep zero `workspace:*` dependencies and ship clean `dist/extension.js` + `dist/pi` orphan branch.
- **P4**: Respect `MODEL_SCHEDULER_DEPTH >= 1` and `MODEL_SCHEDULER_DISABLE_HOOKS=1` depth guards across all Pi lifecycle hooks and Stage 3 unlock checks (fail-closed on stripped errors).

### Hermes Agent Compliance Redlines (`H1`–`H5`)
- **H1**: Host-only adapter (zero downstream `hermes` CLI runner); never read `~/.hermes/.env` or `~/.hermes/auth.json` (Catalog Rule 11).
- **H2**: Pure modern `hermes_sdk` shell (`plugin.yaml` v2, zero `register(ctx)`, zero Hermes private imports, zero `eval`/`exec`/`runpy`, zero `.pyc`/`__pycache__`, Rule 17).
- **H3**: Zero `app_*` administrative tool exposure in `plugin.yaml` or `register_tool` (exactly 5 business tools and 3 hooks); all admin endpoints stay behind the authenticated loopback console server (`ms_hm_session` cookie + `X-MS-CSRF: 1`).
- **H4**: Pure offline `managed_by_hermes` update handling with zero in-app GitHub release fetching (`MODEL_SCHEDULER_HERMES_CATALOG=1`, Catalog Rule 3) and bundled disclosure `README.md` (Catalog Rule 13).
- **H5**: Default-deny non-interactive surfaces (`gateway`/`cron`/forks/delegated children) from browser auto-open (Catalog Rule 12) and enforce physical left-to-right symlink containment with `allow_spawn=False` teardown guards.

### Shared Redlines (`C1`–`C5`)
- **C1**: Config backups never export or overwrite `uiLanguage` (preserving local client language preference) and never export token usage statistics (`token-stats.json`).
- **C2**: User-facing UI copy and READMEs avoid internal engineering jargon across all 6 languages.
- **C3**: Zero local absolute paths, drive letters, personal usernames, or secrets in code, tests, docs, or release bundles.
- **C4**: Version bumps, Git commits/tags, and Releases happen only on explicit user release requests.
- **C5**: Token usage statistics (`app_get_token_stats` / `app_clear_token_stats`) and execution traces (`runs.json`, including non-AGY `stage: 'chat'` traces via `recordChatRun`, metadata-only `stage: 'colab'` traces, and metadata-only `stage: 'policy'` backoff/guard traces) stay strictly app-only (zero LLM model tool exposure across all 6 platforms), NEVER persist raw user prompts, Python code, or assistant response text, and NEVER scrape host private transcripts, SQLite state DBs, or session history files (`transcript.jsonl`, `state.vscdb`, `.gemini/antigravity/brain`, `.dsh/sessions`, `opencode/storage`, `.codex/sessions`, `.pi/agent/sessions`, `.hermes/sessions`); non-AGY main-chat stats and traces come exclusively from Model Scheduler's own direct-gateway / LLM adapter streams; `chat`, `colab`, and `policy` traces never double-count into `token-stats.json`; AGY diagnostics (`app_get_diagnostics`) strictly query `source: 'workflow'` stats and emit only redacted aggregate log issues and deterministic insights.

## 3. Automated Verification Gates

| Gate | Command | What It Enforces |
| :--- | :--- | :--- |
| Full Gate Suite | `npm run verify:all` | Runs all 6 style checks, all 6 boundary scans, and `export:dist:dry` |
| AGY Boundary Scan | `npm run verify:agy-boundary` | Scans `dist/plugin/` for required files & forbidden cross-platform/host tokens |
| DSH Boundary Scan | `npm run verify:dsh-boundary` | Scans `dist/dsh/` for required files, zero `workspace:*`, zero `app_*` tools, zero leaks |
| OpenCode Boundary Scan | `npm run verify:opencode-boundary` | Scans `dist/opencode/` for Contract 1.22 minimal caps, exports, required files, zero leaks |
| Codex Boundary Scan | `npm run verify:codex-boundary` | Scans `dist/codex/` (+ full `marketplaceDir`) for manifests, symlinks, required files, zero leaks |
| Pi Boundary Scan | `npm run verify:pi-boundary` | Scans `dist/pi/` for zero `workspace:*`, zero `app_*` tools, symlinks, required files, zero leaks |
| Hermes Boundary Scan | `npm run verify:hermes-boundary` | Scans `dist/hermes/` (YAML, Python AST, `.sh`/`.ps1`/`.html` Rule 3, 5 tools/3 hooks, symlinks, zero leaks) |
| Style Rules | `npm run verify:style:{base,dsh,opencode,codex,pi,hermes}` | Enforces layered CSS rules, hover media gating, `corner-shape`, and theme-attr bans |
| Strict AGY Manifest | `agy plugin validate --strict dist/plugin` | Validates AGY manifest, MCP server, hooks, agents, and skills |
| All 6 Test Suites | `npm run test:all` | Runs AGY, DSH, OpenCode, Codex, Pi, and Hermes test suites |
| Dist Branch Export | `npm run export:dist:dry` | Validates isolated `dist/{agy,dsh,opencode,codex,pi,hermes}` orphan distribution trees & version parity |

## 4. Adding a Future Platform Adapter

To add a new host adapter (e.g. `adapters/<host>/`):
1. Provide a store profile (`createStoreModule(profile)`) and thin `ModelSchedulerHostService` subclass importing from `#core/*`.
2. Provide an i18n wrapper (`createI18n`), CSS `tokens.css`, thin host bridge (`callTool`, `openExternalUrl`, `getHostLocale`), and optional `extensions` factory mounting `#ui/controller.js`.
3. Add a dedicated build target, installer support, and boundary validator in `packages/compliance/src/` without adding host-specific branches to `packages/core/` or `packages/ui/`.
