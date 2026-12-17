# Changelog

All notable changes to DSH Fastlane Router are documented here.
The format follows Keep a Changelog and the project uses Semantic Versioning.

## [1.0.1] - 2026-12-17

### Changed

- **DeepSeek Flash is now the only automatic DeepSeek route.** Per the owner's
  clarified preference, all optional `backup` targets are `null`; the router
  never switches to V4-Pro.
- A Flash failure may escalate directly to an allowed expert, or surface the
  error when the slot/mode has no expert. An expert timeout/error/tool error
  returns to Flash when Flash itself is still usable; it never falls back to
  V4-Pro or another premium.
- Return-to-Flash after an earlier tool-error handoff is explicitly allowed;
  provider-failed or cooling Flash routes remain ineligible.
- Feedback recorded without a task snapshot no longer creates a phantom
  `null` slot during preference rebuilds.
- Documentation, diagrams, example config and tests updated for a sanitized
  Flash-only public package.

### Fixed

- Removed concrete model IDs from human-readable preference text so runtime
  logic remains mapping-driven.

## [1.0.0] - 2026-12-17

First public-ready release, consolidating the locally battle-tested 2.0.2
engine and its privacy-sanitized configuration.

### Added

- Nine capability slots plus a zero-token ordinary default classifier.
- Decoupled `provider/model/effort` mappings with built-in DeepSeek fast path
  and separately configurable expert/final-review targets.
- Capability-aware reasoning-effort selection. Models that do not expose
  `medium` gracefully clamp to the nearest supported lower level.
- Premium watchdogs for first progress, mid-stream stalls, total attempt time,
  and suspected tool loops. Any premium failure returns to DeepSeek fast.
- Bounded failover: DeepSeek Fast → account backup → allowed expert; already
  failed routes are not retried in the same task.
- Conversation-scoped `@ds` pin: account model and existing effort are left
  untouched, including across hot reloads.
- Local `/fb` feedback console with plain-language tags, friendly receipts,
  zero-token metrics capture, proposals, confirmation, revocation, and
  periodic summary compaction.
- Task-aware effort tuning from feedback: one-shot conservative adjustments,
  persistent economy/planning after repeated feedback, confirmation-gated
  quality safeguards, and `max` for DeepSeek on hard/extreme tasks.
- GUI safety: DeepSeek owns execution, configurable hard tool-step fuse, and
  expert models restricted to planning/exception analysis.
- MIT license, English and Chinese README, architecture/feedback docs,
  security policy, contribution guide, example feedback files, and CI.

### Security

- Repository contains no credentials or personal feedback data.
- Shipped non-DeepSeek mappings are clearly marked example placeholders and
  must be bound to the adopter's own DSH provider catalog.

[1.0.1]: https://github.com/MrNature001/dsh-fastlane-router/releases/tag/v1.0.1
[1.0.0]: https://github.com/MrNature001/dsh-fastlane-router/releases/tag/v1.0.0
