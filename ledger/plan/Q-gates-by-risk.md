# Q: gates by risk

Status: approved · 2026-12-29 · by Niko Alho

An outside review of 1.0.0-rc.4 found that the gate is strict in the wrong place: a lane pays a full run for a one-line change, and the code that lands on the base is never tested. Its findings were reproduced against rc.4 with the bundled guard. This plan answers them. A model of another provider then reviewed the plan and passed it with conditions, which are worked in below. The plan changes decisions in [the specification](spec.md); the owner's four decisions are recorded in [decisions](../decisions/) and listed at the end.

## The idea

Three questions are now mixed in one stamp. They get separate answers.

1. **What does this change need?** The base's configuration answers from the diff.
2. **Has it been run?** Results are kept per gate, by what the gate reads, and shared by every worktree of the clone.
3. **Does what lands work?** The merged result is tested before it becomes the base.

## Q1 Gates with inputs, and shared results

```json
"gates": {
  "commit": ["npm run lint"],
  "verify": [
    { "run": "npm run test:unit", "inputs": ["src/**", "test/**"] },
    { "run": "npm run test:docs", "inputs": ["docs/**", "README.md"] }
  ],
  "land": ["npm run test:visual"]
}
```

- A plain string still works and reads everything, as today.
- A result is keyed by the command, the contents of its inputs, the platform and the Node version. Files that define gates (`package.json`, lockfiles, `pyproject.toml` and the like) belong to every gate's inputs.
- A code file that no gate declares belongs to every gate's inputs, so changing it runs every gate and no older result covers it. A Markdown file counts when a gate declares it.
- A result is stored only when every input, Markdown included, is the committed version both before and after the run, with nothing hidden by `skip-worktree` or `assume-unchanged`. Otherwise one worktree's unsaved file would pass for every other worktree.
- Results live in the common git folder, not in commits. `verified/` and the stamp commits go away.
- `handoff` runs the checks that have no result yet, so a new clone or another machine needs no extra command, only one wait. The agents' stop hook never starts a run: it says what is missing.
- `handoff` on a base without an upstream used the newest stamp commit as the start of the unchecked commits. The commit that last passed `handoff` in this clone, kept with the results, takes its place; without one, the range starts at adoption as before.
- A gate whose runner reports zero tests fails. Output that no known runner wrote gives an unknown count, which is shown as unknown and never fails. Counts are shown next to the base's, and a drop is listed.
- Heavy runs take turns: one gate run at a time on a machine, across repositories, by default. A personal git setting changes the number and can put a command, such as a memory limit, in front.

Saves: a repeated run of the same content, in any lane; gates a change does not touch; every stamp commit.
Cheat: inputs declared too narrowly. The map is the base's, narrowing it is a weakening change, and Q2 runs the `land` gates on the merged result.

## Q2 The gate at the merge

- `land` gates run only for the merged result: in CI, in `land`, and in `verify` on the base branch.
- **With CI**, the check tests the pull request merged with the base as it is at the run, supports `merge_group`, and runs the gates on a push to the base unless the same content already passed there. Results come from CI's own cache, which a pull request cannot write for the base.
- **Without CI**, `land` does it: it waits for its turn, merges the base into the lane in the lane's own worktree, runs what the base's rules require with the base's guard, and moves the base only if it has not moved meanwhile. `land a b c` tests several lanes once and falls back to one at a time when that fails.
- A green check grows old when the base moves. Two changes that break each other are kept apart only where the host also requires an up-to-date branch or uses a merge queue. The team guide says how to turn that on, and `ci` says when it cannot see that it is on. An acceptance test lands two such changes.
- `ci.runGates: false` goes away. A heavy gate is made cheaper by its inputs, not switched off. `update` stops at a project that has the setting and changes nothing until its owner chooses.

Saves: the full suite runs once for each merge or batch, not for each commit in each lane.
Cheat: with CI, changing what the command means, which Q1's counts and the listed changes to gate files make visible to a reviewer and do not prevent. Without CI, an agent on the same machine can still fake a run; see "What can be promised".

## Q3 Small changes without a task

A project that adds `small` to its configuration lets a small change pass without a task: by default at most 40 changed lines in at most 5 files. Without the setting, every code change names a task or `maintenance`, as today.

`Task: maintenance` gets the same limit in every project. A larger change needs a task.

One rule, used by the hooks, `check`, `land` and `ci`, in this order:

1. An update of the guard to a released version, recognised file by file against the release, is taken out of the change. The rest is judged on its own.
2. A change to an enforcement file (the configuration, the guard, the hooks, the workflow, the agent hooks) or to a script a gate runs is never small. No listed path overrides this.
3. Lockfiles and the paths the base's `small.paths` lists do not count towards the limit.
4. What is left is counted: per commit, and for the lane as the sum over its commits since the merge base that name no task.

Commits made with an older guard in their own tree are not judged by the new limit. `ci`, `land` and `work` list every small and `maintenance` commit.

Saves: the task file, claim and handoff of a small fix.
Cheat: a large change cut into small ones. The list shows it; the limit is per lane as well as per commit.

## Q4 Lanes that stop

- The agent hook refreshes a heartbeat at most once a minute, and a gate run announces how long it expects to take, from earlier runs.
- `work` shows a quiet lane. `claim --take` is refused while the lease holds (30 minutes by default) and starts from the old lane's tip. A person can override it.
- Takeovers are numbered. The higher number holds the task, and the other lane's copy fails. When two lanes take over at once and get the same number, the lane whose name sorts first holds it, and the other is told so.

Saves: dead claims, and work lost or done twice.
Cheat: a loop that only refreshes the heartbeat. `work` shows the last commit next to it.

## Q5 Holes in the local layer

- Hooks run the committed guard, not the working tree's.
- A `reference-transaction` hook judges where a branch moves, so `--no-verify`, aliases and `update-ref` no longer pass. Tried on git 2.53. On a lane it looks only at commits that are on no remote branch, so that fetches and syncs stay quiet. On a protected branch only that branch's own remote copy counts, so a commit fetched from another remote branch is judged when it is moved there.
- Code files under `plan/`, `tasks/`, `decisions/` and `log/` are code.
- The report says when a weakening change is decided in the same change that makes it.

Cheat: `core.hooksPath` set to nothing still turns every hook off. `handoff`, `land` and CI see the commit afterwards.

## Q6 Evidence and words

- `finish <id>` sets the task done and writes the evidence from the results: command, counts, commit. Manual checks are still written by hand.
- The README and the specification promise only what holds, below.

## Q7 This repository first

Split `npm test` into gates with inputs, run `resaledger ci` in its own CI, fail on zero test files, repair the two tests that depend on where Node is installed, and run a nightly job that switches off one refusal at a time and expects a red test. Then `1.0.0-rc.5`.

Then the new version goes into the projects that use ResaLedger. That has its own plan outside this repository: an inventory, a pilot on copies, a way back and a result for each project.

## What can be promised

"Can't fake" goes away. A check proves that CI ran the command the base names, on this version, and that it passed. It does not prove what the command tests, because the change brings its own test code: that takes a review, and CODEOWNERS on the files that define the tests.

| | CI that can block a merge | CI that cannot block | No CI |
| --- | --- | --- | --- |
| Code without a task or outside the small class | refused | reported | refused by hooks; a deliberate bypass is seen by `land` |
| "The tests pass" without a run of the named command | cannot be merged | visible on the base after the merge | guards against haste and forgetting, not against a lie |
| Two green lanes that break each other | cannot be merged when the host requires an up-to-date branch or uses a queue; otherwise red on the base after the merge | red on the base at once | refused by `land`; a plain `git merge` on the base is seen by `handoff` |

## Repositories on rc.3 and rc.4

`update` renews the guard and the hooks and removes `verified/`. It never loosens a rule by itself, and it says what gets tighter:

- Gates keep their meaning: every plain gate reads everything. Nothing gets faster until the project declares inputs.
- Changes without a task stay refused until the project adds `small`.
- A large `Task: maintenance` is refused from now on.
- With `ci.runGates: false`, `update` stops before it writes anything and names the ways on.

The first `verify` runs in full. Open lanes keep their own guard until they merge the base. Tests update a project of each old kind.

## Not taken from the review

`Depends on`, phases, commit style and the attribution rule stay: they cost no run time, projects use them, and removing them breaks the format. A test that must fail on the base's code is offered as a command, not required, because a refactoring test rightly passes on both.

## Order and measure

Q1, Q2, Q3, Q4, Q5, Q6, Q7. Each step has tests that fail before it. The measure is this repository on the same machine: a one-line change to a guide, to the installer and to the guard, before and after. Before: 29 s for each code change (one run, 8 GB limit), and no run at all for a guide although tests read it. A second measure is three lanes that each change one part and land at the same time: full runs, waiting time and time from the first commit to the last landing. The parts take 13 s (guides and repository files), 9 s (installer) and 8 s (three guard files).

## The owner's decisions

Made on 2026-12-29:

1. [Small changes may pass without a task](../decisions/2026-12-29-small-changes-without-a-task.md) where the project says so, and a large `maintenance` needs a task everywhere.
2. ["Can't fake" is no longer promised](../decisions/2026-12-29-can-t-fake-is-no-longer-promised.md).
3. [Stamps are no longer committed](../decisions/2026-12-29-stamps-are-no-longer-committed.md).
4. [`ci.runGates: false` goes away](../decisions/2026-12-29-ci-rungates-false-goes-away.md).
