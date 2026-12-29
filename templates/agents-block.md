<!-- resaledger:start · managed by ResaLedger; `npx resaledger update` rewrites this block -->
## How work is recorded here

This repository keeps its task ledger in `{{dir}}/`. Git hooks and a CI check refuse work that is not recorded.

1. Start every session with `node {{dir}}/scripts/records.mjs work`. It turns on the git hooks in this clone and shows what is in progress (read its Handoff), what waits for the owner and what is ready.
2. Take a task with `node {{dir}}/scripts/records.mjs claim <id>`. Work you find on the way becomes its own task: `node {{dir}}/scripts/records.mjs new --under <id> "<title>"`. Where `.resaledger.json` has `"mode": "medium"`, a change of at most 40 lines in 5 files needs no task.
3. Commit each working step yourself, with `Task: <id>` as the last line of the message. Do not wait to be asked to commit, and never use `--no-verify`.
4. When a task is done, stage its last changes with `git add` and run `node {{dir}}/scripts/records.mjs finish <id>`. It runs the project's checks on what you staged, writes their results as the task's Evidence and closes it, so that one commit holds the work and the closed task. Add by hand what the checks do not show.
5. When a task is not done, update its Handoff. Before you stop, run `node {{dir}}/scripts/records.mjs handoff`: it runs every check that has not passed yet on what it reads.

Decisions go into `{{dir}}/decisions/` on the day they are made: `node {{dir}}/scripts/records.mjs new decision "<title>"`.
<!-- resaledger:end -->
