# The ResaLedger format

This is the public contract of the ResaLedger 1.0 format, format version 2. It says what each file is called, what it holds and what the guard accepts, so that a person or an agent can write every record by hand. Where this document and the guard disagree, the guard is right and this document is a bug.

Every example in a block whose info string names a kind, such as `markdown task ledger/tasks/S4-store-documents.md`, is a file of one example workspace. A test parses the whole workspace with the guard's own parsers and requires that it has no problem.

Contents:

1. [Layout](#1-layout)
2. [Configuration](#2-configuration)
3. [Task files](#3-task-files)
4. [Decisions](#4-decisions)
5. [Log entries](#5-log-entries)
6. [Plans](#6-plans)
7. [Evidence](#7-evidence)
8. [Gate results](#8-gate-results)
9. [The workspace README](#9-the-workspace-readme)
10. [Commit messages](#10-commit-messages)
11. [What counts as code](#11-what-counts-as-code)
12. [Ids](#12-ids)
13. [Stability](#13-stability)

## 1. Layout

```text
.resaledger.json                         configuration
ledger/                                  the workspace ("dir"; default "ledger")
  README.md                              the project's slow facts: goal, environments, manual checks
  tasks/S4-store-documents.md            one file per task
  decisions/2026-10-14-bullet-fields.md  one file per decision
  log/2026-10-14-storage-routes.md       one file per log entry (optional)
  plan/                                  plans that tasks link to (optional)
  evidence/                              files that evidence links to (a convention)
  scripts/records.mjs                    the guard: one file, no dependencies
.githooks/                               pre-commit, pre-merge-commit, commit-msg, pre-push,
                                         reference-transaction
.gitattributes                           a line that keeps the hooks LF: .githooks/* text eol=lf
AGENTS.md                                a managed block with the protocol
.github/workflows/resaledger.yml         the CI check (installed in the team preset, offered in solo)
.claude/settings.json and others         agent hook configurations, for the agents that are present
```

- Folders are created with their first file. A new workspace holds `README.md` and `scripts/records.mjs`.
- The guard reads the Markdown files directly in `tasks/`, `decisions/` and `log/`. A Markdown file in a subfolder of these is reported as a problem, since it would never be read.
- Every Markdown file under `plan/`, at any depth, is a plan.

## 2. Configuration

`.resaledger.json` at the root of the repository. A complete solo configuration:

```json config
{
  "version": 2,
  "dir": "ledger",
  "gates": {
    "commit": ["npm run lint"],
    "verify": ["npm test", "npm run build"]
  }
}
```

A team configuration that also asks for Conventional Commits and refuses AI attribution trailers:

```json config
{
  "version": 2,
  "preset": "team",
  "commitStyle": "conventional",
  "aiAttribution": "forbid",
  "gates": {
    "commit": ["npm run lint"],
    "verify": ["npm test"]
  },
  "agent": {
    "deny": [{ "pattern": "\\bnpm publish\\b", "reason": "the owner publishes" }]
  }
}
```

Every key except `version` has a default. Keys marked † take their default from the preset.

| Key | Default | Rules |
| --- | --- | --- |
| `version` | required | The number `2`. Any other value is refused: `1` with a pointer to `npx resaledger migrate`, a newer one with a pointer to `npx resaledger update`. |
| `dir` | `"ledger"` | The workspace folder. See [folder names](#folder-names). |
| `preset` | `"solo"` | `"solo"` or `"team"`. |
| `mode` | none | `"light"`, `"medium"` or `"max"`: how much is recorded and tested. Without it, every code change needs a task. See [modes](#modes). |
| `base` | `"main"` | The branch work merges into. A non-empty string. |
| `protected` † | solo `[]`, team `[base]` | Branches nobody commits or pushes to directly. An array of non-empty strings. |
| `requirePushed` † | solo `false`, team `true` | `handoff` wants the lane pushed. `true` or `false`. |
| `claimPush` † | solo `false`, team `true` | `claim` commits and pushes the claim. `true` or `false`. |
| `branchPattern` | `""` | A regular expression that lane branch names must match; `""` means none. It must compile. |
| `branchPrefix` | `""` | A prefix for the branches that `claim` creates, such as `"feat/"`. |
| `wip` | `3` | Tasks `doing` per lane. A positive integer. |
| `lease` | `30` | Minutes a lane must have been quiet before `claim --take` takes its task. A positive integer. |
| `commitStyle` | `"free"` | `"free"` or `"conventional"`. See [commit messages](#10-commit-messages). |
| `aiAttribution` | `"allow"` | `"allow"` or `"forbid"`. See [commit messages](#10-commit-messages). |
| `codePaths` | `[]` | Folders inside the workspace whose files count as code. Each is written by the [folder-name rule](#folder-names), relative to the workspace. |
| `small` | by the [mode](#modes), else off | Lets a small change go without a task: `{}` for at most 40 changed lines in 5 files, or `lines`, `files` and `paths` (patterns that do not count) of your own. The same limit holds for `Task: maintenance`, also when this is off. See [small changes](#small-changes). |
| `gates.commit` | `[]` | Fast checks: commands that pre-commit runs on every commit that changes what they read. Each is a non-empty string, or `{ "run": "…", "inputs": ["…"] }`. See [gate results](#8-gate-results). |
| `gates.verify` | `[]` | Slow checks. `verify` runs them after the commit gates, and so does CI. Written like `gates.commit`. |
| `gates.land` | `[]` | The slowest checks, for what `base` will hold: CI and `land` run them on the merged result, and `verify` on the base branch. Written like `gates.commit`. |
| `gates.max` | `[]` | Checks that only the mode `max` runs, before the base branch, and `verify --mode max` in any project: load tests, mutation tests, every browser. Written like `gates.commit`. |
| `phases` | `[]` | An order of id prefixes for "Ready next", such as `["F", "S"]`. Each is one to four capital letters. |
| `agent.deny` | `[]` | Extra commands that agent hooks refuse: `{ "pattern": "…", "reason": "…" }`. `pattern` is a non-empty regular expression that must compile; `reason` is an optional string. |
| `agent.pushNeedsHandoff` | `false` | With `true`, agent hooks refuse an agent's `git push` while `handoff` fails in the worktree the push runs in, leaving out its check that the lane is pushed; a push after a change of the commits or the checkout in the same command, and a push from a lane without `.resaledger.json`, are refused too, and a dry run is not judged. `true` or `false`. See the [agents guide](guides/agents.md#push-only-what-is-handed-over). |

Further rules:

- A key close to a known key, within two letters of a known key of six letters or more or within one letter of a shorter one, at the top level, in `gates`, `ci` and `agent`, or in a deny rule, is refused as a typo, and the message names the known key. Any other unknown key is kept, with a notice from `check`, because a later 1.x release may have added it; `ci` lists a change to it without judging it.
- `gates`, `ci` and `agent` must be objects. A key left out takes its default.
- A preset only sets the defaults of `protected`, `requirePushed` and `claimPush`. A key written in the file wins over the preset, and over the mode.

### Modes

`mode` sets how much a project pays for its records and its tests.

| | light | medium | max |
| --- | --- | --- | --- |
| A task is needed | for work left unfinished or handed over | for a change over 40 lines or 5 files | for every code change |
| `Task:` line in a commit | optional; names a real task when given | when a task is needed | always |
| Plan and evidence in a task | optional | required | required |
| Gates in a lane, at `finish` and `handoff` | none; they say so | commit and verify, those whose inputs changed | commit, verify and land, on all code |
| Gates before the base (`land`, CI), and in work on the base itself | those whose inputs changed | the same, with the land gates | all, from scratch, with `gates.max` |
| Fewer tests than on the base | said | said | refused without a decision |
| A code change without a changed test file | – | – | refused, unless a task says why |

In every mode the hooks are on, a protected branch is protected, a task belongs to the lane that holds it, a change to the rules needs a task, and nothing reaches the base with failing gates through `land` or a required CI check.

- **light** is the fastest with several agents: a lane does not wait for a test run of its own, because the landing tests what the base will hold. The price is that a broken lane is found at the landing. On the base branch itself there is no landing, so `handoff` runs the gates there.
- **medium** tests each lane before it is handed over.
- **max** takes no earlier result before the base, not even on the same content, and ignores `inputs`. A code change adds or changes a test file, or one of its tasks gets a `No tests:` field with the reason; a reason given for an earlier landing does not count again. A test file is known by its folder (`test/`, `tests/`, `__tests__/`, `spec/`, `e2e/`) or its name (`*.test.*`, `*.spec.*`, `*_test.*`, `test_*`, `*Test.php`, `conftest.py`). Fewer tests than on the base need a decision with `- Weakens: tests`. The numbers come from the clone's results, and on a pull request from the base's last run; a gate that no longer says its number counts as fewer. When the base's number is not known, nothing is compared, and the check says so.

Raising the mode is free. Lowering it is a [weakening change](guides/ci.md), and a project without a mode sits between `medium` and `max`. When a project leaves `light`, `check` names each done task that has no evidence yet; run it before the change. After a change of the mode, `npx resaledger update` renews the block in `AGENTS.md`, which is shorter in light.

### Folder names

`dir` and each `codePaths` entry are relative paths of `/`-separated names. Each name is made of letters, digits, `.`, `_` and `-`, is not `.` or `..`, and does not start with `-`. No name may be empty, so there is no leading, trailing or double `/`. The hooks and commands paste these paths into shell commands and YAML, so nothing in them may need quoting.

### The effective configuration

`node ledger/scripts/records.mjs config` prints the configuration with every default filled in. For `{ "version": 2 }` it prints:

```json effective
{
  "version": 2,
  "dir": "ledger",
  "preset": "solo",
  "mode": null,
  "base": "main",
  "protected": [],
  "requirePushed": false,
  "claimPush": false,
  "branchPattern": "",
  "branchPrefix": "",
  "wip": 3,
  "lease": 30,
  "commitStyle": "free",
  "aiAttribution": "allow",
  "codePaths": [],
  "small": null,
  "gates": {
    "commit": [],
    "verify": [],
    "land": [],
    "max": []
  },
  "phases": [],
  "agent": {
    "deny": [],
    "pushNeedsHandoff": false
  }
}
```

## 3. Task files

A task in progress:

```markdown task ledger/tasks/S4-store-documents.md
# S4 Store projects and documents on the server

- Status: doing
- Lane: s4-store-documents
- Depends on: S3
- Plan: [S-server.md](../plan/S-server.md#s4-store-projects-and-documents-on-the-server)
- Evidence: —

## Handoff

Routes and storage are done and tested. Next: the list view in the app
(`app/src/projects/List.tsx`). The tree is clean. Open question: the page size.
```

A finished task:

```markdown task ledger/tasks/S3-storage-routes.md
# S3 Storage routes

- Status: done
- Lane: s3-storage-routes
- Plan: [S-server.md](../plan/S-server.md#s3-storage-routes)
- Evidence:
  - `npm test -- server/routes`: 14 of 14
  - Checked by hand: [the run](../evidence/2026-10-07-storage.txt)
  - Not verified: the slow network case

## Notes

As built: one row per revision instead of a JSON column, because revisions are listed and diffed.
```

A task with its own plan instead of a plan file:

```markdown task ledger/tasks/S4.1-fix-the-flaky-upload-test.md
# S4.1 Fix the flaky upload test

- Status: todo
- Evidence: —

## Plan

The upload test fails about one run in twenty. Done when it passes 200 runs in a row.
```

A blocked task and a dropped one:

```markdown task ledger/tasks/S5-delivery-slots.md
# S5 Delivery slots

- Status: blocked
- Waiting for: owner, who picks the slot length
- Issue: #12
```

```markdown task ledger/tasks/S6-order-history.md
# S6 Order history

- Status: dropped
- Reason: split into S6.1 and S6.2
```

### File name and heading

- The file is `<dir>/tasks/<id>-<slug>.md` or `<dir>/tasks/<id>.md`, directly in `tasks/`.
- The file starts with a level-1 heading: `# <id> <title>`. The id is the first word.
- The id in the file name and the id in the heading must agree. The slug only helps people browsing the folder; it may go stale after a title change.
- The title is required and at most 100 characters.
- An id is unique among the tasks of the workspace. See [ids](#12-ids) for its form.

### Fields

Fields are a bullet list of `- Name: value` lines straight after the heading. Blank lines may separate the heading from the list; a blank line inside the list ends it. A name is letters and spaces. A value is the rest of the line. Nothing, `—`, `–` or `-` means empty. A field may hold a nested list instead of a value, indented by two spaces or a tab, as Evidence usually does. An indented line that is not a list item continues the value or the last item.

| Field | Required | Rules |
| --- | --- | --- |
| `Status` | always | `todo`, `doing`, `blocked`, `done` or `dropped`, in lowercase. |
| `Lane` | while `doing` | The branch that holds the task. Kept after `done` as history. |
| `Depends on` | no | Ids of tasks that exist, comma-separated or as nested items. Shown, not enforced as an order. |
| `Plan` | while `doing`, unless the file has a `## Plan` section with content | A Markdown link to a plan file or a section of one. The file or section must have content: a line that is neither blank nor a heading. A task cannot be `doing` while the linked file's [status line](#6-plans) says `proposal`. In the [mode](#modes) `light` it is optional. |
| `Evidence` | when `done`, except in the mode `light` | When not empty, at least one command in backticks, a Markdown link or an `http(s)` URL. Words alone are refused, also before `done`. |
| `Waiting for` | when `blocked` | Who or what unblocks it: `owner`, a person, a task id, an outside party. |
| `Reason` | when `dropped` | Why: split into other tasks, superseded, not needed. |
| `Issue` | no | The issue the task came from, as a link or `#123`. |
| `No tests` | no | Why a code change of the task has no test. Read in the mode `max`. |
| `Taken over from` | no | Written by `claim --take`: the previous lane and commit, and the number of the takeover, as in `s4-old at 1a2b3c4, takeover 2`. Without a number it is the first. When two lanes hold a task, the higher number does. With the same number, the lane whose name sorts first holds it. |

- A known field may appear only once.
- Other fields are allowed and kept. A field name close to a known one, ignoring case, is refused as a likely typo: within two letters of a known name of six letters or more, such as `Staus` for `Status`, or within one letter of a shorter one, such as `Lanes` or `Lnae` for `Lane`. A swap of two neighbouring letters counts as one. A free field such as `Later` is not taken for `Lane`. Pick names for your own fields that are not that close.
- Every relative link in the file must resolve inside the repository, and an anchor into a Markdown file must name one of its headings.

### Sections

| Section | Required | Rules |
| --- | --- | --- |
| `## Plan` | no | The goal and acceptance checks for a task with no separate plan. |
| `## Handoff` | while `doing`, at `handoff` | The present state, rewritten each time rather than appended. At most 1,500 characters. `handoff` also wants it rewritten after the last commit that changes code and names the task. |
| `## Notes` | no | Anything else: findings, what was tried, how the result differs from the plan. |

A section runs to the next heading of level 1 or 2. Why Handoff is capped and kept apart from Notes: notes that collect dated events grow into a diary that soon contradicts itself, and the handoff is the state now.

Tasks are never deleted, because a deleted task leaves commits whose `Task:` trailer names nothing. To split a task, add children (`S6.1`, `S6.2`) and either keep the parent as their umbrella or drop it with a Reason.

## 4. Decisions

```markdown decision ledger/decisions/2026-10-14-bullet-fields.md
# Task fields are bullets, not YAML front matter

- Date: 2026-10-14
- Decided by: alice
- Status: accepted

GitHub renders bullets with working links and front matter as a table of raw text.
A colon in a value breaks YAML. Agents already write `Field: value` lines reliably.
```

A decision that lets a weakening change to enforcement through, and the one it replaced:

```markdown decision ledger/decisions/2026-10-15-four-tasks-per-lane.md
# Four tasks per lane

- Date: 2026-10-15
- Decided by: alice
- Weakens: wip

Reviews wait a day, so each lane holds more open work.
```

```markdown decision ledger/decisions/2026-10-01-two-tasks-per-lane.md
# Two tasks per lane

- Date: 2026-10-01
- Decided by: bob
- Status: superseded by [four tasks per lane](2026-10-15-four-tasks-per-lane.md)

Small lanes merge sooner.
```

| Field | Required | Rules |
| --- | --- | --- |
| `Date` | yes | `YYYY-MM-DD`, a day that exists. The file name starts with the same date. |
| `Decided by` | yes | Who decided. |
| `Status` | no | `accepted`, which is also the meaning when it is missing or empty, or `superseded by <link>`, where the link resolves. |
| `Weakens` | no | Ids of changes to enforcement, separated by commas or spaces: `- Weakens: wip, gates.verify`. |

- The file is `<dir>/decisions/<date>-<slug>.md` and starts with a level-1 heading that says what was decided.
- A field may appear only once, and a field name within two letters of a known one is refused.
- A known field below the field list, such as a `- Weakens:` line after a blank line, is refused: there it would be text, not a field.
- A decision file is added once; marking it superseded is its only later edit.
- `Weakens` counts only in the pull request that adds the decision. CI lists every change to the configuration, the guard, the hooks, the workflow and `.gitattributes`, each with an id such as `wip`, `gates.verify`, `protected`, `guard`, `hooks/pre-commit` or `gitattributes`, and fails a weakening change that no added decision names. A hook that stops being executable weakens like a hook whose text changed.

## 5. Log entries

```markdown log ledger/log/2026-10-14-storage-routes.md
# 2026-10-14 · Storage routes, and why paging waits

- Lane: s4-store-documents
- Tasks: S4

What the task files do not say: what was tried and failed, and what was learned.
```

- The file is `<dir>/log/<date>-<slug>.md`. The heading is `# <date> · <title>`, with a middle dot (`·`) between single spaces, and the date in the heading equals the date in the file name.
- `Lane` and `Tasks` are optional. `Tasks` lists ids of tasks that exist, comma-separated.
- A log entry is optional. Write one when a session has a story worth keeping that belongs neither in a task's Notes nor in a decision; `handoff` does not ask for one.

## 6. Plans

Plans are free Markdown in `<dir>/plan/`, written before the work they describe. A plan may have a status line before its first `##` heading:

```markdown plan ledger/plan/S-server.md
# S The server

Status: approved · 2026-10-02 · alice

### S3 Storage routes

Routes to create, read and list documents, with tests for each.

### S4 Store projects and documents on the server

One table for projects, one for document revisions. Done when the app lists, opens and saves a project.
```

- The status line starts with `Status:` at the start of a line. Its parts are separated by `·`: the status, then optionally the date and who decided.
- The status is `proposal`, `approved`, `in progress` or `implemented`, in lowercase.
- A task cannot be `doing` while the plan file it links to says `proposal`.
- A task may also link to a Markdown file outside `plan/`; its status line counts in the same way.
- Differences between the plan and the result go into the task's Notes, not back into the plan, so lanes do not edit shared plan files.

## 7. Evidence

`<dir>/evidence/` holds the files that evidence links to. Its form is free. Keep evidence as `.txt`, `.log`, Markdown or images, such as a screenshot of work outside the code ([the guide](guides/outside-the-code.md)): a file with a [code extension](#11-what-counts-as-code) counts as code, so it needs a task and makes the gates run again.

```text evidence ledger/evidence/2026-10-07-storage.txt
Opened, saved and reopened a project with three documents. The list shows all three.
```

## 8. Gate results

`verify` runs the commit gates and then the verify gates on the committed code, and keeps a result for each one that passes. A gate that has a result for what it reads now is not run again. A gate can say what it reads:

```json config
{
  "version": 2,
  "gates": {
    "commit": ["npm run lint"],
    "verify": [
      { "run": "npm run test:unit", "inputs": ["src/**", "test/**"] },
      { "run": "npm run test:docs", "inputs": ["docs/", "README.md"] }
    ]
  }
}
```

- **What a gate reads.** A plain command reads all [code](#11-what-counts-as-code). With `inputs`, it reads what the patterns match, Markdown too: `*` stays within one name, `**` crosses folders, and a pattern that ends in `/` means the folder. Two kinds of code file belong to every gate whatever it declares: the files that define what a command runs (`package.json`, lockfiles, `pyproject.toml`, `Makefile` and the like, in any folder), and every code file that no gate declares.
- **A result** belongs to the command, the content of what the gate reads, the platform and the Node version. The same command on the same content is not run twice, in any lane or worktree. What git does not hold, such as installed packages, services and environment variables, is not part of the key: after a change there, `verify --force` runs every gate again. `verify --mode max` also runs `gates.land` and `gates.max`, in any project.
- **Staged work.** `finish` also tests what is staged, when nothing the gates read is changed or new beside it, and the result holds for the commit with the same content.
- **Where.** Results are JSON files in the clone's common git folder, `resaledger/results/`. They are never committed, and another clone has none. The newest 400 to 500 are kept.
- **When a pass counts.** Only when every file the gates read is the committed one, both before and after the run, with nothing hidden by `skip-worktree` or `assume-unchanged`. Otherwise one worktree's unsaved file would pass for every other worktree.
- **Tests that ran.** When the output of a known runner (node, Jest, Vitest, pytest, Mocha, Playwright, cargo, PHPUnit, unittest) says that there were no tests, the gate fails. The number of tests is shown, with the base's when it differs, and fewer than on the base is said. Other output gives no number, which never fails.
- **Turns.** On a machine, one `verify` at a time runs gates, across repositories; the others wait and say for whom. `git config --global resaledger.gateRuns <n>` changes the number, 0 turns waiting off, and `resaledger.gatePrefix` puts a command, such as a memory limit, in front of each gate. Both are personal settings that no committed file can set. The commit gates in pre-commit and the gates in CI do not wait.
- `handoff` runs the gates that have no result yet when everything else is in order and `gates.verify` is not empty; in the mode `light`, only on the base branch. So a new clone needs no extra command, only one wait. The agents' stop hook never starts a run; it says what is missing.

A result is a claim of this machine, not a proof: CI never reads it and runs the gates itself.

## 9. The workspace README

`<dir>/README.md` is the project's own text, which `update` never touches.

```markdown readme ledger/README.md
# The bakery shop

## Goal

An online shop where customers order bread for a delivery slot. It is finished when an order can be placed, paid and delivered.

## Environments

- Local only.

## Manual checks

1. **The order page reads well on a phone.** Compared at 390 px wide; passing: nothing overlaps and every button is reachable.
```

- `## Goal`, `## Environments` and `## Manual checks` are required, matched without regard to case. `## Risks` is optional, and so is any other section.
- No `##` section may be empty. "None" and "Local only" are valid answers.
- `init` writes `TODO(resaledger)` markers in the sections it cannot fill. Commits and `check` accept them; `handoff` fails while any line holds one.
- `work` prints the first sentence of the goal.

## 10. Commit messages

A commit that changes [code](#11-what-counts-as-code) names its task:

```text commit
feat(server): store documents

Task: S4
```

```text commit
fix(server): close the upload stream on error

Task: S3, S4
```

```text commit
chore(deps): bump the test runner

Task: maintenance
```

- Every line of the body that starts with `Task:` counts; the subject line never does. Its value is a comma-separated list. Several `Task:` lines add up.
- `Task: maintenance`, in lowercase, is for a [small](#small-changes) change with no behaviour change: formatting, a dependency bump, a tooling fix.
- Any other value must be a task id. Each named task must exist and be `doing` or `done` in the commit's own tree.
- The lane rule: the task's `Lane` must be the current branch, or have been set after the start of the range being checked. For commit-msg the start is `HEAD`, so a claim in the same commit counts; for pre-push, `handoff` and CI it is where the range starts. A detached `HEAD` skips this rule.
- A commit that changes only records or documentation needs no task.

### Small changes

A change is small when it changes at most 40 lines in 5 files, or what `small` in the configuration sets. `Task: maintenance` needs a small change in every project. With `small` in the configuration, or in the mode `medium`, a small change may also have no `Task:` line at all. In the mode `light` there is no limit, and in `max` no code change is small.

1. An update of the guard, a git hook, the workflow or ResaLedger's entries in an agent's configuration to a released version is taken out first. The rest is judged on its own.
2. Some changes are never small: a rule in `.resaledger.json`, any other change to those files, and what a gate runs: a script it names, the `scripts` of `package.json`, a `Makefile`. `small.paths` cannot change that. Without a limit, in light, the scripts are not counted among these, and the rules are.
3. Lockfiles and what `small.paths` matches are not counted. Neither are records and documentation, which are not code.
4. Added and removed lines are counted, for each commit and for all the lane's commits that name no task together, from where the lane left the base.

The commit that adds ResaLedger, one that only moves the workspace, and commits made with a guard from before 1.0.0-rc.5 are not judged by the limit. `work`, `land` and CI list every commit that names no task.

Exemptions:

| Commit | Exempt when |
| --- | --- |
| A merge | Every code path it changes against a parent was also changed on another side, between the merge base and that other parent: a clean merge or a conflict resolution. Code changed only in the merge needs its own `Task:` line. |
| A revert | Its `This reverts commit <hash>.` line names an ancestor, and its change is exactly the inverse of that commit's change, compared by patch id. |
| A commit GitHub made merging a pull request | Only in CI's check of a push to the base, because the pull request was checked: GitHub's committer address on a merge commit or on a squash commit, whose subject ends in ` (#12)`. The address is trusted, not verified, so the output counts these commits and the base must be protected. |

A release commit is not exempt: one that changes code carries a `Task:` line, for example `Task: maintenance`, when the change is small. The message alone never exempts a commit.

With `commitStyle: "conventional"`, the subject is `type(scope)!: description`: a lowercase type, an optional scope and `!`, then `: ` and the description. git's `fixup! `, `squash! ` and `amend! ` prefixes are allowed. Merges and reverts are not checked.

With `aiAttribution: "forbid"`, a body line whose trailer key ends in `-by` or `-with`, such as `Co-authored-by:` or `Generated-with:`, is refused when it names an AI model, an assistant or its vendor, by name or by e-mail domain. The list is in the guard.

## 11. What counts as code

Code needs a task to commit and changes the fingerprint. Everything else does not.

| Where | Code |
| --- | --- |
| Outside the workspace | every tracked file that is not Markdown (`.md`, `.markdown`) |
| `.resaledger.json` and `.githooks/` | always |
| `<dir>/scripts/` | everything |
| A `codePaths` folder | everything except images (`.avif .gif .jpg .jpeg .png .svg .webp`) |
| A stamp that 1.0.0-rc.4 or older wrote, `<dir>/verified/<16 hex digits>.json` | no |
| Anywhere else in the workspace, `tasks/`, `decisions/`, `log/` and `plan/` too | files with a code extension: `.js .mjs .cjs .ts .tsx .jsx .json .yml .yaml .sh .py .rb .go .rs .toml`, in any case |

Examples, with `"codePaths": ["fixtures"]`:

```text code
yes  src/server/storage.js
yes  .resaledger.json
yes  .githooks/pre-commit
no   README.md
no   docs/format.md
yes  ledger/scripts/records.mjs
yes  ledger/fixtures/orders.csv
no   ledger/fixtures/oven.png
yes  ledger/evidence/run.json
no   ledger/evidence/run.txt
yes  ledger/plan/data.json
no   ledger/plan/S-server.md
no   ledger/tasks/S4-store-documents.md
no   ledger/verified/3f2a9c1e5b7d4a60.json
no   ledger/README.md
```

## 12. Ids

An id is one to four capital letters, a number, and optional `.number` parts: `S4`, `S4.1`, `API12`. An id is a name, not a position. Once it reaches the base branch it is never renumbered, renamed or reused.

- Planned tasks get their ids when the plan is written: `S1` to `S9`.
- Work found inside a task gets a child id: `new --under S4 "…"` creates `S4.1`. Only the lane that holds S4 creates its children, so these ids cannot collide.
- Other new tasks (`new S "…"`) take the next number after the highest one visible in this worktree, the other local worktrees and the fetched branches.
- The hooks and CI refuse a new id that another branch already has as a different task file. Renaming it is safe, because the id is new in this branch.
- Issue numbers work as ids too: `I123`.

## 13. Stability

- `version` in the configuration is the format version: 1 for agent-ledger 0.x, 2 for ResaLedger 1.x. A guard refuses a version it does not read and prints the command that fixes it.
- Within 1.x, changes are additive only: new optional fields and new commands. A 1.x guard reads the records of any 1.y workspace and keeps task and decision fields it does not know.
- A new configuration key is the exception: a guard refuses a key it does not know, so a workspace that uses a newer key needs a guard at least as new.
- The managed files are the guard, the git hooks, the `AGENTS.md` block and the agent hook configurations. `update` replaces one only when its content matches a released version, and never touches the README, the records or the project's own part of `AGENTS.md`. The guard's second line names its version: `// ResaLedger <version>`.
- A breaking change needs a new format version, a `migrate` step and a major release.
