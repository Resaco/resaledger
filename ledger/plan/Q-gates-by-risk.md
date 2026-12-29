# Q: gates by risk

Status: proposal · 2026-12-29 · awaits the owner

An outside review of 1.0.0-rc.4 found that the gate is strict in the wrong place: a lane pays a full run for a one-line change, and the code that lands on the base is never tested. Its findings were reproduced against rc.4 with the bundled guard. This plan answers them. It changes decisions in [the specification](spec.md), so nothing is built before the owner's decisions below are recorded.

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
- A changed code file that no gate declares runs every gate. A Markdown file counts when a gate declares it.
- Results live in the common git folder, not in commits. `verified/` and the stamp commits go away.
- A gate that reports zero tests fails. Test counts are read from the common runners' output and shown next to the base's; a drop is listed.
- Heavy runs take turns: one gate run at a time on a machine, across repositories, by default. A personal git setting changes the number and can put a command, such as a memory limit, in front.

Saves: a repeated run of the same content, in any lane; gates a change does not touch; every stamp commit.
Cheat: inputs declared too narrowly. The map is the base's, narrowing it is a weakening change, and Q2 runs the `land` gates on the merged result.

## Q2 The gate at the merge

- `land` gates run only for the merged result: in CI, in `land`, and in `verify` on the base branch.
- **With CI**, the check tests the pull request merged with the current base, supports `merge_group`, and runs the gates on a push to the base unless the same content already passed there. Results come from CI's own cache, which a pull request cannot write for the base.
- **Without CI**, `land` does it: it waits for its turn, merges the base into the lane in the lane's own worktree, runs what the base's rules require with the base's guard, and moves the base only if it has not moved meanwhile. `land a b c` tests several lanes once and falls back to one at a time when that fails.
- `ci.runGates: false` goes away. A heavy gate is made cheaper by its inputs, not switched off.

Saves: the full suite runs once for each merge or batch, not for each commit in each lane.
Cheat: with CI, changing what the command means, which Q1's counts and the listed changes to gate files make visible. Without CI, an agent on the same machine can still fake a run; see "What can be promised".

## Q3 Small changes without a task

A change passes without a task when the base's `small` rule covers it: by default at most 40 changed lines in at most 5 files, none of them enforcement or gate files, or only paths the project lists, such as lockfiles. `Task: maintenance` means this class and is refused beyond it. An update of the guard to a released version is always covered. `ci`, `land` and `work` list every such commit.

Saves: the task file, claim and handoff of a small fix.
Cheat: a large change cut into small ones. The list shows it; the limit is per lane as well as per commit.

## Q4 Lanes that stop

- The agent hook refreshes a heartbeat at most once a minute, and a gate run announces how long it expects to take, from earlier runs.
- `work` shows a quiet lane. `claim --take` is refused while the lease holds (30 minutes by default) and starts from the old lane's tip. A person can override it.
- Takeovers are numbered. The higher number holds the task, and the other lane's copy fails.

Saves: dead claims, and work lost or done twice.
Cheat: a loop that only refreshes the heartbeat. `work` shows the last commit next to it.

## Q5 Holes in the local layer

- Hooks run the committed guard, not the working tree's.
- A `reference-transaction` hook judges where a branch moves, so `--no-verify`, aliases and `update-ref` no longer pass. Tried on git 2.53. It looks only at commits that are on no remote branch, so that fetches and syncs stay quiet.
- Code files under `plan/`, `tasks/`, `decisions/` and `log/` are code.
- The report says when a weakening change is decided in the same change that makes it.

Cheat: `core.hooksPath` set to nothing still turns every hook off. `handoff`, `land` and CI see the commit afterwards.

## Q6 Evidence and words

- `finish <id>` sets the task done and writes the evidence from the results: command, counts, commit. Manual checks are still written by hand.
- The README and the specification promise only what holds, below.

## Q7 This repository first

Split `npm test` into gates with inputs, run `resaledger ci` in its own CI, fail on zero test files, repair the two tests that depend on where Node is installed, and run a nightly job that switches off one refusal at a time and expects a red test. Then `1.0.0-rc.5`.

## What can be promised

| | CI that can block a merge | CI that cannot block | No CI |
| --- | --- | --- | --- |
| Code without a task or outside the small class | refused | reported | refused by hooks; a deliberate bypass is seen by `land` |
| "The tests pass" without a run | cannot be merged | visible on the base after the merge | guards against haste and forgetting, not against a lie |
| Two green lanes that break each other | cannot be merged | red on the base at once | refused by `land`; a plain `git merge` on the base is seen by `handoff` |

## Repositories on rc.3 and rc.4

`update` renews the guard and the hooks and removes `verified/`. The configuration keeps working unchanged, with every gate reading everything, so nothing gets weaker or faster until the project declares inputs. The first `verify` runs in full. Open lanes keep their own guard until they merge the base.

## Not taken from the review

`Depends on`, phases, commit style and the attribution rule stay: they cost no run time, projects use them, and removing them breaks the format. A test that must fail on the base's code is offered as a command, not required, because a refactoring test rightly passes on both.

## Order and measure

Q1, Q2, Q3, Q4, Q5, Q6, Q7. Each step has tests that fail before it. The measure is this repository on the same machine: a one-line change to a guide, to the installer and to the guard, before and after. Before: 29 s for each code change (one run, 8 GB limit), and no run at all for a guide although tests read it. The parts take 13 s (guides and repository files), 9 s (installer) and 8 s (three guard files).

## For the owner

1. Small changes may pass without a task (Q3).
2. "Can't fake" is promised only where CI runs the gates (What can be promised).
3. Stamps are no longer committed (Q1).
4. `ci.runGates: false` goes away (Q2).
5. Which other provider's model reviews this plan before the build.
