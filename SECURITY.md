# Security policy

## Scope

DSH Fastlane Router is a local Host plugin. It does not open network sockets,
store API credentials, or proxy model traffic. Model requests still go through
the adapters already configured in DeepSeek Harness.

## Local data

- Feedback records live under `~/.dsh/storages/dsh-fastlane-router/feedback`
  unless `feedback.directory` is changed.
- Decision logs live under `$DSH_HOME/storages/dsh-fastlane-router/`.
- Logs contain routing metadata and model usage counters, not prompts or API
  keys. A feedback note is stored verbatim and may contain personal text.
- Do not commit `FEEDBACK_LOG.jsonl`, `USER_PREFERENCES.md`, or local logs to a
  public repository. The bundled `.gitignore` excludes them.

## Reporting a vulnerability

Please use GitHub's private vulnerability reporting on the repository's
Security tab. Include the affected version, reproduction steps, and impact.
Do not include live API keys, account cookies, or private feedback content.

## Release checks

Before publishing a release: run `npm test`, verify `npm pack --dry-run`, and
inspect the archive for accidental local files or secrets.
