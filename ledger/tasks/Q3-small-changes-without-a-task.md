# Q3 Small changes without a task

- Status: done
- Lane: gates-by-risk
- Depends on: Q2
- Plan: [Q-gates-by-risk.md](../plan/Q-gates-by-risk.md#q3-small-changes-without-a-task)
- Evidence: `node --test test/small.test.mjs`: 27 of 27; a change over the limit, a change cut into small ones and a change to the rules are each refused by the hook and by `ci` · `npm test`: 1188 of 1190, 2 skipped, 0 failed · `verify`: both gates passed at ca68ec2

## Notes

- `Task: maintenance` had no limit before. The limit now holds in every project; going without a `Task:` line at all needs `small` in the configuration.
- A project's own numbers in `small` hold for maintenance too.
- A file that a gate names by a path, even inside a quoted script, counts as something the gate runs. That is broader than needed and errs towards asking for a task.
- Known limit: a gate script that imports another file is not followed. Only the files a gate's command or the root `package.json`'s scripts name are fixed.
- A development build of the guard is never a released version, so renewing it in this repository needs a task.
