# Model Scheduler Ready-to-Import Preset & Template Library

<p align="center">
  <a href="../README.md">← Back to README</a> · <a href="./GUIDE.md">📖 Feature &amp; Configuration Guide</a> · <a href="./TEMPLATES.zh-CN.md">简体中文</a> · <strong>English</strong>
</p>

> Ready-to-use templates verified against Model Scheduler's real import validators and execution boundaries: **10 engineering scenario presets** (6-preset Core Starter Pack + 4 on-demand specialized extensions), **1 lightweight default general prompt block**, and **4-tier Google Colab MiniMax H3 image & video presets**. Every template stays provider- and model-agnostic, contains zero secrets or personal info, and imports cleanly out of the box.

---

## Table of Contents

- [1. 30-Second Import & Zero-Friction Compatibility](#1-30-second-import--zero-friction-compatibility)
  - [1.1 One-Click Starter Pack vs. Individual Presets](#11-one-click-starter-pack-vs-individual-presets)
  - [1.2 Why Every Preset Shows Green Out of the Box](#12-why-every-preset-shows-green-out-of-the-box)
  - [1.3 Concise Prompting & Cost Hygiene](#13-concise-prompting--cost-hygiene)
- [2. Engineering Scenario Preset Library](#2-engineering-scenario-preset-library)
  - [2.1 One-Click Import: 6-Preset Core Starter Pack (Recommended)](#21-one-click-import-6-preset-core-starter-pack-recommended)
  - [2.2 Core Series (Standalone Single-Preset Imports)](#22-core-series-standalone-single-preset-imports)
    - [2.2.1 Security & ToS Audit](#221-security--tos-audit)
    - [2.2.2 Deep Code Audit](#222-deep-code-audit)
    - [2.2.3 Systematic Debug](#223-systematic-debug)
    - [2.2.4 Safe Refactor & Perf](#224-safe-refactor--perf)
    - [2.2.5 Feature Design & Dev](#225-feature-design--dev)
    - [2.2.6 UI Copy, i18n & Docs](#226-ui-copy-i18n--docs)
  - [2.3 Specialized Extension Series (Merge On Demand)](#23-specialized-extension-series-merge-on-demand)
    - [2.3.1 Boundary Test Hardening](#231-boundary-test-hardening)
    - [2.3.2 API & Safe Data Migration](#232-api--safe-data-migration)
    - [2.3.3 Cross-Platform Plugin Dev](#233-cross-platform-plugin-dev)
    - [2.3.4 Game & Real-Time Loop Dev](#234-game--real-time-loop-dev)
- [3. Lightweight Default General Prompts](#3-lightweight-default-general-prompts)
  - [3.1 When to Enable (Avoid Double Stacking)](#31-when-to-enable-avoid-double-stacking)
  - [3.2 Copy-Paste JSON](#32-copy-paste-json)
- [4. Google Colab 4-Tier Image & Video Presets](#4-google-colab-4-tier-image--video-presets)
  - [4.1 Hardware Tiers & Trigger Phrases](#41-hardware-tiers--trigger-phrases)
  - [4.2 Copy-Paste JSON](#42-copy-paste-json)

---

## 1. 30-Second Import & Zero-Friction Compatibility

### 1.1 One-Click Starter Pack vs. Individual Presets

- **First-time setup (recommended)**: Copy the [6-Preset Core Starter Pack](#21-one-click-import-6-preset-core-starter-pack-recommended), open **Routing & Quotas → Scenario Presets & Stage Prompts → Import JSON**, paste, and confirm. It covers most daily engineering workflows while leaving 6 custom slots free (max 12 presets).
- **Add only what you need**: Every preset in [2.2 Core Series](#22-core-series-standalone-single-preset-imports) and [2.3 Specialized Extensions](#23-specialized-extension-series-merge-on-demand) is also provided as a standalone JSON block. Import using **Merge (recommended)** to add or update by ID without touching existing presets.
- **No truncation across hosts**: Summaries in the 6-preset starter pack are compact so all 6 entries fit without truncation even under tighter Codex session-start budgets alongside Global Takeover and 4 Colab presets. Keywords across all 10 presets are strictly disjoint (zero overlaps).

### 1.2 Why Every Preset Shows Green Out of the Box

- Preferred models stay blank (inheriting your global queue) and `requiresPlanFileTools` is `false`, so both CLI-backed and pure API-key setups see a clean green **Follows global** status immediately.
- Only **Security & ToS Audit** and **Deep Audit & Convergent Fix** softly prefer multi-model comparison (`ensemble`) for planning. If your queue has only one active slot, Model Scheduler falls back smoothly to serial execution without errors.

### 1.3 Concise Prompting & Cost Hygiene

- **High signal, low bloat**: Built-in rules already enforce read-only planning, scoped edits, and no unsolicited version bumps/commits. Each stage carries only 2–3 scenario-specific positive instructions to avoid wasted exploration and token overhead.
- **Fresh execution evidence first**: Unreproduced suspicions are logged as observations rather than blind patches; fixes proceed strictly from reproducible test or sandbox failures.
- **Pick one baseline**: When using the Scenario Presets pack, leave **Default General Prompts** turned **OFF** so redundant instructions do not stack into every session.

---

## 2. Engineering Scenario Preset Library

### 2.1 One-Click Import: 6-Preset Core Starter Pack (Recommended)

Import path: **Routing & Quotas → Scenario Presets & Stage Prompts → Import JSON**

| Order | Preset Name | Trigger Keywords (Disjoint) | Plan / Impl Hint | Best For |
| :--- | :--- | :--- | :--- | :--- |
| `#1` | [Security & ToS Audit](#221-security--tos-audit) | `compliance` / `tos audit` / `security audit` | Ensemble / Serial | Vendor ToS redlines, auth/data flows, rate limits & redaction |
| `#2` | [Deep Code Audit](#222-deep-code-audit) | `deep audit` / `convergent fix` | Ensemble / Serial | Full-path defect grading & sandbox-verified fixes |
| `#3` | [Systematic Debug](#223-systematic-debug) | `debug` / `diagnose` / `root cause` | Inherit / Serial | Crashes, errors, regressions & sibling bug sweeps |
| `#4` | [Safe Refactor & Perf](#224-safe-refactor--perf) | `refactor` / `perf tuning` | Inherit / Inherit | Behavior-preserving decoupling & measured speedups |
| `#5` | [Feature Design & Dev](#225-feature-design--dev) | `new feature` / `feature design` | Inherit / Inherit | Docs-backed feature design, edge states & tests |
| `#6` | [UI Copy, i18n & Docs](#226-ui-copy-i18n--docs) | `ui copy` / `localize` / `sync docs` | Inherit / Serial | Plain user copy, locale parity & valid doc links |

> Order matters: narrow, higher-risk review presets sit first so they take priority whenever a prompt touches multiple themes.

```json
{
  "format": "model-scheduler-scenario-presets-v1",
  "presets": [
    {
      "id": "security-audit",
      "name": "Security & ToS Audit",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["compliance", "tos audit", "security audit"],
      "whenToUse": "ToS, auth, rate limits & redaction",
      "routingOverride": {
        "planMode": "ensemble",
        "implementMode": "serial",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- Verify latest official vendor docs and ToS redlines first; for report-only audits, stop after Stage 2 verification with a graded summary.\n- Synthesize multi-model candidates by verified code evidence and severity, ignoring candidate order and length."
        },
        "plan": {
          "enabled": true,
          "text": "- Trace credentials, untrusted inputs, and external requests from entry to storage/logs; audit CLI boundaries, rate-limit backoff, least privilege, and redaction.\n- Grade findings P0/P1/P2 with exact locations, evidence, and remediations."
        },
        "implement": {
          "enabled": true,
          "text": "- Apply least-privilege, gentle backoff, circuit-breaking, and redaction fixes with compliance boundary regression tests.\n- Run relevant validation gates and report fresh commands, pass counts, and remaining risks."
        }
      },
      "compatibility": {
        "requiresPlanFileTools": false,
        "authoredModels": []
      }
    },
    {
      "id": "deep-audit-fix",
      "name": "Deep Code Audit",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["deep audit", "convergent fix"],
      "whenToUse": "P0-P2 audit & sandbox-verified fixes",
      "routingOverride": {
        "planMode": "ensemble",
        "implementMode": "serial",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- Review recent Git history to anchor already-fixed baselines (stop after Stage 2 verification for report-only audits).\n- Synthesize multi-model candidates strictly by verified file/symbol evidence and severity, ignoring order and length."
        },
        "plan": {
          "enabled": true,
          "text": "- Grade defects into P0 (crash/security/blocker), P1 (real logic/boundary bug), and P2 (hardening) using compact aligned entries.\n- Include minimal sandbox repro steps per P0/P1 and cross-check prior fixes for one-way convergence."
        },
        "implement": {
          "enabled": true,
          "text": "- Reproduce each P0/P1 in a minimal sandbox test first and patch only execution-confirmed items (log non-reproducible ones as observations without editing).\n- Run fresh regression suites and report commands, pass counts, and remaining P0/P1 count."
        }
      },
      "compatibility": {
        "requiresPlanFileTools": false,
        "authoredModels": []
      }
    },
    {
      "id": "systematic-debug",
      "name": "Systematic Debug",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["debug", "diagnose", "root cause"],
      "whenToUse": "Crashes, errors, regressions & tests",
      "routingOverride": {
        "planMode": "inherit",
        "implementMode": "serial",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- Capture exact error output and recent Git changes near the failing path; check working siblings across modules/platforms for analogous bugs.\n- Include key logs, stack traces, and code snippets in the planning background."
        },
        "plan": {
          "enabled": true,
          "text": "- Trace upward to the root cause instead of symptom sites; rank falsifiable hypotheses and list sibling sites needing the same fix.\n- Specify a minimal failing reproduction test and targeted fix."
        },
        "implement": {
          "enabled": true,
          "text": "- Verify the failure with a reproduction test first, then apply the minimal root-cause fix across confirmed sites.\n- Run fresh tests and report exit status, exact commands, and pass/fail counts."
        }
      },
      "compatibility": {
        "requiresPlanFileTools": false,
        "authoredModels": []
      }
    },
    {
      "id": "safe-refactor-perf",
      "name": "Safe Refactor & Perf",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["refactor", "perf tuning"],
      "whenToUse": "Decoupling & measured speed/memory",
      "routingOverride": {
        "planMode": "inherit",
        "implementMode": "inherit",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- Freeze public API and behavioral invariants upfront; for performance work, capture baseline latency, memory, or bundle metrics first.\n- Pass key signatures and baseline numbers into the planning background."
        },
        "plan": {
          "enabled": true,
          "text": "- Map all callers, module boundaries, and small reversible steps focused strictly on the target coupling or bottleneck.\n- Define regression checks proving external behavior stays identical."
        },
        "implement": {
          "enabled": true,
          "text": "- Preserve public contracts incrementally, run regression checks and before/after measurements.\n- Report exact changes, pass counts, and measured metric deltas."
        }
      },
      "compatibility": {
        "requiresPlanFileTools": false,
        "authoredModels": []
      }
    },
    {
      "id": "feature-blueprint-dev",
      "name": "Feature Design & Dev",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["new feature", "feature design"],
      "whenToUse": "Docs-backed features & tests",
      "routingOverride": {
        "planMode": "inherit",
        "implementMode": "inherit",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- Check current official SDK/platform docs and mature open-source patterns first to confirm feasibility and trade-offs.\n- Scope affected modules and pass core types, API signatures, and acceptance criteria to planning."
        },
        "plan": {
          "enabled": true,
          "text": "- Specify data structures and state flow covering happy paths, empty/loading/error states, concurrency races, and backward compatibility.\n- Provide a concrete, verifiable test checklist."
        },
        "implement": {
          "enabled": true,
          "text": "- Ship implementation, user-facing strings, and targeted tests together using portable paths with no hardcoded local info.\n- Run fresh build and tests and report modified files and exact results."
        }
      },
      "compatibility": {
        "requiresPlanFileTools": false,
        "authoredModels": []
      }
    },
    {
      "id": "ui-i18n-docs",
      "name": "UI Copy, i18n & Docs",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["ui copy", "localize", "sync docs"],
      "whenToUse": "Plain copy, locales & docs sync",
      "routingOverride": {
        "planMode": "inherit",
        "implementMode": "serial",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- Verify live UI labels, order, and boundaries against code first; for pure Markdown prose edits with zero code, locale, or test changes, complete directly on the main model without extra subprocesses."
        },
        "plan": {
          "enabled": true,
          "text": "- Replace internal jargon with plain user-goal copy, align locale keys and placeholders with natural phrasing, and structure docs with clear headings and valid relative anchors."
        },
        "implement": {
          "enabled": true,
          "text": "- Update locale files, UI tooltips, or docs cleanly with zero personal data or local paths.\n- Run locale and doc validation checks and report missing-key or dead-link results."
        }
      },
      "compatibility": {
        "requiresPlanFileTools": false,
        "authoredModels": []
      }
    }
  ]
}
```

### 2.2 Core Series (Standalone Single-Preset Imports)

Copy any single preset below and import it with **Merge** mode.

#### 2.2.1 Security & ToS Audit

- **Keywords**: `compliance`, `tos audit`, `security audit`
- **Best for**: Pre-release reviews and new-provider integrations checking vendor terms, auth/data flows, gentle backoff, and redaction. Report-only requests stop after Stage 2 verification without editing files.

```json
{
  "format": "model-scheduler-scenario-presets-v1",
  "presets": [
    {
      "id": "security-audit",
      "name": "Security & ToS Audit",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["compliance", "tos audit", "security audit"],
      "whenToUse": "ToS, auth, rate limits & redaction",
      "routingOverride": {
        "planMode": "ensemble",
        "implementMode": "serial",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- Verify latest official vendor docs and ToS redlines first; for report-only audits, stop after Stage 2 verification with a graded summary.\n- Synthesize multi-model candidates by verified code evidence and severity, ignoring candidate order and length."
        },
        "plan": {
          "enabled": true,
          "text": "- Trace credentials, untrusted inputs, and external requests from entry to storage/logs; audit CLI boundaries, rate-limit backoff, least privilege, and redaction.\n- Grade findings P0/P1/P2 with exact locations, evidence, and remediations."
        },
        "implement": {
          "enabled": true,
          "text": "- Apply least-privilege, gentle backoff, circuit-breaking, and redaction fixes with compliance boundary regression tests.\n- Run relevant validation gates and report fresh commands, pass counts, and remaining risks."
        }
      },
      "compatibility": {
        "requiresPlanFileTools": false,
        "authoredModels": []
      }
    }
  ]
}
```

#### 2.2.2 Deep Code Audit

- **Keywords**: `deep audit`, `convergent fix`
- **Best for**: Full-path defect audits after large changes—requires minimal sandbox reproduction before patching and checks prior fixes for one-way convergence.

```json
{
  "format": "model-scheduler-scenario-presets-v1",
  "presets": [
    {
      "id": "deep-audit-fix",
      "name": "Deep Code Audit",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["deep audit", "convergent fix"],
      "whenToUse": "P0-P2 audit & sandbox-verified fixes",
      "routingOverride": {
        "planMode": "ensemble",
        "implementMode": "serial",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- Review recent Git history to anchor already-fixed baselines (stop after Stage 2 verification for report-only audits).\n- Synthesize multi-model candidates strictly by verified file/symbol evidence and severity, ignoring order and length."
        },
        "plan": {
          "enabled": true,
          "text": "- Grade defects into P0 (crash/security/blocker), P1 (real logic/boundary bug), and P2 (hardening) using compact aligned entries.\n- Include minimal sandbox repro steps per P0/P1 and cross-check prior fixes for one-way convergence."
        },
        "implement": {
          "enabled": true,
          "text": "- Reproduce each P0/P1 in a minimal sandbox test first and patch only execution-confirmed items (log non-reproducible ones as observations without editing).\n- Run fresh regression suites and report commands, pass counts, and remaining P0/P1 count."
        }
      },
      "compatibility": {
        "requiresPlanFileTools": false,
        "authoredModels": []
      }
    }
  ]
}
```

#### 2.2.3 Systematic Debug

- **Keywords**: `debug`, `diagnose`, `root cause`
- **Best for**: Crashes, runtime errors, regressions, and failing tests—traces upward to root cause, sweeps sibling modules, and validates with a failing test first.

```json
{
  "format": "model-scheduler-scenario-presets-v1",
  "presets": [
    {
      "id": "systematic-debug",
      "name": "Systematic Debug",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["debug", "diagnose", "root cause"],
      "whenToUse": "Crashes, errors, regressions & tests",
      "routingOverride": {
        "planMode": "inherit",
        "implementMode": "serial",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- Capture exact error output and recent Git changes near the failing path; check working siblings across modules/platforms for analogous bugs.\n- Include key logs, stack traces, and code snippets in the planning background."
        },
        "plan": {
          "enabled": true,
          "text": "- Trace upward to the root cause instead of symptom sites; rank falsifiable hypotheses and list sibling sites needing the same fix.\n- Specify a minimal failing reproduction test and targeted fix."
        },
        "implement": {
          "enabled": true,
          "text": "- Verify the failure with a reproduction test first, then apply the minimal root-cause fix across confirmed sites.\n- Run fresh tests and report exit status, exact commands, and pass/fail counts."
        }
      },
      "compatibility": {
        "requiresPlanFileTools": false,
        "authoredModels": []
      }
    }
  ]
}
```

#### 2.2.4 Safe Refactor & Perf

- **Keywords**: `refactor`, `perf tuning`
- **Best for**: Decoupling large modules, removing duplication, or optimizing latency/memory while keeping public behavior unchanged.

```json
{
  "format": "model-scheduler-scenario-presets-v1",
  "presets": [
    {
      "id": "safe-refactor-perf",
      "name": "Safe Refactor & Perf",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["refactor", "perf tuning"],
      "whenToUse": "Decoupling & measured speed/memory",
      "routingOverride": {
        "planMode": "inherit",
        "implementMode": "inherit",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- Freeze public API and behavioral invariants upfront; for performance work, capture baseline latency, memory, or bundle metrics first.\n- Pass key signatures and baseline numbers into the planning background."
        },
        "plan": {
          "enabled": true,
          "text": "- Map all callers, module boundaries, and small reversible steps focused strictly on the target coupling or bottleneck.\n- Define regression checks proving external behavior stays identical."
        },
        "implement": {
          "enabled": true,
          "text": "- Preserve public contracts incrementally, run regression checks and before/after measurements.\n- Report exact changes, pass counts, and measured metric deltas."
        }
      },
      "compatibility": {
        "requiresPlanFileTools": false,
        "authoredModels": []
      }
    }
  ]
}
```

#### 2.2.5 Feature Design & Dev

- **Keywords**: `new feature`, `feature design`
- **Best for**: Designing and shipping complete features grounded in current official docs, covering edge states and targeted tests.

```json
{
  "format": "model-scheduler-scenario-presets-v1",
  "presets": [
    {
      "id": "feature-blueprint-dev",
      "name": "Feature Design & Dev",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["new feature", "feature design"],
      "whenToUse": "Docs-backed features & tests",
      "routingOverride": {
        "planMode": "inherit",
        "implementMode": "inherit",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- Check current official SDK/platform docs and mature open-source patterns first to confirm feasibility and trade-offs.\n- Scope affected modules and pass core types, API signatures, and acceptance criteria to planning."
        },
        "plan": {
          "enabled": true,
          "text": "- Specify data structures and state flow covering happy paths, empty/loading/error states, concurrency races, and backward compatibility.\n- Provide a concrete, verifiable test checklist."
        },
        "implement": {
          "enabled": true,
          "text": "- Ship implementation, user-facing strings, and targeted tests together using portable paths with no hardcoded local info.\n- Run fresh build and tests and report modified files and exact results."
        }
      },
      "compatibility": {
        "requiresPlanFileTools": false,
        "authoredModels": []
      }
    }
  ]
}
```

#### 2.2.6 UI Copy, i18n & Docs

- **Keywords**: `ui copy`, `localize`, `sync docs`
- **Best for**: Polishing UI labels/tooltips, keeping locale keys symmetric and natural, and syncing docs. Pure Markdown edits with zero code/locale/test changes stay directly on the main model.

```json
{
  "format": "model-scheduler-scenario-presets-v1",
  "presets": [
    {
      "id": "ui-i18n-docs",
      "name": "UI Copy, i18n & Docs",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["ui copy", "localize", "sync docs"],
      "whenToUse": "Plain copy, locales & docs sync",
      "routingOverride": {
        "planMode": "inherit",
        "implementMode": "serial",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- Verify live UI labels, order, and boundaries against code first; for pure Markdown prose edits with zero code, locale, or test changes, complete directly on the main model without extra subprocesses."
        },
        "plan": {
          "enabled": true,
          "text": "- Replace internal jargon with plain user-goal copy, align locale keys and placeholders with natural phrasing, and structure docs with clear headings and valid relative anchors."
        },
        "implement": {
          "enabled": true,
          "text": "- Update locale files, UI tooltips, or docs cleanly with zero personal data or local paths.\n- Run locale and doc validation checks and report missing-key or dead-link results."
        }
      },
      "compatibility": {
        "requiresPlanFileTools": false,
        "authoredModels": []
      }
    }
  ]
}
```

### 2.3 Specialized Extension Series (Merge On Demand)

> All 4 specialized presets use keywords strictly disjoint from the 6-preset Core Starter Pack. Paste any of them in **Merge** mode—up to all 10 presets can live together with 2 custom slots to spare.

#### 2.3.1 Boundary Test Hardening

- **Keywords**: `harden tests`, `edge case suite`, `regression coverage`

```json
{
  "format": "model-scheduler-scenario-presets-v1",
  "presets": [
    {
      "id": "test-hardening",
      "name": "Boundary Test Hardening",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["harden tests", "edge case suite", "regression coverage"],
      "whenToUse": "Deterministic edge-case, error & concurrency tests",
      "routingOverride": {
        "planMode": "inherit",
        "implementMode": "inherit",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- Audit existing tests and uncovered high-risk branches; pass core function signatures into the planning background."
        },
        "plan": {
          "enabled": true,
          "text": "- List a deterministic matrix covering input bounds, error paths, concurrency timing, and cross-platform path edges focused on observable behavior."
        },
        "implement": {
          "enabled": true,
          "text": "- Write isolated, repeatable tests (clean temp dirs, avoid flaky timing thresholds).\n- Run the suite and report new test counts and pass/fail stats."
        }
      },
      "compatibility": {
        "requiresPlanFileTools": false,
        "authoredModels": []
      }
    }
  ]
}
```

#### 2.3.2 API & Safe Data Migration

- **Keywords**: `api migration`, `data migration`, `legacy config compat`

```json
{
  "format": "model-scheduler-scenario-presets-v1",
  "presets": [
    {
      "id": "api-data-migration",
      "name": "API & Safe Data Migration",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["api migration", "data migration", "legacy config compat"],
      "whenToUse": "Backward-compatible schema/config upgrades",
      "routingOverride": {
        "planMode": "inherit",
        "implementMode": "serial",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- Capture old-vs-new schema differences, affected callers, and rollback needs; pass representative sample payloads to planning."
        },
        "plan": {
          "enabled": true,
          "text": "- Design idempotent migration, safe defaults for missing fields, corrupt/newer-schema rejection, and rollback steps."
        },
        "implement": {
          "enabled": true,
          "text": "- Implement atomic writes and backward-compatible reads with tests for legacy data, missing fields, and interrupted writes.\n- Run tests and report migration results."
        }
      },
      "compatibility": {
        "requiresPlanFileTools": false,
        "authoredModels": []
      }
    }
  ]
}
```

#### 2.3.3 Cross-Platform Plugin Dev

- **Keywords**: `plugin dev`, `build extension`, `sdk adapter`

```json
{
  "format": "model-scheduler-scenario-presets-v1",
  "presets": [
    {
      "id": "plugin-sdk-dev",
      "name": "Cross-Platform Plugin Dev",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["plugin dev", "build extension", "sdk adapter"],
      "whenToUse": "Shared-core & multi-client plugin adapters",
      "routingOverride": {
        "planMode": "inherit",
        "implementMode": "inherit",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- Check official extension specs and minimal permissions first; clarify shared-core vs. per-client adapter boundaries."
        },
        "plan": {
          "enabled": true,
          "text": "- Detail permissions, cross-platform compatibility, empty/error states, config safety, and packaging verification checks."
        },
        "implement": {
          "enabled": true,
          "text": "- Keep core logic decoupled from client adapters with zero extra deps or local path leaks.\n- Run build, boundary checks, and tests and report results."
        }
      },
      "compatibility": {
        "requiresPlanFileTools": false,
        "authoredModels": []
      }
    }
  ]
}
```

#### 2.3.4 Game & Real-Time Loop Dev

- **Keywords**: `game dev`, `gameplay loop`, `realtime simulation`

```json
{
  "format": "model-scheduler-scenario-presets-v1",
  "presets": [
    {
      "id": "game-realtime-dev",
      "name": "Game & Real-Time Loop Dev",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["game dev", "gameplay loop", "realtime simulation"],
      "whenToUse": "Frame-budgeted gameplay loops & state machines",
      "routingOverride": {
        "planMode": "inherit",
        "implementMode": "inherit",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- Clarify the core loop, target feel, frame-rate budget, and engine version constraints; identify relevant asset paths or config tables."
        },
        "plan": {
          "enabled": true,
          "text": "- Break down state transitions, input handling, resource cleanup, numeric bounds, and save-compatibility risks."
        },
        "implement": {
          "enabled": true,
          "text": "- Keep simulation logic decoupled from presentation and avoid per-frame temporary allocations.\n- Verify core gameplay flows and edge values and report measured results."
        }
      },
      "compatibility": {
        "requiresPlanFileTools": false,
        "authoredModels": []
      }
    }
  ]
}
```

---

## 3. Lightweight Default General Prompts

### 3.1 When to Enable (Avoid Double Stacking)

- **Pick one baseline**: If you imported the [6-Preset Core Starter Pack](#21-one-click-import-6-preset-core-starter-pack-recommended), keep **Default General Prompts** turned **OFF** so instructions do not stack unnecessarily.
- **Unmatched-task fallback**: If you prefer no scenario presets and want a minimal always-on baseline, expand **Default General Prompts** at the bottom of the Scenario Presets drawer and paste this JSON.

### 3.2 Copy-Paste JSON

```json
{
  "format": "model-scheduler-stage-prompts-v1",
  "stagePrompts": {
    "overall": {
      "enabled": true,
      "text": "- Verify official documentation and version constraints for third-party libraries or APIs.\n- Define directly scoped target files and measurable acceptance criteria before detail planning."
    },
    "plan": {
      "enabled": false,
      "text": ""
    },
    "implement": {
      "enabled": true,
      "text": "- Implement each specification item with full error handling and edge-case coverage.\n- Run fresh targeted checks and report exact commands and pass results."
    }
  }
}
```

---

## 4. Google Colab 4-Tier Image & Video Presets

### 4.1 Hardware Tiers & Trigger Phrases

| Tier | Preset Name | Trigger Phrases | Preferred GPU | Auto-Fallback Chain | Best For |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **L1** | MiniMax H3 Quick Image (L1 Draft) | `h3 quick image`, `h3 draft image` | `L4` | `T4 High-RAM` → `T4` | Fast composition drafts while saving CU. |
| **L2** | MiniMax H3 Image Polish (L2 HD) | `h3 hd image`, `h3 polish image` | `A100` | `G4` → `L4` | High-resolution image polishing. |
| **L3** | MiniMax H3 Video Preview (L3 Storyboard) | `h3 video preview`, `h3 storyboard video` | `A100 High-RAM` | `A100` → `G4` | Quick motion & storyboard checks. |
| **L4** | MiniMax H3 Final Video (L4 Flagship) | `h3 hd video`, `h3 final video` | `H100` | `A100 High-RAM` → `A100` → `L4` | Final flagship video renders saved directly to Drive. |

### 4.2 Copy-Paste JSON

Import path: **Colab → Quick Presets → Import JSON** (enable Colab in **CLI Tools** first)

```json
{
  "format": "model-scheduler-colab-presets-v1",
  "presets": [
    {
      "id": "preset-h3-img-draft",
      "name": "MiniMax H3 Quick Image (L1 Draft)",
      "enabled": true,
      "keywords": ["h3 quick image", "h3 draft image", "use minimax-h3 img-draft"],
      "accelerator": "L4",
      "highMem": false,
      "autoFallback": true,
      "fallbackChain": [
        { "accelerator": "T4", "highMem": true },
        { "accelerator": "T4", "highMem": false }
      ],
      "fallbackPolicy": { "mode": "any", "maxAttempts": 2, "maxDurationSec": 60, "retryIntervalSec": 15 },
      "lifecycle": "persistent",
      "sessionName": "mm-h3-img-draft",
      "confirmBeforeStart": true,
      "confirmSavePathBeforeRun": true,
      "autoSaveEveryRound": true,
      "outputMode": "drive_resumable",
      "driveFolderId": "",
      "localOutputDir": "outputs/h3-img-draft",
      "taskPrompt": "Use for quick composition drafts; save outputs to /content/outputs/ and upload to Google Drive after each round."
    },
    {
      "id": "preset-h3-img-pro",
      "name": "MiniMax H3 Image Polish (L2 HD)",
      "enabled": true,
      "keywords": ["h3 hd image", "h3 polish image", "use minimax-h3 img-pro"],
      "accelerator": "A100",
      "highMem": false,
      "autoFallback": true,
      "fallbackChain": [
        { "accelerator": "G4", "highMem": false },
        { "accelerator": "L4", "highMem": false }
      ],
      "fallbackPolicy": { "mode": "any", "maxAttempts": 2, "maxDurationSec": 60, "retryIntervalSec": 15 },
      "lifecycle": "persistent",
      "sessionName": "mm-h3-img-pro",
      "confirmBeforeStart": true,
      "confirmSavePathBeforeRun": true,
      "autoSaveEveryRound": true,
      "outputMode": "drive_resumable",
      "driveFolderId": "",
      "localOutputDir": "outputs/h3-img-pro",
      "taskPrompt": "Use for high-resolution image polishing; save outputs to /content/outputs/ and upload to Google Drive after each round."
    },
    {
      "id": "preset-h3-vid-preview",
      "name": "MiniMax H3 Video Preview (L3 Storyboard)",
      "enabled": true,
      "keywords": ["h3 video preview", "h3 storyboard video", "use minimax-h3 vid-preview"],
      "accelerator": "A100",
      "highMem": true,
      "autoFallback": true,
      "fallbackChain": [
        { "accelerator": "A100", "highMem": false },
        { "accelerator": "G4", "highMem": false }
      ],
      "fallbackPolicy": { "mode": "any", "maxAttempts": 2, "maxDurationSec": 60, "retryIntervalSec": 15 },
      "lifecycle": "persistent",
      "sessionName": "mm-h3-vid-preview",
      "confirmBeforeStart": true,
      "confirmSavePathBeforeRun": true,
      "autoSaveEveryRound": true,
      "outputMode": "drive_resumable",
      "driveFolderId": "",
      "localOutputDir": "outputs/h3-vid-preview",
      "taskPrompt": "Use for video storyboard previews; save outputs to /content/outputs/ and upload to Google Drive after each round."
    },
    {
      "id": "preset-h3-vid-master",
      "name": "MiniMax H3 Final Video (L4 Flagship)",
      "enabled": true,
      "keywords": ["h3 hd video", "h3 final video", "use minimax-h3 vid-master"],
      "accelerator": "H100",
      "highMem": false,
      "autoFallback": true,
      "fallbackChain": [
        { "accelerator": "A100", "highMem": true },
        { "accelerator": "A100", "highMem": false },
        { "accelerator": "L4", "highMem": false }
      ],
      "fallbackPolicy": { "mode": "any", "maxAttempts": 2, "maxDurationSec": 60, "retryIntervalSec": 15 },
      "lifecycle": "persistent",
      "sessionName": "mm-h3-vid-master",
      "confirmBeforeStart": true,
      "confirmSavePathBeforeRun": true,
      "autoSaveEveryRound": true,
      "outputMode": "drive_resumable",
      "driveFolderId": "",
      "localOutputDir": "outputs/h3-vid-master",
      "taskPrompt": "Use for flagship high-resolution final video renders; save outputs to /content/outputs/ and upload to Google Drive after each round."
    }
  ]
}
```
