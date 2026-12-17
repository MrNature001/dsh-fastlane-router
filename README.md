<div align="center">

<img src="assets/hero.svg" alt="DSH Fastlane Router — DeepSeek fast lane, expert escalation, fast fallback, feedback learning" width="100%">

# DSH Fastlane Router

**Cheap by default. Strong when it matters. Back on the fast lane in seconds.**

[![test](https://github.com/MrNature001/dsh-fastlane-router/actions/workflows/ci.yml/badge.svg)](https://github.com/MrNature001/dsh-fastlane-router/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-5eead4.svg)](LICENSE)
[![DSH 0.3.0-rc.2](https://img.shields.io/badge/DSH-0.3.0--rc.2-7dd3fc.svg)](#compatibility)
[![tests 15/15](https://img.shields.io/badge/tests-15%2F15-86efac.svg)](#testing)

English · [简体中文](README.zh-CN.md) · [Architecture](docs/ARCHITECTURE.md) · [Feedback guide](docs/FEEDBACK.md) · [Changelog](CHANGELOG.md)

</div>

> **Indie community plugin, not an official DeepSeek product.** It is a local Host bundle for DeepSeek Harness: no API proxy, no credential storage, no prompts uploaded by the router.

## Why this exists

Automatic routing usually falls into one of two traps: every trivial message goes to an expensive expert, or a cheaper model stays in the hot path until a user gives up waiting.

Fastlane separates the two decisions:

- **DeepSeek Flash is the default lane** for ordinary, hard, and draft work. DeepSeek is inexpensive, so genuinely hard tasks left on this lane may use `max` reasoning directly.
- **Experts are a deliberate second lane** for complex work, final review, or a real DeepSeek failure — not the default first call.
- **Speed is a first-class failure mode.** A slow, stuck, looping, or failing expert is cancelled and returned to DeepSeek quickly.
- **One-line feedback becomes lightweight memory.** `/fb 太慢` is enough; no dashboard, no embeddings, no extra model call.

## Features

| | What it does |
|---|---|
| 🛣️ **Nine capability slots** | Backend, frontend, creative, math, knowledge, GUI, terminal/DevOps, documents, multimodal — plus an ordinary default. |
| 🧩 **Decoupled mapping** | Task logic knows roles, never model names. Change `provider` / `model` / effort in one JSON file. |
| ⚡ **DeepSeek Flash fast path** | Flash is the default and the only automatic DeepSeek route. DeepSeek `hard`/`extreme` work may use `max`; the router never switches to V4-Pro. |
| 🎯 **Capability-aware effort** | Effort is clamped to the provider's real catalog and a configured ceiling. Non-DeepSeek experts never default to `xhigh`/`max`. |
| 🧯 **Fast fallback** | Premium failures return to DeepSeek. First-progress, idle-stream, total-duration, and tool-loop guards prevent infinite waiting. |
| 🖥️ **GUI discipline** | DeepSeek owns real multi-step interaction; a hard tool-step fuse prevents loops. Vision experts are limited to planning / exception analysis. |
| 🗣️ **`/fb` feedback console** | Friendly one-line feedback, real timing/token/tool metrics, proposals, confirmation and one-command undo. Zero model calls. |
| 🔐 **Local-first memory** | Three plain local files. New tasks read a compact embedded state, not the raw log. No secrets in configuration. |
| 🧪 **Deterministic tests** | 15 Node built-in tests covering routing, effort, fallback, watchdog, pinning, feedback and persistence. No runtime dependencies. |

## How a turn flows

```mermaid
flowchart LR
    T[New user task] --> C[Zero-token classifier<br/>slot + difficulty + final review?]
    C --> P[Read compact preference state]
    P --> D{DeepSeek fast lane}
    D -->|ordinary / draft / GUI execution| F[deepseek-flash]
    D -->|hard or final review| E[Configured expert<br/>low · medium · high only]
    F -->|failure, if slot/mode allows| E
    E -->|error / too slow / stuck / loop| F
    E -->|completed| R[Result]
    F -->|completed| R
    R --> FB[/fb one-line feedback/]
    FB -. adjusts next task only or asks confirmation .-> P
```

The router never edits provider settings or credentials. It selects among models already visible to DSH through `ctx.llm` and calls the Agent's public `model.select()` / `followup()` APIs.

## Install

Requirements: DeepSeek Harness `0.3.0-rc.2` (desktop Host), Node.js `>=24.9.0`, at least the `deepseek-account` provider configured in DSH.

Until a registry release is published, install from a clone:

```sh
git clone https://github.com/MrNature001/dsh-fastlane-router.git
cd dsh-fastlane-router
npm test
dsh plugin --profile desktop add "$(pwd)"
```

On Windows PowerShell:

```powershell
git clone https://github.com/MrNature001/dsh-fastlane-router.git
Set-Location dsh-fastlane-router
npm test
dsh plugin --profile desktop add (Get-Location).Path
```

The bundle is enabled by default through `cordis.patch.yml`. After installation, `/fb` should appear in DSH's command list. Review [SECURITY.md](SECURITY.md) and the demo mapping before enabling on a shared machine.

## Configure your mapping

Everything lives in [`router.config.json`](router.config.json). The shipped non-DeepSeek targets are **clearly marked example placeholders**: they do nothing unless your DSH profile exposes providers with those IDs. Replace them with the actual `provider` and `model` IDs from your DSH catalog. This project never ships or changes Base URLs or API keys.

### Shipped example policy

- `ordinary` and all nine `primary` entries point to `deepseek-account/deepseek-flash`. Every optional `backup` is `null`: V4-Pro is no longer an automatic fallback. Leaving V4-Pro visible in the model picker does not make it a routing target.
- `example-*` expert providers/models are illustrations for `claude-opus-5-5`, `gpt-6.3-astra`, `gpt-6.2-sol`, and `gemini-4-neon` in the author's test environment. Rename them to your own DSH provider IDs; they are not bundled or assumed to exist.
- Effort matrices are data. For DeepSeek, `normal` follows the low-latency choices and `hard`/`extreme` may use `max`. Expert targets are capped at `high`.

```jsonc
"code_backend_strong": {
  "label": "Backend / architecture / algorithms",
  "primary": { "provider": "deepseek-account", "model": "deepseek-flash", "label": "DeepSeek-V4.1-Flash" },
  "backup": null,
  "premium": { "provider": "example-backend", "model": "example-backend-pro", "label": "Your strong backend model" },
  "effort": {
    "fast":    { "normal": "medium", "hard": "max", "extreme": "max" },
    "premium": { "normal": "low",    "hard": "medium", "extreme": "high" }
  },
  "premiumAt": ["hard", "extreme"],
  "allowPremiumOnToolError": true
}
```

Save the file; the next user message hot-reloads the mapping. Invalid edits (for example, a non-DeepSeek `max` effort or a primary on another provider) are rejected and the last valid map stays active.

### Reasoning-effort truthfulness

DSH model catalogs may omit `medium`. Fastlane queries `resolveModelInfo()` and clamps:

```text
DeepSeek catalog: off / low / high / max
desired medium  → actual low      (nearest supported level that is not more expensive)
desired max     → actual max

Expert catalog: low / medium / high / xhigh / max
Fastlane ceiling for experts: high
```

Logs and feedback retain both `effortDesired` and `effortApplied`. It will never pretend to send an unsupported level.

## Failure & speed policy

1. **DeepSeek Flash error** → the configured expert directly if this slot/mode allows it and Flash itself is not cooling; ordinary/GUI-execution slots surface the error. There is no automatic V4-Pro backup.
2. **Expert error, timeout, stall, or tool error** → DeepSeek Flash immediately, even when Flash handed the task to that expert after a tool error. If Flash already failed at provider level in this task or is cooling, recovery stops. Never switch to V4-Pro, never switch sideways to another premium.
3. **Premium watchdogs** (defaults, all adjustable under `routing`):
   - `premiumFirstProgressMs: 12000` — no first progress.
   - `premiumIdleMs: 15000` — stream goes quiet.
   - `premiumTotalMs: 60000` — one attempt runs too long.
   - `premiumMaxToolSteps: 12` — suspected tool loop.
   On trigger: cancel that attempt, select DeepSeek Flash when it is not provider-failed/cooling, and auto-continue after the Agent becomes idle.
4. **Provider-failed routes are not retried** within the task. Returning an expert to Flash after a tool handoff is a deliberate rollback, not a loop. Recovery is bounded by `maxRecoveriesPerTask`.
5. **Session-local recovery stays local**: `IMAGE_OFFLOAD_REQUIRED`, `CONTEXT_WINDOW_EXCEEDED`, `CONTENT_REFUSED`, cancellations, replay/compaction state errors pass to DSH's built-in recovery hooks. They never poison model health.
6. **`@ds` is sacred**: an explicit `@ds` / account-only instruction pins the whole conversation to the account model. Existing effort is preserved, no model switch is issued, failures do not fan out to experts, and feedback tokens are not consumed while pinned.
7. **GUI execution never escalates to a vision expert mid-clicking.** Only a pure planning/exception-analysis turn may use the configured GUI expert.

## Feedback that actually changes defaults

In DSH, type `/fb` alone for the built-in plain-language guide. The composer hint stays short:

```text
/fb  一句话感受，回车看说明…
```

Natural examples:

```text
/fb 太慢了，等了好久
/fb 太贵了
/fb 这次结果不太好，逻辑有点乱
/fb 步骤太折腾了，像在死循环
/fb 很满意，就这样
/fb 备注：下次先给我一张表
/fb 撤销上一条
```

| Feedback | Next same-slot automatic task | Repeated within 14 days |
|---|---|---|
| 太慢 / 太贵 | One-shot: prefer DeepSeek fast path, drop actual effort one level, tighten GUI steps | Consecutive threshold (default 2) → persistent economy preference until satisfied or undone |
| 质量不行 / 逻辑不行 / 跑偏 | One-shot: add effort / prefer expert review for the next task; never exceeds expert ceiling | Creates `p-quality-…` proposal. `/fb 确认` applies it persistently; `/fb 拒绝` leaves default unchanged |
| 步骤太绕 / 死循环 | One-shot: mark plan-first + limit tools; on GUI also tightens hard fuse | Persistent plan-first + lower step caps |
| 很满意 | Clears negative streak, pending penalties; stores model/effort as a reference. Does not silently make an expensive expert the default | Same |
| 备注 | Stored only; does not tune routing | — |

Every `/fb` is a local deterministic command: **no model call, no tokens spent**. It records the actual slot, final model and applied effort, wall-clock duration, input/output/total tokens, model/tool steps, tool errors, and recovery routes from real DSH task events. When a metric is unavailable it is marked unavailable rather than invented.

Preferences live under `$DSH_HOME/storages/dsh-fastlane-router/feedback/` by default:

- `FEEDBACK_LOG.jsonl` — append-only raw feedback, real metrics, applications, decisions and revocations. Notes are capped at 240 characters; prompts are not copied.
- `USER_PREFERENCES.md` — concise human conclusions plus one compact `DSH_ROUTER_STATE` block for zero-token lookup on the next task.
- The full feedback rules are in [docs/FEEDBACK.md](docs/FEEDBACK.md).

Each new task reads only the compact preference state. Every feedback updates it incrementally; after 20 records or the first use in a new ISO week it replays the raw log to rebuild a clean summary. `/fb 撤销` appends a revocation tombstone and recalculates; it does not physically erase evidence. `/fb 重算` forces a rebuild.

Only conservative adjustments are automatic. Anything that would make an expert a long-term default or materially raise spend requires explicit `/fb 确认`.

## Compatibility

- **Verified locally:** DSH Desktop `0.3.0-rc.2`, Windows 11, Node.js `24.22.3`, 2026-12-17.
- **Declared range:** `dsh >=0.3.0-0 <0.4.0-0`, Node `>=24.9.0`.
- The plugin uses DSH's Host services (`llm`, `commands`, `agents`) and Agent hooks. Future host API changes may require an update. CI covers Node 24 on Linux and Windows; it does not bundle a DSH runtime, so live integration testing must be performed against your DSH installation.

## Testing

```sh
npm test
npm pack --dry-run
```

The 15 tests cover mapping/config validation, nine-slot classification and final review, capability-aware effort clamping, fast-path/expert selection, DeepSeek failure escalation, expert timeout and tool-loop fallbacks, GUI step fuse, local-error pass-through, `@ds` stickiness, feedback parsing, natural language, thresholding, confirmation/undo, metrics capture and hot-reload behavior.

## Privacy & safety

- No telemetry, analytics, network calls, or background daemons.
- No keys, tokens, cookies, Base URLs, or provider credentials are stored or read by the router.
- Feedback files and logs stay local. They are excluded by `.gitignore`; do not attach real logs to public issues.
- The router executes in the Host process and writes to the configured feedback directory. Review the code and pin a release before enterprise deployment.

See [SECURITY.md](SECURITY.md) for reporting and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for design details.

## Contributing

Issues and focused pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first. This project is independent from and not endorsed by DeepSeek; please do not describe it as official.

## License

[MIT](LICENSE) © 2026 Fastlane Router contributors.
