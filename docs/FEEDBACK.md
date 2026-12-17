# Feedback guide

`/fb` is a local DSH slash command. It does not call a model or consume tokens.

## Quick reference

| You type | Meaning | Effect |
|---|---|---|
| `/fb 太慢了` | slow | One-shot next same-slot task: prefer DeepSeek fast path and lower effort one supported step; tighten GUI steps. Consecutive threshold → persistent economy mode. |
| `/fb 太贵了` | expensive | Same conservative budget direction as slow. |
| `/fb 质量不行` / `/fb 逻辑不行` | quality concern | One-shot: raise rigor, allow preferred expert review for the next same-slot task. Consecutive threshold → proposal only. |
| `/fb 跑偏了` | off track | Treated as quality concern; one-shot rigor/review, then proposal. |
| `/fb 步骤太绕` / `/fb 死循环` | looping / convoluted | One-shot plan-first and lower tool-step limit. Consecutive threshold → persistent plan-first + tighter limit. |
| `/fb 很满意` | satisfied | Clear negative streak and unapplied penalties for the slot; save final model/effort as a reference. Never promotes an expensive expert automatically. |
| `/fb 备注：…` | note only | Log raw note only; no counters or routing change. |
| `/fb 撤销上一条` or `/fb 撤销` | undo newest active feedback | Append revocation, rebuild derived preferences. `/fb 撤销 fb-…` targets a specific id. |
| `/fb 确认` / `/fb 拒绝` | respond to proposal | If one proposal is pending, target it automatically; `/fb 确认 p-quality-…` works explicitly. |
| `/fb 重算` | rebuild | Replay raw log to rebuild compact preferences. |
| `/fb` / `/fb 帮助` | help | Friendly in-chat explanation. |

Natural wording such as “结果不太好”, “步骤太折腾”, “干得漂亮” is recognized. A single message may carry multiple complaint tags. “不满意” is a quality complaint, not satisfaction. A note-only message never breaks a consecutive streak.

## What gets recorded

For every real feedback the append-only JSONL record includes:

- timestamp and generated feedback id;
- canonical tags and Chinese labels, raw one-line text, optional note;
- task slot, final provider/model and actual applied effort;
- elapsed wall-clock milliseconds and actual input/output/total token counts reported by DSH;
- model steps, tool calls/results/errors, built-in retries, recovery/upgrade count and route trail;
- `metricsAvailable:false` with a reason when no task snapshot exists.

No prompt transcript is stored by the feedback subsystem. Notes are capped; treat raw logs as private local data.

## Thresholds and confirmation

Defaults live under `feedback` in `router.config.json`:

```json
{
  "compactEvery": 20,
  "repeatThreshold": 2,
  "streakMaxAgeDays": 14,
  "stepsOneShotMax": 12,
  "stepsPersistentMax": 8
}
```

- Negative streaks increase only when consecutive applicable feedback records for the same slot contain that category. A later feedback without that category resets it; a gap beyond the window also restarts it. Note-only feedback is transparent.
- A one-shot token is consumed by exactly the next automatic task of that slot. Pinned `@ds` turns do not consume it.
- Conservative effects (fast/economy, plan-first, lower step limits) become persistent automatically after the threshold. “很满意” or revoking the source clears them.
- Raising long-term cost requires explicit confirmation. Two quality complaints generate a `p-quality-<slot>-<n>` proposal. Only `/fb 确认 …` installs the persistent quality safeguard. `/fb 拒绝 …` leaves defaults unchanged; a later new quality complaint increments the suffix and may create a new proposal.
- A confirmed quality rule stays while at least one source feedback remains active. Revoking all its sources removes the rule on rebuild.

## Storage layout

Default root is `$DSH_HOME/storages/dsh-fastlane-router/feedback/` (Windows `%USERPROFILE%\.dsh\...` normally). Set `feedback.directory` to an absolute path or a path containing `$DSH_HOME` to relocate it.

- `FEEDBACK_LOG.jsonl` — event source: feedback, applications, decisions, revocations.
- `USER_PREFERENCES.md` — human-readable conclusions, counters, pending proposals, plus `<!-- DSH_ROUTER_STATE: {...} -->` machine snapshot.
- Policy is documented here upstream; a deployment may add its own `FEEDBACK_POLICY.md` for local administrative rules.

Every new task reads only the compact `USER_PREFERENCES.md`. `/fb` updates it incrementally. On reaching 20 feedbacks or first use in a new ISO week, or when explicitly requested/revoked/decided, the store replays the log and rewrites the summary. This keeps normal turns cheap.

## Undo and delete

`/fb 撤销上一条` is the friendly path; revoking appends a tombstone and never exposes private note data in the reply beyond the id. Physical deletion is intentionally manual: stop nothing, edit only the exact feedback line in `FEEDBACK_LOG.jsonl`, then run `/fb 重算`. Back up the file first. Removing a feedback that was already used does not rewind historical routing decisions; it only changes future derived preferences.

## Adding a language or synonym

Edit `TEXT_PATTERNS` in `feedback.js`, add parser cases in `tests/router.test.mjs`, and run `npm test`. Keep user-facing aliases natural and avoid treating negated phrases such as “不满意” as positive satisfaction.
