# Changelog

All notable changes to DSH Fastlane Router are documented here.
The format follows Keep a Changelog and the project uses Semantic Versioning.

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

[1.0.0]: https://github.com/MrNature001/dsh-fastlane-router/releases/tag/v1.0.0
