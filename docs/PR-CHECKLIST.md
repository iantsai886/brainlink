# Pre-PR Checklist

Every pull request must complete this checklist before review (tick each item or write `N/A — <reason>`).
A PR is only ready for review when CI is green on **all 3 platforms** (`ubuntu-latest`, `windows-latest`, `macos-latest`).

## Checklist

- [ ] **Concurrency**: parallel writes to any file lose nothing (test with 10+ parallel calls)
- [ ] **Failure ≠ not-found**: a read error never triggers create/overwrite; fail closed
- [ ] **Locks**: released on error; stale lock recovers
- [ ] **Time**: uses `cfg.timezone`; month-end, leap year, day 31 tested
- [ ] **Privacy canary**: whole private vault, private/spaced-private frontmatter, `.brainlinkignore` and `00 Home` → never in output (counts only where allowed)
- [ ] **Secrets**: never in HTTP/MCP/CLI output, logs, `config.json`, process argv/env, or error messages
- [ ] **Real data shapes**: tested with what production actually writes (e.g. stdio activity `agent:null`), not only test fixtures
- [ ] **Paths**: real-path checks (symlinks), Windows + POSIX
- [ ] **Dependencies**: `npm ls` shows no duplicate native modules; lockfile diff explained
- [ ] **Honest status**: no claim in UI/docs that the code doesn't enforce
- [ ] **Existing assertions**: unchanged (or explained)

## Review Tiers

- **BLOCKER** (security, privacy, data loss, wrong money/dates): fix and re-check before merge.
- **Everything else**: fix in the same PR without waiting for re-review, or list under **Follow-ups** in the PR description.
