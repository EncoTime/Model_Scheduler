---
name: tri-model-workflow
description: "On-demand 4-stage multi-model engineering workflow powered by Model Scheduler. Trigger ONLY when the user's message contains one of these trigger phrases (any language): \"Model Scheduler\". Do NOT trigger for simple Q&A or routine single-model tasks without these trigger phrases."
---

# Model Scheduler — Four-Stage Multi-Model Workflow

Invoke explicitly with `$tri-model-workflow` or via the enabled trigger phrases.

0. **Optional Queue Check & Scenario Preset**: Call `get_routing_summary` first if you need to see active queues, modes (`serial` / `parallel` / `race` / `ensemble`), HTTP-only Stage 2 slots, or cached quotas. If a Scenario Presets Index matches (at most one preset; keyword beats intent), call `get_routing_summary({ presetId })` when `s1=1`, `route=1`, or `compat=1`, state the preset name briefly, and pass `presetId` to `run_detail_plan` / `run_code_implement`.
1. **Stage 1 (Overall Plan)**: Understand the task, inspect the codebase (and official docs online if needed), freeze cross-file contracts, and write concise key snippets into `contextSummary` if any Stage 2 slot is `[http-only]`.
2. **Stage 2 (Detail Plan — Read-Only)**: Call `run_detail_plan` once per plan. For `race` / `ensemble` modes, a SINGLE call dispatches all competing models automatically — compare `ensemble` candidates by verified facts (not length) and read-only analysis/review tasks STOP after Stage 2 without calling `run_code_implement`.
3. **Stage 3 (Implementation)**: Call `run_code_implement` with the verified Stage 2 spec. When `implementMode="parallel"`, pass non-empty strictly disjoint `targetFiles` for EVERY shard (including shard 1) and pass `detach: true` so all shards launch in parallel.
4. **Polling & Recovery**: If a tool returns `status="running"` with a `runId`, poll with `poll_scheduler_run` (recommended `waitSec: 30-60`; for parallel shards use `poll_scheduler_run({ runIds: [...], waitSec: 30-60 })`). On `busy`, poll the active run first; on failed/partial edits, inspect `git diff` before retrying; always inspect `outOfScopeChangedFiles` if present.
5. **Stage 4 (Independent Review)**: Independently inspect `git diff`, re-run targeted builds/tests, and verify every requirement before responding.

Trigger mode: `keywords`.
Active triggers: `Model Scheduler`.
