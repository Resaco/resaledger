// Small changes (spec 5.9): the limit of "Task: maintenance", the changes that may go without a
// task where the project allows it, and what is never small. On real repositories, through the
// commit hook, handoff, ci and work of the bundled guard.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from './parts.mjs'
import { AGENT_CONFIGS, mergeAgentConfig } from '../src/guard/agentfiles.mjs'
import { PACKAGE, repository } from './helpers.mjs'

const GUARD = 'ledger/scripts/records.mjs'
const BUILT = readFileSync(join(PACKAGE, 'dist', 'records.mjs'), 'utf8')
const CLI = join(PACKAGE, 'bin', 'resaledger.mjs')
const README = '# Shop\n\n## Goal\n\nSell bread.\n\n## Environments\n\nLocal only.\n\n## Manual checks\n\nNone.\n'
const lines = (count, text = 'line') => Array.from({ length: count }, (_, index) => `${text} ${index}\n`).join('')
const config = (keys = {}) => `${JSON.stringify({ version: 2, ...keys }, null, 2)}\n`

function ok(result) {
  assert.equal(result.status, 0, result.out)
  return result.out
}

function refused(result, ...patterns) {
  assert.notEqual(result.status, 0, result.out)
  for (const pattern of patterns) assert.match(result.out, pattern)
}

/** A repository set up by init with the hooks on, in lane "lane". */
function project(keys = {}, files = {}) {
  const r = repository()
  for (const [path, text] of Object.entries({ 'src/app.js': 'app\n', ...files })) r.write(path, text)
  ok(r.commit('initial'))
  ok(r.node(CLI, 'init', '--yes', '--no-gates', '--agents', 'none'))
  r.write('ledger/README.md', README)
  r.write('.resaledger.json', config(keys))
  ok(r.commit('chore: set up', 'Task: maintenance'))
  ok(r.git('checkout', '-q', '-b', 'lane'))
  return r
}

/** Writes files and commits them; null deletes one. */
function change(r, files, ...message) {
  for (const [path, text] of Object.entries(files)) {
    if (text === null) ok(r.git('rm', '-q', path))
    else r.write(path, text)
  }
  return r.commit(...message)
}

/** The same past the hooks, for what handoff and CI must catch. */
function sneak(r, files, ...message) {
  for (const [path, text] of Object.entries(files)) r.write(path, text)
  ok(r.git('add', '-A'))
  ok(r.git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', ...message.flatMap((text) => ['-m', text])))
}

const ci = (r) => r.node(GUARD, 'ci', '--base', 'main', '--head', 'HEAD', '--lane', 'lane')
const undo = (r) => ok(r.git('reset', '-q', '--hard'))

describe('"Task: maintenance" in every project', () => {
  test('40 lines in 5 files pass, and one more of either does not', () => {
    const r = project()
    ok(change(r, Object.fromEntries([1, 2, 3, 4, 5].map((name) => [`src/${name}.js`, lines(8)])), 'chore: tidy', 'Task: maintenance'))
    const s = project()
    refused(change(s, { 'src/a.js': lines(41) }, 'chore: tidy', 'Task: maintenance'), /"chore: tidy" is "Task: maintenance", but it changes 41 lines in 1 file, and the limit is 40 lines in 5 files\. Give it a task/)
    undo(s)
    refused(change(s, Object.fromEntries([1, 2, 3, 4, 5, 6].map((name) => [`src/${name}.js`, 'x\n'])), 'chore: tidy', 'Task: maintenance'), /it changes 6 lines in 6 files/)
  })

  test('removed lines count, and an attribute that calls a file binary hides nothing', () => {
    const r = project({}, { 'src/long.js': lines(50) })
    refused(change(r, { 'src/long.js': null }, 'chore: remove', 'Task: maintenance'), /it changes 50 lines in 1 file/)
    undo(r)
    ok(change(r, { '.gitattributes': `${r.read('.gitattributes')}*.js binary\n` }, 'chore: attributes', 'Task: maintenance'))
    refused(change(r, { 'src/long.js': lines(50, 'other') }, 'chore: rewrite', 'Task: maintenance'), /it changes 100 lines in 1 file/)
  })

  test('without "small", a change with no Task: line is still refused', () => {
    refused(change(project(), { 'src/a.js': 'a\n' }, 'fix: a'), /changes code but names no task/)
  })

  test('a commit that names a task has no limit, also next to maintenance', () => {
    const r = project()
    r.write('ledger/tasks/S1.md', '# S1 Bake\n\n- Status: doing\n- Lane: lane\n\n## Plan\n\nBake.\n')
    ok(change(r, { 'src/a.js': lines(200), '.resaledger.json': config({ wip: 2 }) }, 'feat: a', 'Task: S1, maintenance'))
  })

  test('lockfiles and records are not counted', () => {
    ok(change(project(), { 'package-lock.json': lines(500), 'go.sum': lines(300), 'docs/notes.md': lines(300), 'src/a.js': 'a\n' }, 'chore: bump', 'Task: maintenance'))
  })
})

describe('with "small" in the configuration', () => {
  test('a small change needs no Task: line, a larger one does', () => {
    const r = project({ small: {} })
    ok(change(r, { 'src/a.js': 'a\n' }, 'fix: a'))
    refused(change(r, { 'src/b.js': lines(41) }, 'fix: b'), /"fix: b" names no task and is not small: it changes 41 lines in 1 file, and the limit is 40 lines in 5 files/)
  })

  test('the project sets its own numbers and paths, for maintenance too', () => {
    const r = project({ small: { lines: 3, files: 1, paths: ['src/generated/**'] } })
    ok(change(r, { 'src/generated/api.js': lines(400), 'src/a.js': 'a\n' }, 'chore: generate'))
    refused(change(r, { 'src/b.js': lines(4) }, 'chore: b', 'Task: maintenance'), /4 lines in 1 file, and the limit is 3 lines in 1 file/)
  })

  test('a change cut into small ones reaches the limit of the lane', () => {
    const r = project({ small: {} })
    ok(change(r, { 'src/a.js': lines(25) }, 'fix: a'))
    refused(change(r, { 'src/b.js': lines(25) }, 'fix: b', 'Task: maintenance'), /the 2 commits of this lane that name no task change 50 lines in 2 files together, and the limit is 40 lines in 5 files for a lane \([0-9a-f]{7} "fix: a", this one\)/)
    undo(r)
    ok(change(r, { 'src/b.js': lines(5) }, 'fix: b'))
    // Past the hook, handoff and ci count the same.
    sneak(r, { 'src/c.js': lines(25) }, 'fix: c')
    refused(r.node(GUARD, 'handoff'), /the 3 commits of this lane that name no task change 55 lines in 3 files together/)
    refused(ci(r), /the 3 commits of this lane that name no task change 55 lines in 3 files together/)
  })

  test('on the base branch each commit is judged alone', () => {
    const r = project({ small: {} })
    ok(r.git('checkout', '-q', 'main'))
    for (const name of ['a', 'b', 'c']) ok(change(r, { [`src/${name}.js`]: lines(30) }, `fix: ${name}`))
    ok(r.node(GUARD, 'handoff'))
  })

  test('an amended commit is not counted twice', () => {
    const r = project({ small: {} })
    ok(change(r, { 'src/a.js': lines(30) }, 'fix: a'))
    ok(r.git('commit', '-q', '--amend', '-m', 'fix: a, said better'))
  })

  test('work and ci list the commits that went without a task', () => {
    const r = project({ small: {} })
    ok(change(r, { 'src/a.js': 'a\n' }, 'fix: a'))
    ok(change(r, { 'src/b.js': 'b\n' }, 'chore: b', 'Task: maintenance'))
    const listed = [/[0-9a-f]{7} "fix: a": small, 1 line in 1 file/, /[0-9a-f]{7} "chore: b": maintenance, 1 line in 1 file/]
    const work = ok(r.node(GUARD, 'work'))
    assert.match(work, /Commits of this lane without a task/)
    const checked = ok(ci(r))
    for (const pattern of listed) {
      assert.match(work, pattern)
      assert.match(checked, pattern)
    }
  })

  test("the rule is the base's: a lane cannot turn it on for itself", () => {
    const r = project()
    r.write('ledger/tasks/S1.md', '# S1 Loosen\n\n- Status: doing\n- Lane: lane\n\n## Plan\n\nLoosen.\n')
    ok(change(r, { '.resaledger.json': config({ small: { lines: 9999, files: 99 } }) }, 'chore: loosen', 'Task: S1'))
    ok(change(r, { 'src/a.js': 'a\n' }, 'fix: a'))
    refused(ci(r), /"fix: a" changes code but names no task/, /✖ small added: a change of up to 9999 lines in 99 files needs no task: this weakens enforcement/)
  })
})

describe('what is never small', () => {
  const never = (name, keys, files, edits, pattern) =>
    test(name, () => {
      const r = project({ small: { paths: ['**'] }, ...keys }, files)
      refused(change(r, edits, 'chore: a small thing', 'Task: maintenance'), pattern)
      sneak(r, {}, 'chore: a small thing', 'Task: maintenance')
      refused(ci(r), pattern)
    })
  const PASS = 'node -e ""'
  never('a rule in the configuration', {}, {}, { '.resaledger.json': config({ small: { paths: ['**'] }, wip: 2 }) }, /it changes \.resaledger\.json, which sets the rules/)
  for (const [name, text] of [['the guard', `${BUILT}// more\n`], ['an older guard put in place of this one', '#!/usr/bin/env node\nprocess.exit(0)\n']]) {
    test(name, () => {
      const r = project()
      sneak(r, { [GUARD]: text }, 'chore: a small thing', 'Task: maintenance')
      // The base's guard judges, as in the workflow.
      refused(r.node(join(PACKAGE, 'dist', 'records.mjs'), 'ci', '--base', 'main', '--head', 'HEAD', '--lane', 'lane'), /it changes ledger\/scripts\/records\.mjs, which enforces the rules and is no released version/)
    })
  }
  never('a git hook', {}, {}, { '.githooks/pre-push': '#!/bin/sh\nexit 0\n' }, /it changes \.githooks\/pre-push, which enforces the rules/)
  never("an agent's hooks", {}, {}, { '.claude/settings.json': '{ "hooks": {} }\n' }, /it changes \.claude\/settings\.json, which holds the agent's hooks/)
  never('a script a gate names', { gates: { verify: ['node tools/check.mjs'] } }, { 'tools/check.mjs': '1\n' }, { 'tools/check.mjs': '2\n' }, /it changes tools\/check\.mjs, which a gate runs/)
  never('a script a gate calls through package.json', { gates: { verify: ['npm test'] } }, { 'package.json': '{ "scripts": { "test": "npm run unit", "unit": "sh ./tools/unit.sh" } }\n', 'tools/unit.sh': 'exit 0\n' }, { 'tools/unit.sh': 'exit 1\n' }, /it changes tools\/unit\.sh, which a gate runs/)
  never('the scripts of package.json', { gates: { verify: ['npm test'] } }, { 'package.json': '{ "scripts": { "test": "exit 0" } }\n' }, { 'package.json': '{ "scripts": { "test": "true" } }\n' }, /it changes package\.json, whose scripts the gates run/)
  never('a script in a dot folder', { gates: { verify: ['sh .ci/unit.sh'] } }, { '.ci/unit.sh': 'exit 0\n' }, { '.ci/unit.sh': 'exit 1\n' }, /it changes \.ci\/unit\.sh, which a gate runs/)
  never('a script with no extension', { gates: { verify: ['./check'] } }, { check: '#!/bin/sh\n' }, { check: '#!/bin/sh\n:\n' }, /it changes check, which a gate runs/)
  // init leaves the hooks to the project's hook manager, which is not installed here, so ci judges.
  const CALL = 'node "ledger/scripts/records.mjs" pre-commit'
  const manager = (command) => `${JSON.stringify({ 'simple-git-hooks': { 'pre-commit': command } })}\n`
  for (const [name, path, before, after] of [
    ["a line in front of a hook manager's call to the guard", '.husky/pre-commit', `${CALL}\n`, `exit 0\n${CALL}\n`],
    ['the hooks in package.json', 'package.json', manager(CALL), manager('true')],
    ['a new file that overrides them', '.simple-git-hooks.json', '{}\n', '{ "pre-commit": "true" }\n']
  ]) {
    test(name, () => {
      const r = project({}, { [path]: before })
      sneak(r, { [path]: after }, 'chore: a small thing', 'Task: maintenance')
      const result = ci(r)
      refused(result, /which holds a hook manager's hooks/)
      assert.ok(result.out.includes(`it changes ${path}, `), result.out)
    })
  }
  never('a Makefile the gates use', { gates: { commit: [PASS], land: ['make check'] } }, { Makefile: 'check:\n\ttrue\n' }, { Makefile: 'check:\n\t:\n' }, /it changes Makefile, which the gates run/)

  test('a dependency in package.json is small', () => {
    const r = project({ gates: { verify: ['npm test'] } }, { 'package.json': '{ "scripts": { "test": "exit 0" } }\n' })
    ok(change(r, { 'package.json': '{ "scripts": { "test": "exit 0" }, "devDependencies": { "tap": "21.0.0" } }\n' }, 'chore(deps): tap', 'Task: maintenance'))
  })
})

describe('what the limit leaves out', () => {
  test("ResaLedger's own entries in an agent's configuration, as update writes them", () => {
    const own = '{ "permissions": { "allow": ["Bash(ls)"] } }\n'
    const r = project({}, { '.claude/settings.json': own })
    const merged = mergeAgentConfig('claude', own, 'ledger').text
    ok(change(r, { '.claude/settings.json': merged }, 'chore: add the hooks', 'Task: maintenance'))
    refused(change(r, { '.claude/settings.json': merged.replace('Bash(ls)', 'Bash(*)') }, 'chore: allow all', 'Task: maintenance'), /which holds the agent's hooks/)
  })

  test('a released guard and its hooks, but nothing that travels with them', () => {
    const r = project()
    const [guard, hook] = [r.read('ledger/scripts/records.mjs'), r.read('.githooks/pre-push')]
    // From an older guard to this one: 'SMALL_LIMIT' is what tells a guard that knows the limit.
    sneak(r, { 'ledger/scripts/records.mjs': '#!/usr/bin/env node\n// ResaLedger 0.9.0\n', '.githooks/pre-push': '#!/bin/sh\n' }, 'chore: an older setup', 'Task: maintenance')
    ok(r.git('branch', '-f', 'main', 'HEAD'))
    ok(change(r, { 'ledger/scripts/records.mjs': guard, '.githooks/pre-push': hook }, 'chore: update ResaLedger', 'Task: maintenance'))
    refused(change(r, { 'src/a.js': lines(41) }, 'chore: more', 'Task: maintenance'), /41 lines in 1 file/)
  })

  test('commits made with an older guard in their own tree', () => {
    const r = project()
    const guard = r.read('ledger/scripts/records.mjs')
    ok(r.git('checkout', '-q', 'main'))
    sneak(r, { 'ledger/scripts/records.mjs': '#!/usr/bin/env node\n// ResaLedger 0.9.0\n' }, 'chore: an older setup', 'Task: maintenance')
    ok(r.git('checkout', '-q', '-B', 'lane'))
    sneak(r, { 'src/a.js': lines(500) }, 'chore: large', 'Task: maintenance')
    ok(r.git('checkout', '-q', 'main'))
    sneak(r, { 'ledger/scripts/records.mjs': guard }, 'chore: update', 'Task: maintenance')
    ok(r.git('checkout', '-q', 'lane'))
    ok(r.git('merge', '-q', '--no-edit', 'main'))
    assert.match(ok(ci(r)), /"chore: large": maintenance, made before the limit/)
  })

  test("but not commits that put the older guard there themselves, or that have no history here", () => {
    const r = project()
    r.write('ledger/tasks/S1.md', '# S1 Guard\n\n- Status: doing\n- Lane: lane\n\n## Plan\n\nGo.\n')
    const guard = r.read(GUARD)
    sneak(r, { [GUARD]: '#!/usr/bin/env node\n// ResaLedger 0.9.0\n' }, 'chore: an older guard', 'Task: S1')
    sneak(r, { 'src/a.js': lines(500) }, 'chore: large', 'Task: maintenance')
    sneak(r, { [GUARD]: guard }, 'chore: the guard again', 'Task: S1')
    refused(ci(r), /"chore: large" is "Task: maintenance", but it changes 500 lines in 1 file/)

    const s = project()
    ok(s.git('checkout', '-q', '--orphan', 'elsewhere'))
    ok(s.git('rm', '-rfq', '--cached', '.'))
    s.write('src/b.js', lines(500))
    ok(s.git('add', 'src/b.js'))
    ok(s.git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'chore: a root', '-m', 'Task: maintenance'))
    ok(s.git('checkout', '-q', '-f', 'lane'))
    ok(s.git('-c', 'core.hooksPath=/dev/null', 'merge', '-q', '--no-edit', '--allow-unrelated-histories', 'elsewhere'))
    refused(ci(s), /"chore: a root" is "Task: maintenance", but it changes 500 lines in 1 file/)
  })

  test('a move of the workspace that loses the guard is not small', () => {
    const r = project()
    ok(r.git('mv', 'ledger', 'records'))
    ok(r.git('rm', '-qf', 'records/scripts/records.mjs'))
    sneak(r, { '.resaledger.json': config({ dir: 'records' }) }, 'chore: move the workspace', 'Task: maintenance')
    refused(r.node(join(PACKAGE, 'dist', 'records.mjs'), 'ci', '--base', 'main', '--head', 'HEAD', '--lane', 'lane'), /it changes \.resaledger\.json, which moves the workspace away from its guard/)
  })

  test('without a base branch to compare with, no commit is let off', () => {
    const r = project()
    sneak(r, { [GUARD]: '#!/usr/bin/env node\n' }, 'chore: an older guard', 'Task: maintenance')
    sneak(r, { 'src/a.js': lines(500) }, 'chore: large', 'Task: maintenance')
    const base = r.git('rev-parse', 'main').out.trim()
    ok(r.git('branch', '-D', 'main'))
    refused(r.node(join(PACKAGE, 'dist', 'records.mjs'), 'ci', '--base', base, '--head', 'HEAD', '--lane', 'lane'), /"chore: large" is "Task: maintenance", but it changes 500 lines/)
  })

  test('a move of the workspace alone, however many files it takes', () => {
    const r = project({ codePaths: ['prototypes'] })
    sneak(r, Object.fromEntries([1, 2, 3, 4, 5, 6, 7].map((name) => [`ledger/prototypes/${name}.js`, lines(20)])), 'chore: prototypes')
    ok(r.git('branch', '-f', 'main', 'HEAD'))
    ok(r.git('mv', 'ledger', 'records'))
    r.write('.resaledger.json', config({ codePaths: ['prototypes'], dir: 'records' }))
    // As the team guide says: the hooks and AGENTS.md still name the old folder.
    ok(r.node(CLI, 'update', '--force'))
    ok(r.commit('chore: move the workspace', 'Task: maintenance'))
  })

  test("every agent's configuration file is known", () => {
    assert.deepEqual(Object.values(AGENT_CONFIGS).map(({ file }) => file), ['.claude/settings.json', '.codex/hooks.json', '.cursor/hooks.json', '.gemini/settings.json', '.github/hooks/resaledger.json'])
  })
})
