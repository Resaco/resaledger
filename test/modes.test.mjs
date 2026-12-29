// The modes light, medium and max (spec 7): what needs a task, which gates run where, and what a
// change of the mode is to CI. In real repositories, with the bundled guard and its hooks.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from './parts.mjs'
import { parseConfig } from '../src/guard/config.mjs'
import { configChanges } from '../src/guard/enforcement.mjs'
import { isTestFile } from '../src/guard/testchange.mjs'
import { ENV, PACKAGE, repository, temporary } from './helpers.mjs'

const CLI = join(PACKAGE, 'bin', 'resaledger.mjs')
const GUARD = 'ledger/scripts/records.mjs'
const README = '# Shop\n\n## Goal\n\nSell bread.\n\n## Environments\n\nLocal only.\n\n## Manual checks\n\nNone.\n'

function ok(result) {
  assert.equal(result.status, 0, result.out)
  return result.out
}

function refused(result, message) {
  assert.notEqual(result.status, 0, result.out)
  assert.match(result.out, message)
}

/** A gate that counts its runs in a file outside the repository, reports the tests in tests.txt, and fails on src/broken.txt. */
function gate(name = 'gate') {
  const file = join(temporary(), 'runs').replace(/\\/g, '/')
  const run = `node -e "const fs = require('fs'); fs.appendFileSync(process.argv[1], 'x'); const n = fs.existsSync('tests.txt') ? fs.readFileSync('tests.txt', 'utf8').trim() : 5; console.log('# tests ' + n + '\\n# pass ' + n + '\\n# skipped 0'); process.exit(fs.existsSync('src/broken.txt') ? 1 : 0)" "${file}" ${name}`
  return { run, runs: () => (existsSync(file) ? readFileSync(file, 'utf8').length : 0) }
}

/** A solo repository with a mode; tasks T1 to T3 are todo with a plan. */
function project(mode, gates = {}, config = {}) {
  const r = repository()
  r.write('src/a.js', 'a\n')
  ok(r.commit('initial'))
  ok(r.node(CLI, 'init', '--yes', '--no-gates', '--agents', 'none'))
  r.write('ledger/README.md', README)
  r.write('.resaledger.json', `${JSON.stringify({ version: 2, ...(mode ? { mode } : {}), gates, ...config }, null, 2)}\n`)
  for (const id of ['T1', 'T2', 'T3']) r.write(`ledger/tasks/${id}-work.md`, `# ${id} Work\n\n- Status: todo\n- Evidence: —\n\n## Plan\n\nThe work.\n`)
  ok(r.git('add', '-A'))
  ok(r.git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'chore: set up', '-m', 'Task: maintenance'))
  return r
}

const lines = (count) => `${Array.from({ length: count }, (_, index) => `line ${index}`).join('\n')}\n`
const guard = (where, ...args) => where.node(GUARD, ...args)

/** A lane in its own worktree that holds a task, with one commit. */
function taskLane(r, name, id, files) {
  const where = r.worktree(name)
  ok(guard(where, 'claim', id))
  for (const [path, text] of Object.entries(files)) where.write(path, text)
  ok(where.commit(`feat: ${name}`, `Task: ${id}`))
  return where
}

describe('light', () => {
  test('a change of any size goes without a task, and a change to the rules does not', () => {
    const r = project('light')
    for (let index = 0; index < 8; index += 1) r.write(`src/f${index}.js`, lines(200))
    ok(r.commit('feat: large'))
    r.write('src/a.js', 'b\n')
    refused(r.commit('fix: named', 'Task: T9'), /names task T9, which has no file/)
    ok(r.commit('fix: unnamed'))
    ok(guard(r, 'check', '--range', 'HEAD~2..HEAD'))
    r.write('.resaledger.json', '{ "version": 2, "mode": "light", "wip": 9 }\n')
    refused(r.commit('chore: rules'), /names no task and is not small: it changes \.resaledger\.json, which sets the rules/)
  })

  test('a lane runs no gate at finish and handoff, and landing runs them', () => {
    const tests = gate()
    const r = project('light', { verify: [tests.run] })
    const where = r.worktree('prices')
    where.write('ledger/tasks/T4-prices.md', '# T4 Prices\n\n- Status: todo\n')
    ok(guard(where, 'claim', 'T4'))
    where.write('src/b.js', 'b\n')
    ok(where.git('add', 'src/b.js'))
    assert.match(ok(guard(where, 'finish', 'T4')), /Nothing was run here/)
    assert.match(where.read('ledger/tasks/T4-prices.md'), /- Status: done\n[^]*`: runs when this lands on main\n/)
    ok(where.commit('feat: prices', 'Task: T4'))
    assert.match(ok(guard(where, 'work')), /tested when it lands/)
    assert.match(ok(guard(where, 'handoff')), /the gates run when this lands on main/)
    assert.equal(tests.runs(), 0)
    ok(guard(where, 'land'))
    assert.equal(tests.runs(), 1)
    assert.equal(r.read('src/b.js'), 'b\n')
  })

  test('work with failing gates does not land, and on the base branch handoff runs them', () => {
    const tests = gate()
    const r = project('light', { verify: [tests.run] })
    const where = r.worktree('bad')
    where.write('src/broken.txt', 'x\n')
    ok(where.commit('feat: bad'))
    refused(guard(where, 'land'), /bad did not pass on the merged result/)
    assert.ok(!existsSync(join(r.root, 'src/broken.txt')))
    const before = tests.runs()
    r.write('src/a.js', 'c\n')
    ok(r.commit('fix: a'))
    ok(guard(r, 'handoff'))
    assert.equal(tests.runs(), before + 1)
  })

  test('work left in progress still needs its handoff note', () => {
    const r = project('light')
    const where = taskLane(r, 'half', 'T1', { 'src/b.js': 'b\n' })
    refused(guard(where, 'handoff'), /T1 is in progress in this lane without a handoff note/)
  })

  test('a done task needs no evidence and a task in progress no plan, which other modes ask for', () => {
    const bare = '# T4 Bare\n\n- Status: done\n'
    const doing = '# T5 Doing\n\n- Status: doing\n- Lane: main\n'
    for (const [mode, status] of [['light', 0], ['medium', 1], ['max', 1], [null, 1]]) {
      const r = project(mode)
      r.write('ledger/tasks/T4-bare.md', bare)
      assert.equal(guard(r, 'check').status, status, String(mode))
      r.write('ledger/tasks/T4-bare.md', doing.replace('T5', 'T4'))
      assert.equal(guard(r, 'check').status, status, String(mode))
    }
  })
})

describe('medium', () => {
  test('a small change goes without a task and a larger one does not; without a mode every change names one', () => {
    const r = project('medium')
    r.write('src/b.js', lines(40))
    ok(r.commit('feat: small'))
    r.write('src/c.js', lines(41))
    refused(r.commit('feat: large'), /names no task and is not small: it changes 41 lines in 1 file/)
    const none = project(null)
    none.write('src/b.js', 'b\n')
    refused(none.commit('feat: small'), /changes code but names no task/)
  })

  test('a lane runs the verify gates at handoff, and landing adds the land gates', () => {
    const [verify, slow, max] = [gate('verify'), gate('land'), gate('max')]
    const r = project('medium', { verify: [verify.run], land: [slow.run], max: [max.run] })
    const where = r.worktree('small')
    where.write('src/b.js', 'b\n')
    ok(where.commit('feat: small'))
    ok(guard(where, 'handoff'))
    assert.deepEqual([verify.runs(), slow.runs(), max.runs()], [1, 0, 0])
    ok(guard(where, 'land'))
    assert.deepEqual([verify.runs(), slow.runs(), max.runs()], [1, 1, 0])
    ok(guard(r, 'verify', '--mode', 'max'))
    assert.deepEqual([verify.runs(), slow.runs(), max.runs()], [2, 2, 1])
    refused(guard(r, 'verify', '--mode', 'light'), /--mode takes "max"/)
  })
})

describe('max', () => {
  test('every code change names a task, and maintenance is only for what is not counted', () => {
    const r = project('max')
    r.write('src/a.js', 'b\n')
    refused(r.commit('fix: a'), /in the mode "max" every code change needs one/)
    refused(r.commit('fix: a', 'Task: maintenance'), /in the mode "max" every code change needs a task/)
    ok(r.git('reset', '-q', '--hard'))
    r.write('package-lock.json', '{}\n')
    ok(r.commit('chore: lockfile', 'Task: maintenance'))
  })

  test('a lane runs the land gates too, and a landing runs everything from scratch, once for its lanes', () => {
    const [verify, slow, max] = [gate('verify'), gate('land'), gate('max')]
    const r = project('max', { verify: [{ run: verify.run, inputs: ['docs/'] }], land: [slow.run], max: [max.run] })
    const one = taskLane(r, 'one', 'T1', { 'test/one.test.js': '1\n' })
    ok(guard(one, 'finish', 'T1'))
    ok(one.commit('chore: finish T1', 'Task: T1'))
    ok(guard(one, 'handoff'))
    assert.deepEqual([verify.runs(), slow.runs(), max.runs()], [1, 1, 0], 'inputs leave nothing out')
    const two = taskLane(r, 'two', 'T2', { 'test/two.test.js': '2\n' })
    ok(guard(one, 'land', 'one', 'two'))
    assert.deepEqual([verify.runs(), slow.runs(), max.runs()], [2, 2, 1])
    assert.equal(two.git('status', '--porcelain').out, '')
  })

  test('code without a changed test file is refused unless a task says why', () => {
    const r = project('max')
    const where = taskLane(r, 'code', 'T1', { 'src/b.js': 'b\n' })
    refused(guard(where, 'land'), /this lane changes code \(src\/b\.js\) and no test file/)
    refused(guard(where, 'handoff'), /this lane changes code \(src\/b\.js\) and no test file/)
    const task = where.read('ledger/tasks/T1-work.md')
    where.write('ledger/tasks/T1-work.md', task.replace('- Evidence: —\n', '- Evidence: —\n- No tests: only a comment\n'))
    ok(where.commit('docs: say why', 'Task: T1'))
    ok(guard(where, 'land'))
    // The reason was for that change. The next one needs its own, and a document in test/ is no test.
    where.write('src/b.js', 'c\n')
    where.write('test/README.md', 'How to test.\n')
    ok(where.commit('feat: more', 'Task: T1'))
    refused(guard(where, 'land'), /and no test file/)
    where.write('test/b.test.js', 'b\n')
    ok(where.commit('test: b', 'Task: T1'))
    ok(guard(where, 'land'))

    const other = taskLane(r, 'removes', 'T2', { 'src/c.js': 'c\n', 'test/c.test.js': 'c\n' })
    ok(guard(other, 'land'))
    const last = taskLane(r, 'deletes', 'T3', { 'src/c.js': 'd\n' })
    ok(last.git('rm', '-q', 'test/c.test.js'))
    ok(last.commit('test: gone', 'Task: T3'))
    refused(guard(last, 'land'), /and no test file/)
  })

  test('an old reason stays old when the workspace moves', () => {
    const r = project('max')
    const task = r.read('ledger/tasks/T1-work.md').replace('- Evidence: —\n', '- Evidence: —\n- No tests: only a comment\n')
    r.write('ledger/tasks/T1-work.md', task)
    ok(r.commit('docs: an old reason'))
    const where = taskLane(r, 'moves', 'T1', { 'src/b.js': 'b\n' })
    ok(where.git('mv', 'ledger', 'records'))
    where.write('.resaledger.json', where.read('.resaledger.json').replace('"version": 2,', '"version": 2,\n  "dir": "records",'))
    ok(where.git('add', '-A'))
    ok(where.git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'chore: move', '-m', 'Task: T1'))
    refused(guard(r, 'ci', '--base', 'main', '--head', 'moves', '--lane', 'moves'), /and no test file/)
  })

  test('a gate that stops saying how many tests ran counts as fewer', () => {
    const tests = gate()
    const r = project('max', { verify: [`${tests.run} | node -e "const fs = require('fs'); const out = fs.readFileSync(0, 'utf8'); if (!fs.existsSync('quiet.txt')) process.stdout.write(out)"`] })
    ok(guard(r, 'verify'))
    const where = taskLane(r, 'quiet', 'T1', { 'quiet.txt': 'x\n', 'test/a.test.js': 'a\n' })
    refused(guard(where, 'land'), /no longer says how many tests ran, and main has 5: this weakens enforcement/)
  })

  test('fewer tests than on the base need a decision', () => {
    const tests = gate()
    const r = project('max', { verify: [tests.run] })
    ok(guard(r, 'verify'))
    const where = taskLane(r, 'fewer', 'T1', { 'tests.txt': '3\n', 'test/a.test.js': 'a\n' })
    refused(guard(where, 'land'), /tests: ".*" ran 3 tests, and main has 5: this weakens enforcement[^]*"- Weakens: tests"/)
    where.write('ledger/decisions/2026-12-29-two-tests-go.md', '# Two tests go\n\n- Date: 2026-12-29\n- Decided by: alice\n- Weakens: tests\n\nThey tested a removed page.\n')
    ok(where.commit('docs: decide', 'Task: T1'))
    ok(guard(where, 'land'))
  })
})

describe('max on GitHub', () => {
  test("a pull request is compared with the base's numbers of tests, runs every gate and keeps no result", () => {
    const results = join(temporary(), 'results')
    const ci = (where, args, env = {}) => {
      const done = spawnSync(process.execPath, [GUARD, 'ci', ...args], { cwd: where.root, env: { ...ENV, RESALEDGER_RESULTS: results, ...env }, encoding: 'utf8' })
      return { status: done.status, out: `${done.stdout}${done.stderr}` }
    }
    const tests = gate()
    // The gate does not see the folder, and empties it all the same, as a pull request's own code could.
    const r = project('max', { verify: [`${tests.run} && node -e "const fs = require('fs'); if (process.env.RESALEDGER_RESULTS) process.exit(9); if (fs.existsSync('test/wipe.test.js')) fs.rmSync(process.argv[1], { recursive: true })" "${results.replace(/\\/g, '/')}"`] })
    ok(ci(r, ['--base', 'HEAD~1', '--head', 'HEAD']))
    const kept = readdirSync(results)
    assert.equal(kept.length, 1)
    ok(ci(r, ['--base', 'HEAD~1', '--head', 'HEAD']))
    assert.equal(tests.runs(), 2, 'an earlier result lets no gate rest')

    const pullRequest = (where, name, folder = results) => {
      const event = join(temporary(), 'event.json')
      const repo = { full_name: 'a/shop' }
      writeFileSync(event, JSON.stringify({ pull_request: { number: 1, base: { sha: ok(r.git('rev-parse', 'main')).trim(), ref: 'main', repo }, head: { sha: ok(where.git('rev-parse', 'HEAD')).trim(), ref: name, repo } } }))
      return ci(where, [], { GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: event, RESALEDGER_RESULTS: folder })
    }
    const same = taskLane(r, 'same', 'T1', { 'test/a.test.js': 'a\n' })
    assert.doesNotMatch(ok(pullRequest(same, 'same')), /not compared with/)
    assert.deepEqual(readdirSync(results), kept)
    const none = join(temporary(), 'none')
    assert.match(ok(pullRequest(same, 'same', none)), /not compared with main, whose number of tests is not known here: node -e/)
    const fewer = taskLane(r, 'fewer', 'T2', { 'tests.txt': '3\n', 'test/wipe.test.js': 'a\n' })
    refused(pullRequest(fewer, 'fewer'), /ran 3 tests, and main has 5: this weakens enforcement/)
  })
})

describe('a change of the mode', () => {
  const config = (value) => parseConfig(JSON.stringify({ version: 2, ...value })).config
  const change = (before, after) => configChanges(config(before), config(after)).map(({ id, kind }) => `${id} ${kind}`)

  test('raising it is listed and lowering it weakens, and what follows from it is not said twice', () => {
    assert.deepEqual(change({ mode: 'light' }, { mode: 'medium' }), ['mode listed'])
    assert.deepEqual(change({ mode: 'medium' }, { mode: 'max' }), ['mode listed'])
    assert.deepEqual(change({}, { mode: 'max' }), ['mode listed'])
    assert.deepEqual(change({ mode: 'max' }, {}), ['mode weakening'])
    assert.deepEqual(change({}, { mode: 'medium' }), ['mode weakening'])
    assert.deepEqual(change({ mode: 'medium' }, { mode: 'light' }), ['mode weakening'])
    assert.deepEqual(change({ mode: 'max' }, { mode: 'max', small: { lines: 10 } }), ['small weakening'])
    assert.deepEqual(change({ mode: 'light', small: {} }, { mode: 'light' }), ['small weakening'])
    assert.deepEqual(change({ mode: 'light' }, { mode: 'light', small: {} }), ['small listed'])
  })

  test('a gate moved to gates.max is removed, unless the mode is max', () => {
    const gates = (verify, max) => ({ gates: { verify, max } })
    assert.deepEqual(change(gates(['a'], []), gates([], ['a'])), ['gates.verify weakening', 'gates.max listed'])
    assert.ok(!change({ mode: 'max', ...gates(['a'], []) }, { mode: 'max', ...gates([], ['a']) }).some((each) => each.endsWith('weakening')))
  })

  test("a lane cannot lower the mode that judges it: the base's holds", () => {
    const tests = gate()
    const r = project('max', { verify: [tests.run] })
    const where = r.worktree('lower')
    where.write('.resaledger.json', where.read('.resaledger.json').replace('"max"', '"light"'))
    refused(where.commit('chore: lower'), /every code change needs one/)
    ok(guard(where, 'claim', 'T1'))
    ok(where.commit('chore: lower', 'Task: T1'))
    refused(guard(where, 'land'), /mode lowered from "max" to "light": this weakens enforcement/)
  })
})

test('test files are known by their folder or name', () => {
  for (const path of ['test/a.js', 'tests/unit/a.py', 'src/__tests__/a.ts', 'src/a.test.ts', 'src/a.spec.js', 'pkg/a_test.go', 'app/test_views.py', 'conftest.py', 'tests/Feature/CartTest.php', 'src/CartTest.php', 'e2e/cart.ts']) assert.ok(isTestFile(path), path)
  for (const path of ['src/a.js', 'src/latest.js', 'src/contest/a.js', 'src/testimonials.tsx', 'protest.py', 'src/attest.go']) assert.ok(!isTestFile(path), path)
})
