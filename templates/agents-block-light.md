<!-- resaledger:start · managed by ResaLedger; `npx resaledger update` rewrites this block -->
## How work is recorded here

This repository keeps its task ledger in `{{dir}}/`, in the mode light: a finished change needs no task, and the project's checks run before a change reaches the base branch.

1. Start every session with `node {{dir}}/scripts/records.mjs work`. It turns on the git hooks in this clone and shows what is in progress (read its Handoff) and what is ready.
2. Work on a branch of your own. Run the tests of what you change yourself, commit each working step, and never use `--no-verify`.
3. Bring the branch to the base with `node {{dir}}/scripts/records.mjs land`, or with a pull request where the base is protected. All the checks run there, on the merged result. Several branches land with one run: `land <branch> <branch>`.
4. Work you leave unfinished or hand to someone gets a task: `node {{dir}}/scripts/records.mjs new "<title>"`, then `claim <id>`, and the exact next step in its `## Handoff`. Close it with `finish <id>`.
5. Before you stop, run `node {{dir}}/scripts/records.mjs handoff`.

Decisions go into `{{dir}}/decisions/` on the day they are made: `node {{dir}}/scripts/records.mjs new decision "<title>"`.
<!-- resaledger:end -->
