# Q1 Gates with inputs and shared results

- Status: done
- Lane: gates-by-risk
- Plan: [Q-gates-by-risk.md](../plan/Q-gates-by-risk.md#q1-gates-with-inputs-and-shared-results)
- Evidence:
  - `node ledger/scripts/records.mjs verify` with the new guard: 1135 tests pass; the second run answers in 0.04 s and runs nothing.
  - [inputs.test.mjs](../../test/inputs.test.mjs), [results.test.mjs](../../test/results.test.mjs) and [gates.test.mjs](../../test/gates.test.mjs): only the gates that read a change run, worktrees share results, an uncommitted file never counts, a run with no tests fails, runs take turns.

## Notes

- `update` removes the old stamps, so a finished task that links to the folder `verified/` keeps a valid link. Found when this repository was updated.
- Two hook tests failed where a system folder holds Node; they now run with a PATH that has no Node.
