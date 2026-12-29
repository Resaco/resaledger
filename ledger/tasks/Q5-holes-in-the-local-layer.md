# Q5 Holes in the local layer

- Status: done
- Lane: gates-by-risk
- Depends on: Q4
- Plan: [Q-gates-by-risk.md](../plan/Q-gates-by-risk.md#q5-holes-in-the-local-layer)
- Evidence: `node --test test/moves.test.mjs`: 11 of 11; `--no-verify`, an alias, `update-ref`, a fast-forward and a switch from a detached HEAD leave the branch where it was · `npm test`: 1232 passed · tried in this repository: `git commit --no-verify` on a branch is refused

## Notes

- A commit takes about 0.06 s longer: 0.14 s in place of 0.08 s in a small repository, the median of 25.
- `core.hooksPath` is relative, so a command run inside the `.git` folder runs no hook. `handoff`, `land` and CI see the commit.
- A hook manager's setup has no `reference-transaction` hook and runs the guard of the working tree.
- The hook does not run gates and does not check whose task a record change touches. `handoff` and CI do.
- A new branch has no guard of its own yet, so HEAD's judges it. Someone who commits a changed guard on a detached HEAD gets past it on purpose, as with refs written by hand. CI and `land` judge by the base's rules.
