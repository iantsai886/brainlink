## Summary

<!-- Describe what changed and why. -->

## Pre-PR Checklist

Tick each item or write `N/A — <reason>` (see `docs/PR-CHECKLIST.md`):

- [ ] Concurrency: parallel writes to any file lose nothing (test with 10+ parallel calls)
- [ ] Failure ≠ not-found: a read error never triggers create/overwrite; fail closed
- [ ] Locks: released on error; stale lock recovers
- [ ] Time: uses `cfg.timezone`; month-end, leap year, day 31 tested
- [ ] Privacy canary: whole private vault, private/spaced-private frontmatter, `.brainlinkignore` and `00 Home` → never in output (counts only where allowed)
- [ ] Secrets: never in HTTP/MCP/CLI output, logs, `config.json`, process argv/env, or error messages
- [ ] Real data shapes: tested with what production actually writes (e.g. stdio activity `agent:null`), not only test fixtures
- [ ] Paths: real-path checks (symlinks), Windows + POSIX
- [ ] Dependencies: `npm ls` shows no duplicate native modules; lockfile diff explained
- [ ] Honest status: no claim in UI/docs that the code doesn't enforce
- [ ] Existing assertions unchanged (or explained)

## CI & Verification

- **CI run link**: <!-- must be green on ubuntu-latest, windows-latest, and macos-latest -->
- **Anything not verified**: <!-- list any platform/hardware/manual checks not covered -->

## Follow-ups

<!-- Non-blocker follow-up items, if any. -->
