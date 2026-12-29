# Q7 This repository first

- Status: done
- Lane: gates-by-risk
- Depends on: Q6
- Plan: [Q-gates-by-risk.md](../plan/Q-gates-by-risk.md#q7-this-repository-first)
- Evidence:
  - `node scripts/bundle.mjs --check`: passed, at 9304048
  - `node scripts/test.mjs repository`: passed, 46 tests, at 9304048
  - `node scripts/test.mjs guides`: passed, 21 tests, at 9304048
  - `node scripts/test.mjs code`: passed, 1227 tests, at 9304048

## Notes

- Measured times, the faults found and what stays: [the log of the day](../log/2026-12-29-this-repository-first-measured.md).
- Tried by hand: the README's quickstart in a new repository with the packed release candidate; the update, the way back and an older lane that merges it, on copies of other projects; the published guard judging the update.
- Not checked here: Node 20 and 22, macOS and Windows, which only CI runs; a GitHub merge queue; and the results cache on GitHub.
- The demo recording is still the old one: `docs/assets/demo/demo.tape` is up to date, and `vhs` is not installed on this machine.
