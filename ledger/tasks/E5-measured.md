# E5 Measured

- Status: done
- Lane: modes
- Depends on: E4
- Plan: [E-modes.md](../plan/E-modes.md#e5-measured)
- Evidence:
  - `node ledger/scripts/records.mjs land l1 l2 l3 l4`: four lanes at once, each with one change, one gate of 6 s, from the first edit to all on the base. rc.5: 33.2 s, 8 commits, 5 runs. No mode: 33.0 s, 4 commits, 5 runs. light: 7.8 s, 4 commits, 1 run. medium: 33.2 s, 4 commits, 5 runs. max: 33.1 s, 4 commits, 5 runs
  - `node ledger/scripts/records.mjs ci`: the attacks of the outside review run again without a mode and in light, medium and max; what differs is what the table of the modes says
  - Not verified: the workflow's new step on GitHub, which reads the base's numbers of tests, until the first pull request runs it
  - `node scripts/bundle.mjs --check`: passed, in this commit
  - `node scripts/test.mjs repository`: passed, 46 tests, in this commit
  - `node scripts/test.mjs guides`: passed, 21 tests, in this commit
  - `node scripts/test.mjs code`: passed, 1251 tests, in this commit

## Notes

One gate run at a time goes on a machine, so in every mode but light the four lanes queue for theirs. In light a broken lane is found only at the landing, which then tries the lanes one at a time: with one broken lane of four, that took as long as rc.5 did.
