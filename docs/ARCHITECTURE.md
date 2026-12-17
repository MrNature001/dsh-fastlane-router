# Architecture

## Overview

DSH Fastlane Router is a single Host bundle with three plain ES modules:

| File | Responsibility |
|---|---|
| `index.js` | DSH lifecycle hooks, live model-capability probing, effort planning, route selection, watchdogs, bounded recovery, metrics, `/fb` command registration. |
| `classifier.js` | Deterministic, zero-token task slot / difficulty / final-review / GUI-mode / `@ds` detection. Contains no provider or model IDs. |
| `feedback.js` | Append-only feedback log, compact `USER_PREFERENCES.md` snapshot, preference guidance, proposals, confirmation and revocation. |

`router.config.json` is the only place where concrete targets and effort policies live. Runtime code does not embed model IDs.

## Turn lifecycle

1. `agent/inbox/inserted` fires for a genuine `source.kind=user` message.
2. The classifier determines one of nine slots (or `simple_default`), a difficulty, whether the user asked for final review, and for GUI whether the turn is execution or planning/analysis.
3. `@ds` detection is sticky for the whole conversation. It is also rebuilt from prior real user messages after a hot reload or restart. An already pinned account selection is preserved without calling `model.select()`.
4. For automatic turns, `FeedbackStore.beginTask()` reads the compact preference state from `USER_PREFERENCES.md`. Applicable one-shot tokens are recorded as consumed. Pinned turns never consume them.
5. A route is chosen from `primary` (DeepSeek Flash), optional `backup` (shipped as `null`), and optional `premium`. DeepSeek Flash is the default and the only automatic DeepSeek target. Experts are considered for configured difficult levels, explicit final review, quality-assist tokens, or rescue after Flash failure.
6. The route is applied with `agent.model.select({provider, model, reasoningEffort})`.

## Capability-aware effort

`ctx.llm.resolveModelInfo(provider, model)` supplies real effort IDs. The planner:

1. reads the role/tier/effective-difficulty desired level;
2. takes the model's declared levels (or a conservative bootstrap list while cold-probing);
3. filters by `maxFastEffort` for the account DeepSeek provider or `maxPremiumEffort` for experts;
4. clamps to the nearest supported level not stronger than desired;
5. applies feedback adjustment on that supported ladder;
6. records both desired and applied levels.

Consequences in the tested DSH catalog:

- DeepSeek `off/low/high/max`: desired `medium` → applied `low`, desired `max` → `max`.
- Experts capped at `high`: feedback can raise `low → medium → high` but never `xhigh` or `max`.
- A model declaring no reasoning efforts omits `reasoningEffort`.

Capability probes are never permanently negative. The router refreshes on `llm/adapters-updated` and retries briefly during cold start. A route is ignored when its provider is not registered or its model is explicitly unknown.

## Failure model

| Event | Handling |
|---|---|
| Provider/model health error on DeepSeek Flash | Record if health-class code; if the slot/mode allows an expert and Flash is not cooling, escalate directly. No V4-Pro fallback. |
| Provider/model health error on expert | Record; immediately return to DeepSeek Flash if Flash has not itself failed at provider level or gone into cooldown; otherwise stop. |
| Tool error on expert | Immediately return to DeepSeek; an expert never promotes sideways to another expert. |
| Tool error on DeepSeek Flash | If slot allows expert review, try premium; otherwise keep Flash (no V4-Pro and no expert escalation for GUI execution). |
| Expert first-progress / idle-stream / total-duration timeout | Watchdog cancels the attempt, selects DeepSeek, and schedules auto-continuation once idle. |
| Expert exceeds `premiumMaxToolSteps` | Same as timeout with code `ROUTER_PREMIUM_TOOL_LOOP`. |
| `IMAGE_OFFLOAD_REQUIRED`, context overflow, refusal, abort, replay/compaction state | Pass through to `next()`; no route change, no health strike. |

Routes already attempted are tracked by `provider/model` within the task. Provider-failed routes are not retried; returning from a premium attempt to Flash after a tool-error handoff is an intentional rollback. Recovery is bounded by `maxRecoveriesPerTask`. Continuation uses an `auto-router` source follow-up so it is not misclassified as a new user task; a genuine new user message invalidates pending retry timers.

## GUI guardrails

- `detectGuiMode()` distinguishes execution verbs from planning / fault-analysis wording. "Do not click" is scrubbed before detecting execution.
- Execution mode forbids premium selection, including on tool errors and DeepSeek failure.
- A hard limit counts persisted tool results per task. Default base is 24; feedback can lower it to 16/12/8 with a configurable floor.
- The router can choose models and enforce step limits. It cannot itself change how desktop tools acquire OS focus; use focus-safe DSH/UIA tools and policies alongside this plugin.

## Feedback event model

`FEEDBACK_LOG.jsonl` is event-sourced:

- `feedback`: raw one-line input, tags, note, task slot, final provider/model/effort, real metrics, route history.
- `application`: which one-shot tokens were actually consumed by a task.
- `decision`: explicit confirmation or rejection of a quality proposal.
- `revocation`: targeted undo tombstone.

`USER_PREFERENCES.md` embeds the derived compact state. At most every `compactEvery` feedbacks or first use in a new ISO week, the store replays active events from the log, rebuilding counters, pending tokens and confirmed safeguards. Revocation always replays.

## Operational boundaries

- The router uses Host APIs present in DSH 0.3.0-rc.2. Pin/review versions before upgrading DSH.
- No network code or credentials exist in this package.
- Local logs are for observability, not billing-grade accounting. Token counts come from model usage events; duration is wall-clock including tools. Provider invoices may differ due to caching/discounts.
- The classifier is intentionally local and heuristic: zero latency/token cost and explainable signals, at the price of not understanding arbitrary semantics perfectly. Extend `ROLE_ENTRIES` / `DIFFICULTY_SIGNALS` and add cases when you find a meaningful gap.
