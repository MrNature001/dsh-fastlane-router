# Contributing

Thanks for helping make routing calmer, faster, and more predictable.

## Development

Requirements: Node.js `>=24.9.0` and DeepSeek Harness `0.3.0-rc.2` for live
testing (the engine is implemented against the `>=0.3.0-0 <0.4.0-0` line).

```sh
git clone https://github.com/MrNature001/dsh-fastlane-router.git
cd dsh-fastlane-router
npm test
```

There are no runtime dependencies. The test suite uses only `node:test`.

## Design rules

1. Keep task classification model-agnostic. Never hardcode provider or model
   IDs in `index.js`, `classifier.js`, or `feedback.js`.
2. Keep the default path cheap: DeepSeek first; non-DeepSeek only for complex
   or final-review work, or when DeepSeek fails.
3. A slow/failing expert must fall back to DeepSeek. Never ping-pong between
   experts or retry an already-failed route in the same task.
4. Pass session-local failures (`IMAGE_OFFLOAD_REQUIRED`,
   `CONTEXT_WINDOW_EXCEEDED`, cancellations) to built-in recovery. They are not
   evidence that a provider is unhealthy.
5. Feedback must remain local, deterministic, and zero-token. Expensive
   long-term changes require explicit confirmation.
6. Never modify a user's providers, base URLs, credentials, or API keys.

## Pull requests

- Keep a PR focused and describe the behavior it changes.
- Add or update a test for every routing rule or feedback transition.
- Run `npm test` and `npm pack --dry-run`.
- Sanitize configs, logs, and screenshots. Do not post real API keys or private
  account identifiers in issues or PRs.
