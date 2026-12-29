// The gates: running the commands, keeping a result for each by what it reads, what makes a result
// invalid, and the commands through the bundle.
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from './parts.mjs'
import { sharedFolder } from '../src/guard/results.mjs'
import { PACKAGE, repository, run, temporary } from './helpers.mjs'

const GUARD = join(temporary(), 'records.mjs')
const built = run(PACKAGE, process.execPath, [join(PACKAGE, 'scripts', 'bundle.mjs'), '--out', GUARD])
if (built.status !== 0) throw new Error(`bundle failed: ${built.out}`)

const PASS = 'node -e "process.exit(0)"'
const LOUD_FAILURE = 'node -e "for (let i = 1; i <= 100; i++) console.log(\'line \' + i); process.exit(3)"'

/** A gate that appends one character to a file outside the repository, so a test can count runs. */
function counting(file) {
  return `node -e "require('fs').appendFileSync(process.argv[1], 'x')" "${file}"`
}

function runs(file) {
  return existsSync(file) ? readFileSync(file, 'utf8').length : 0
}

/** A repository with a configuration, a minimal workspace and some code, committed on main. */
function project(gates = { commit: [PASS], verify: [PASS] }) {
  const r = repository()
  r.write('.resaledger.json', `${JSON.stringify({ version: 2, gates }, null, 2)}\n`)
  r.write('ledger/README.md', '# Project\n\n## Goal\n\nA small app.\n\n## Environments\n\nLocal only.\n\n## Manual checks\n\nNone.\n')
  r.write('src/app.js', 'export const answer = 42\n')
  const committed = r.commit('initial')
  assert.equal(committed.status, 0, committed.out)
  return r
}

/** The results kept in the repository's common git folder, sorted by command. */
function results(r) {
  const folder = join(sharedFolder(r.root, 'results'))
  if (!existsSync(folder)) return []
  return readdirSync(folder)
    .map((name) => JSON.parse(readFileSync(join(folder, name), 'utf8')))
    .sort((a, b) => (a.run < b.run ? -1 : 1))
}

function verify(r, ...args) {
  return r.node(GUARD, 'verify', ...args)
}

function verified(r, ...args) {
  const result = verify(r, ...args)
  assert.equal(result.status, 0, result.out)
  return result.out
}

function committed(r, message) {
  const result = r.commit(message)
  assert.equal(result.status, 0, result.out)
}

describe('verify', () => {
  test('a failing gate stops the run, shows the last 80 lines and exits 1', () => {
    const r = project()
    const counter = join(temporary(), 'count')
    r.write('.resaledger.json', `${JSON.stringify({ version: 2, gates: { commit: [PASS, LOUD_FAILURE], verify: [counting(counter)] } }, null, 2)}\n`)
    committed(r, 'chore: gates')
    const failed = verify(r)
    assert.equal(failed.status, 1, failed.out)
    assert.equal(runs(counter), 0)
    assert.match(failed.out, /✔ node -e "process\.exit\(0\)"/)
    assert.match(failed.out, /… 20 lines above\nline 21\n/)
    assert.match(failed.out, /line 100\n✖ node -e .* exited with 3\n/)
    assert.doesNotMatch(failed.out, /line 20\n/)
    assert.match(failed.out, /not verified/)
    // The gate that passed keeps its result; the failed one and those after it have none.
    assert.deepEqual(results(r).map(({ run }) => run), [PASS])
  })

  test('a second run on the same content runs nothing, and nothing is there to commit', () => {
    const counter = join(temporary(), 'count')
    const r = project({ commit: [], verify: [counting(counter)] })
    assert.match(verified(r), /✔ verified: the gate passed on this code\. There is nothing to commit\./)
    assert.equal(runs(counter), 1)
    assert.equal(r.git('status', '--porcelain').out, '')
    assert.match(verified(r), /already verified/)
    assert.equal(runs(counter), 1)
    r.write('ledger/tasks/S1-start.md', '# S1 Start\n\n- Status: todo\n')
    committed(r, 'docs: a task')
    assert.match(verified(r), /already verified/)
    assert.equal(runs(counter), 1)
    verified(r, '--force')
    assert.equal(runs(counter), 2)
  })

  test('a forced run that fails takes the earlier result away', () => {
    const flag = join(temporary(), 'broken').replace(/\\/g, '/')
    const r = project({ commit: [], verify: [`node -e "process.exit(require('fs').existsSync(process.argv[1]) ? 1 : 0)" "${flag}"`] })
    verified(r)
    writeFileSync(flag, '')
    assert.match(verified(r), /already verified/)
    assert.equal(verify(r, '--force').status, 1)
    assert.deepEqual(results(r), [])
    assert.equal(verify(r).status, 1)
  })

  test('land gates run on the base branch and not in a lane', () => {
    const [own, land] = [join(temporary(), 'own'), join(temporary(), 'land')]
    const r = project({ commit: [], verify: [counting(own)], land: [counting(land)] })
    const lane = r.worktree('lane')
    verified(lane)
    assert.deepEqual([runs(own), runs(land)], [1, 0])
    verified(r)
    assert.deepEqual([runs(own), runs(land)], [1, 1])
    const only = project({ land: [counting(land)] }).worktree('lane')
    assert.match(verified(only), /There is nothing to verify on this branch; the land gates run when it lands on main/)
  })

  test('a change runs only the gates that read it', () => {
    const [unit, docs] = [join(temporary(), 'unit'), join(temporary(), 'docs')]
    const r = project({ commit: [], verify: [{ run: counting(unit), inputs: ['src/**'] }, { run: counting(docs), inputs: ['docs/**'] }] })
    verified(r)
    assert.deepEqual([runs(unit), runs(docs)], [1, 1])
    r.write('src/app.js', 'export const answer = 43\n')
    committed(r, 'feat: answer')
    assert.match(verified(r), /nothing it reads has changed since it passed/)
    assert.deepEqual([runs(unit), runs(docs)], [2, 1])
    r.write('docs/guide.md', '# Guide\n')
    committed(r, 'docs: guide')
    verified(r)
    assert.deepEqual([runs(unit), runs(docs)], [2, 2])
    r.write('tools/undeclared.js', '1\n')
    committed(r, 'feat: tools')
    verified(r)
    assert.deepEqual([runs(unit), runs(docs)], [3, 3])
    // Going back to content that passed before runs nothing.
    r.git('rm', '-q', 'tools/undeclared.js')
    committed(r, 'revert: tools')
    assert.match(verified(r), /already verified/)
  })

  test('worktrees of one clone share results; another content in another lane does not count', () => {
    const counter = join(temporary(), 'count')
    const r = project({ commit: [], verify: [counting(counter)] })
    verified(r)
    const lane = r.worktree('lane')
    assert.match(verified(lane), /already verified/)
    lane.write('src/app.js', 'export const answer = 44\n')
    committed(lane, 'feat: 44')
    verified(lane)
    assert.equal(runs(counter), 2)
    assert.match(verified(r), /already verified/)
  })

  test('a file a gate reads, Markdown too, must be the committed one: another worktree would trust the result', () => {
    const r = project({ commit: [], verify: [{ run: `node -e "process.exit(require('fs').readFileSync('README.md', 'utf8').includes('good') ? 0 : 1)"`, inputs: ['README.md', 'src/**'] }] })
    r.write('README.md', 'bad\n')
    committed(r, 'docs: a readme that fails')
    const lane = r.worktree('lane')
    r.write('README.md', 'good, but not committed\n')
    const refused = verify(r)
    assert.equal(refused.status, 1)
    assert.match(refused.out, /uncommitted files the gates read: README\.md\. Commit it first/)
    r.git('update-index', '--assume-unchanged', 'README.md')
    assert.match(verify(r).out, /git hides working-tree changes to files the gates read: README\.md is marked/)
    assert.equal(verify(lane).status, 1)
    assert.deepEqual(results(r), [])
  })

  test('a result is not kept when what the gate reads changes while it runs', () => {
    const r = project({ commit: [], verify: [`node -e "require('fs').appendFileSync('src/app.js', '// more')"`] })
    const changed = verify(r)
    assert.equal(changed.status, 1, changed.out)
    assert.match(changed.out, /passed, but what it reads changed while it ran, so the result is not kept: uncommitted code: src\/app\.js/)
    assert.deepEqual(results(r), [])
    const moving = project({ commit: [], verify: [`node -e "require('fs').writeFileSync('src/b.js', String(Date.now())); require('child_process').execSync('git add -A && git commit -qm next')"`] })
    const moved = verify(moving)
    assert.equal(moved.status, 1, moved.out)
    assert.match(moved.out, /changed while it ran, so the result is not kept\. Run verify again/)
    assert.deepEqual(results(moving), [])
  })

  test('a run that reports no tests fails; one that says nothing about tests passes', () => {
    const r = project({ commit: [], verify: [`node -e "console.log('# tests 0'); console.log('# suites 0'); console.log('# pass 0')"`] })
    const empty = verify(r)
    assert.equal(empty.status, 1, empty.out)
    assert.match(empty.out, /passed without running a test, which proves nothing/)
    assert.deepEqual(results(r), [])
  })

  test('the numbers of tests are shown, and fewer than on the base is said', () => {
    const r = project({ commit: [], verify: ['node tests.js'] })
    r.write('tests.js', "console.log('# tests 5\\n# suites 0\\n# pass 5')\n")
    committed(r, 'test: five')
    assert.match(verified(r), /✔ node tests\.js \([\d.]+ s, 5 tests\)/)
    const lane = r.worktree('lane')
    lane.write('tests.js', "console.log('# tests 3\\n# suites 0\\n# pass 3')\n")
    committed(lane, 'test: three')
    const out = verified(lane)
    assert.match(out, /✔ node tests\.js \([\d.]+ s, 3 tests, main had 5\)/)
    assert.match(out, /! node tests\.js ran 3 tests, fewer than the 5 on main/)
  })

  test('a personal prefix goes in front of the whole command', { skip: process.platform === 'win32' }, () => {
    const file = join(temporary(), 'said')
    const r = project({ commit: [], verify: [`test "$LIMIT" = 1 && echo 'it runs' > "${file}"`] })
    assert.equal(verify(r).status, 1)
    r.git('config', 'resaledger.gatePrefix', 'env LIMIT=1')
    verified(r)
    assert.equal(readFileSync(file, 'utf8'), 'it runs\n')
  })

  test('code that git hides with skip-worktree or assume-unchanged is refused, with how to undo it', () => {
    for (const flag of ['--skip-worktree', '--assume-unchanged']) {
      const counter = join(temporary(), 'count')
      const r = project({ commit: [], verify: [counting(counter)] })
      r.git('update-index', flag, 'src/app.js')
      r.write('src/app.js', 'export const answer = 0\n')
      assert.equal(r.git('status', '--porcelain').out, '', flag)
      const refused = verify(r)
      assert.equal(refused.status, 1, `${flag}: ${refused.out}`)
      assert.match(refused.out, /git hides working-tree changes to code: src\/app\.js is marked skip-worktree or assume-unchanged/, flag)
      assert.match(refused.out, /git update-index --no-skip-worktree --no-assume-unchanged <path>/, flag)
      assert.equal(runs(counter), 0, flag)
      assert.deepEqual(results(r), [], flag)
    }
  })

  test('a hidden record does not stop verify', () => {
    const r = project()
    r.git('update-index', '--skip-worktree', 'ledger/README.md')
    const verified = verify(r)
    assert.equal(verified.status, 0, verified.out)
  })

  test('a workspace file that code reads is code: changing it makes the result stale', () => {
    const r = project({ commit: [], verify: ['node app.js'] })
    r.write('ledger/evidence/config.js', 'module.exports = { ok: true }\n')
    r.write('app.js', 'process.exit(require("./ledger/evidence/config.js").ok ? 0 : 1)\n')
    assert.equal(r.commit('feat: read the configuration').status, 0)
    verified(r)
    r.write('ledger/evidence/config.js', 'module.exports = { ok: false }\n')
    const refused = verify(r)
    assert.equal(refused.status, 1, refused.out)
    assert.match(refused.out, /uncommitted code: ledger\/evidence\/config\.js\./)
    assert.equal(r.commit('docs: tweak').status, 0)
    const failed = verify(r)
    assert.equal(failed.status, 1, failed.out)
    assert.doesNotMatch(failed.out, /already verified/)
    assert.match(failed.out, /not verified/)
  })

  test('uncommitted code is refused and named: staged, unstaged and untracked', () => {
    const cases = {
      staged: (r) => {
        r.write('src/app.js', 'export const answer = 1\n')
        r.git('add', 'src/app.js')
        return 'src/app.js'
      },
      unstaged: (r) => {
        r.write('src/app.js', 'export const answer = 2\n')
        return 'src/app.js'
      },
      untracked: (r) => {
        r.write('src/new.js', 'export const added = true\n')
        return 'src/new.js'
      }
    }
    for (const [kind, change] of Object.entries(cases)) {
      const counter = join(temporary(), 'count')
      const r = project({ commit: [], verify: [counting(counter)] })
      const path = change(r)
      const refused = verify(r)
      assert.equal(refused.status, 1, `${kind}: ${refused.out}`)
      assert.match(refused.out, new RegExp(`uncommitted code: ${path.replace(/\./g, '\\.')}\\. Commit it first`), kind)
      assert.equal(runs(counter), 0, kind)
      assert.deepEqual(results(r), [], kind)
    }
  })

  test('the refusal names at most five paths, and uncommitted records do not count', () => {
    const r = project()
    for (let index = 1; index <= 7; index += 1) r.write(`src/file${index}.js`, `${index}\n`)
    r.write('ledger/tasks/S1-start.md', '# S1 Start\n\n- Status: todo\n')
    r.write('README.md', '# Readme\n')
    const refused = verify(r)
    assert.equal(refused.status, 1, refused.out)
    assert.match(refused.out, /uncommitted code: src\/file1\.js, src\/file2\.js, src\/file3\.js, src\/file4\.js, src\/file5\.js and 2 more\./)

    const clean = project()
    clean.write('ledger/tasks/S1-start.md', '# S1 Start\n\n- Status: todo\n')
    const verified = verify(clean)
    assert.equal(verified.status, 0, verified.out)
  })

  test('no gates: says so and exits 0', () => {
    const r = project({ commit: [], verify: [] })
    const result = verify(r)
    assert.equal(result.status, 0, result.out)
    assert.match(result.out, /No gates are configured/)
    assert.deepEqual(results(r), [])
  })

  test('an unknown option is refused', () => {
    const r = project()
    const result = verify(r, '--quick')
    assert.equal(result.status, 1)
    assert.match(result.out, /unknown option "--quick" for verify/)
  })
})

describe('gates', () => {
  test('lists the commit gates and the verify gates, with none for an empty list', () => {
    const r = project({ commit: ['npm run lint'], verify: [] })
    const listed = r.node(GUARD, 'gates')
    assert.equal(listed.status, 0, listed.out)
    assert.equal(
      listed.out,
      'Commit gates (pre-commit runs them on every commit that changes what they read):\n  npm run lint\nVerify gates ("verify" runs them after the commit gates):\n  none\nLand gates (CI and "land" run them on the merged result, and "verify" on main):\n  none\n'
    )
  })

  test('refuses a missing configuration', () => {
    const r = repository()
    const listed = r.node(GUARD, 'gates')
    assert.equal(listed.status, 1)
    assert.match(listed.out, /\.resaledger\.json is missing/)
  })
})
