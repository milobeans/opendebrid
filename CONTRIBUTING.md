# Contributing to OpenDebrid

Thanks for helping make local, lawful downloading easier.

## Ground rules

- Do not add premium-host bypasses, credential sharing, DRM removal, tracker evasion, or features designed around unauthorized content.
- Preserve localhost-safe defaults, source redaction, path containment, and private-network URL checks.
- Never add telemetry or a required hosted account.
- Add or update tests for behavior changes.

## Development

Install Node.js 22+ and aria2 1.36+, then run:

```bash
npm ci
npm run check
```

Keep pull requests focused. Explain the user-facing change, security implications, and validation performed. New dependencies need a clear reason and must pass `npm audit --audit-level=high`.
