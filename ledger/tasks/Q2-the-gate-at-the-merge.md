# Q2 The gate at the merge

- Status: done
- Lane: gates-by-risk
- Depends on: Q1
- Plan: [Q-gates-by-risk.md](../plan/Q-gates-by-risk.md#q2-the-gate-at-the-merge)
- Evidence: `node --test test/land.test.mjs test/ci.test.mjs test/ci-output.test.mjs test/gates.test.mjs`: pass; two changes that each pass and break each other are kept apart by `land`, and by `ci` after the merge step · `npm test`: 1159 of 1161, 2 skipped, 0 failed

## Notes

- `land` merges in the lane's worktree on a detached HEAD, not in the lane itself. The lanes keep their commits, and the worktree returns to its lane whatever happens.
- On GitHub, a gate that reads the same on the base does not run on the pull request; the push to the base runs it.
- The workflow's merge step does nothing while the base's guard is older than 1.0.0-rc.5, which judges the head alone. The first update to it therefore passes.
- GitHub's rulesets can be read with a job's token, classic branch protection cannot. `ci` says so rather than guess.
- Not tried on GitHub itself: the merge queue event and the results cache. Both are tested with event files and folders here.
