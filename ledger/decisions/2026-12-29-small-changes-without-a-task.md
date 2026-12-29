# Small changes may pass without a task

- Date: 2026-12-29
- Decided by: Niko Alho
- Status: accepted

A project can add `small` to its configuration; then a change of at most 40 lines in at most 5 files passes without a task. Projects that do not add it keep today's rule. `Task: maintenance` gets the same limit in every project, because without one a change of any size passed under that word.

The limit can cost a solo developer a step: a large maintenance change now needs a task. This is an accepted exception to [the solo path must not get heavier than 0.3](2026-10-14-the-solo-path-must-not-get-heavier-than.md). The order of the exceptions is in [Q3](../plan/Q-gates-by-risk.md#q3-small-changes-without-a-task).
