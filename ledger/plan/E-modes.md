# E: modes

Status: approved · 2026-12-29 · by Niko Alho

Projects differ in how much a mistake costs. Until now every project paid for the same records and the same runs. In the repositories that use ResaLedger much, a third or more of the commits touch only task files, and each lane waits for a full test run of its own. [The decision](../decisions/2026-12-29-modes-light-medium-and-max.md) has the measurement.

## The modes

| | light | medium | max |
| --- | --- | --- | --- |
| A task is needed | for work left unfinished or handed over | for a change over 40 lines or 5 files | for every code change |
| `Task:` line in a commit | optional; names a real task when given | when a task is needed | always |
| Plan and evidence in a task | optional | required | required |
| Gates in a lane, at `finish` and `handoff` | none, only told | commit and verify, those whose inputs changed | commit, verify and land, on all code |
| Gates before the base (`land`, CI), and when working on the base | those whose inputs changed | the same, with the land gates | all, from scratch, with `gates.max` |
| Fewer tests than on the base | told | told | refused without a decision |
| A code change without a test change | – | – | refused unless a task says why |

In every mode the hooks are on, a protected branch is protected, a task belongs to the lane that holds it, a change to the rules needs a task, and nothing lands with failing gates. Raising the mode is free; lowering it is a weakening change.

## E1 One commit for the work and its closed task

`finish` accepts staged work: when everything the gates read is staged, it runs them on that, writes the evidence, closes the task and stages the task file, so that one commit holds both. The key of a result is the content the gate read, so the result holds for the commit. Unstaged changes are still refused.

Done when a task goes from `doing` to `done` in the commit that holds its code, and `handoff` after it runs nothing.

## E2 The mode key, light and medium

The key with its defaults, in the hooks, `check`, `finish`, `handoff`, `work`, `land` and `ci`. The base's mode judges, as with every rule. Changes to it are listed or weakening.

Done when each row of the table is tested for light and medium, and a project without the key passes every test it passed before.

## E3 Max

`gates.max`; every gate reads all code; a landing and CI take no earlier result; fewer tests than on the base need a decision that `Weakens: tests`; a code change without a changed test file needs a `No tests:` field in a task the lane names. `verify --mode max` runs the whole set once in any project.

Done when each row of the table is tested for max.

## E4 Installer and words

`init` asks for the mode and offers medium. The block in `AGENTS.md` is short in light. `update` renews it when the mode has changed. Specification, format, guides, README and changelog.

## E5 Measured

The same changes in each mode and with 1.0.0-rc.5: time and commits. The attacks of the outside review again, in all three modes.
