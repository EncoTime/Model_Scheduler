---
name: tri-model-workflow
description: "On-demand 4-stage multi-model engineering workflow powered by Model Scheduler. Trigger ONLY when the user's message contains one of these trigger phrases (any language): \"Model Scheduler\". Do NOT trigger for simple Q&A or routine single-model tasks without these trigger phrases. Yield unconditionally to Antigravity native Orchestrator mode even if a trigger phrase matches. Antigravity's native Orchestrator mode appears as <plan_execute_protocol> (exit_plan_mode / enter_plan_mode); when active, yield immediately without calling run_detail_plan or run_code_implement."
---

# Model Scheduler — 4-Stage Workflow

Coordinate tasks across four strict stages using the `model-scheduler_scheduler` MCP server:

- **Console / Config**: Call `open_scheduler_console` directly for priorities, providers, keys, CLIs, triggers, or diagnostics.
- **Long Runs**: If `run_detail_plan` or `run_code_implement` returns `status: "running"` with `runId`, call `poll_scheduler_run({ runId })` until completion. When polling multiple parallel runs concurrently, pass a shorter `waitSec` (e.g. `30-60`) on each `poll_scheduler_run` call so polls cycle fairly instead of blocking on one run.
- **Provider Override**: Pass `preferredProvider` ONLY when the user explicitly requests one; match a configured `providerId` or name from `get_routing_summary`.
- **Scenario Presets**: If a `[Model Scheduler · Scenario Presets Index]` block is active and at most one preset matches (explicit keyword match beats semantic intent; `keyword_only` requires explicit keyword), briefly state the matched preset name, call `get_routing_summary({ presetId })` when `s1=1` or `route=1`, and pass `presetId` to `run_detail_plan` and `run_code_implement`.
- **Global Mode Enforcement**: When Global Mode is active, NEVER bypass Stage 2 (`run_detail_plan`) or Stage 3 (`run_code_implement`) with direct workspace file-edit tools (`edit_file`/`write_file`/`write_to_file`/`replace_file_content`/`multi_replace_file_content`) on source files—including when editing Model Scheduler itself (even after context compaction). Only skip for simple Q&A, chitchat, console/quota requests, pure docs (.md/.mdx/.txt), artifacts, or explicit user opt-outs.
- **Orchestrator Compatibility**: Auto-yield to Antigravity's native Orchestrator mode is independently configurable for Keyword Mode and Global Mode (both enabled by default). Antigravity's native Orchestrator mode appears as the two-phase `<plan_execute_protocol>` (with `exit_plan_mode` / `enter_plan_mode`). When the active trigger description or session system message instructs you to yield to native Orchestrator, unconditionally yield and do NOT call `run_detail_plan` or `run_code_implement`. When no yield instruction is present for the active mode (or a session message states auto-yield is disabled), do NOT yield and proceed with Model Scheduler.

## Stage 1 — High-Level Plan (Main Agent)
1. Clarify requirements, boundaries, and acceptance criteria.
2. Call `get_routing_summary` once if you do not yet know the active `planMode` / `implementMode` and concurrency (`planConcurrency` / `implementConcurrency`) before deciding whether to split parallel shards or pass `detach: true`.
3. Produce a concise **Overall Plan** listing exact target file paths (and brief key snippets if Stage 2 may run on an HTTP-only provider).

## Stage 2 — Detailed Spec (`run_detail_plan`)
1. Call `run_detail_plan` directly (use `detail-planner` only for parallel isolated tasks) with `task`, `workspacePath`, optional `contextSummary`, optional `preferredProvider`, optional `conversationId` (from `<user_information>`), and optional `sessionTitle` (short human-readable topic for the current conversation).
2. When `planMode="parallel"`, you may dispatch up to `planConcurrency` independent read-only planning shards concurrently; pass `detach: true` when dispatching multiple parallel shards, then poll each returned `runId` via `poll_scheduler_run`.
3. Both `planMode="race"` and `planMode="ensemble"` run internal multi-model fan-out inside a **single** `run_detail_plan` call—do NOT manually split calls or pass `detach: true` (note: passing `preferredProvider` overrides fan-out to a single-provider `serial` run). `race` returns the fastest successful spec; `ensemble` returns **Candidate A**, **Candidate B**, ... (up to `planConcurrency`) for critical comparison, workspace verification of discrepancies, and synthesis before proceeding (if only 1 candidate succeeds, verify it directly).
4. Briefly review the returned file-level spec for completeness and factual accuracy before Stage 3.
5. For pure read-only audits, reviews, or research tasks, stop after verifying and synthesizing Stage 2 results; do NOT call `run_code_implement`.

## Stage 3 — Implementation (`run_code_implement`)
1. Call `run_code_implement` directly (use `code-implementer` only for parallel isolated tasks) with `task`, `spec`, `workspacePath`, optional `targetFiles`, optional `preferredProvider`, optional `conversationId` (from `<user_information>`), and optional `sessionTitle` (short human-readable topic for the current conversation).
2. When `implementMode="parallel"` runs multiple tasks in the same workspace, every concurrent call—including the **first** shard—MUST pass an explicit, non-empty, workspace-contained, strictly disjoint `targetFiles` array (no `.`, no escaping paths, and no overlapping parent/child prefixes) alongside `detach: true`, then poll returned `runId` values via `poll_scheduler_run`. If `status: "busy"` is returned, poll the active `runId`/`activeRunIds` rather than bypassing to direct edits. If a Stage 3 call fails (`isError: true`), inspect `git status`/`git diff` (`git.newlyChangedFiles`) for partial edits before retrying.
3. Failover preserves a read-only Git baseline and hands off newly modified files automatically.

## Stage 4 — Independent Verification (Main Agent)
1. Inspect `git diff`, newly modified files, and any `outOfScopeChangedFiles` reported in parallel runs.
2. Run build, lint, and tests independently; verify all Stage 1/2 criteria.
3. **If failed**: send a concise defect list back to Stage 3 (max 2 rounds; re-run Stage 2 if design-level).
4. **If passed**: report winning providers/models per stage, modified files, and test results.
