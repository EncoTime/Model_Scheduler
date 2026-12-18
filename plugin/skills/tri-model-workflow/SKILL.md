---
name: tri-model-workflow
description: "On-demand 4-stage multi-model engineering workflow powered by Model Scheduler. Trigger ONLY when the user's message contains one of these trigger phrases (any language): \"Model Scheduler\". Do NOT trigger for simple Q&A or routine single-model tasks without these trigger phrases."
---

# Model_Scheduler — 4-Stage Multi-Model Workflow

When activated, coordinate the task across four strictly separated stages using the `Model_Scheduler` plugin (`model-scheduler_scheduler` MCP server):

## Quick Console Access

If the user wants to configure priorities, Base URLs, pay-as-you-go API keys, install official CLIs, or check quotas/diagnostics, call `open_scheduler_console` directly.

## 4-Stage Execution SOP

### Stage 1 — High-Level Planning (Main Antigravity Agent)
1. Inspect the workspace, research external documentation when needed, and clarify requirements, architecture boundaries, and concrete acceptance criteria.
2. Produce a concise **Overall Plan** that explicitly lists the **exact target files/modules in scope** (so Stage 2 avoids blind full-repo scans and minimizes input tokens).

### Stage 2 — Detailed Specification (`run_detail_plan`)
1. Call `run_detail_plan` directly from the `model-scheduler_scheduler` MCP server (avoid unnecessary wrapper subagent overhead unless you need parallel isolated tasks) with:
   - `task`: the concise Stage 1 Overall Plan
   - `workspacePath`: current workspace root path
   - `preferredProvider`: set ONLY if the user explicitly asked to force a specific provider for this run (e.g., `"openai"`, `"agy"`, `"claude"`).
2. If `run_detail_plan` returns `status: "running"` with a `runId` (long-running task smoothly detached before the 3-minute MCP limit), call `poll_scheduler_run({ runId })` until completion.
3. Review the returned file-level specification briefly to confirm completeness before Stage 3.

### Stage 3 — Code Implementation (`run_code_implement`)
1. Call `run_code_implement` directly from `model-scheduler_scheduler` (or delegate to `code-implementer` only when running multiple independent tasks in parallel) with:
   - `task`: concise task summary
   - `spec`: the complete Stage 2 detailed specification
   - `workspacePath`: current workspace root path
   - `preferredProvider`: pass through if the user explicitly specified one for this run.
2. If `run_code_implement` returns `status: "running"` with a `runId`, call `poll_scheduler_run({ runId })` until completion.
3. `Model_Scheduler` automatically records a read-only Git baseline before execution, handles cross-provider failover with Git diff handoff context if a provider hits quota/rate limits, and reports newly modified files separately from pre-existing dirty files.

### Stage 4 — Independent Verification & Acceptance (Main Antigravity Agent)
1. Inspect `git diff` and all newly modified files reported by Stage 3.
2. Independently run build, lint, and test commands in the workspace.
3. Verify every requirement from Stage 1 and every edge case from Stage 2.
4. **If verification fails**: compile a concise defect list and send it back to Stage 3 for targeted remediation (at most 2 remediation rounds; if the root cause is a design flaw, re-run Stage 2 first).
5. **If verification passes**: present a clear summary including which providers/models executed each stage, modified files, and test results.
