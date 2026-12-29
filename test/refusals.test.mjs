// What every command refuses before it does anything: a folder that is no repository, a
// configuration that is not valid, and a repository without a commit.
import assert from 'node:assert/strict'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { PACKAGE, repository, run, temporary } from './helpers.mjs'
import { describe, test } from './parts.mjs'

const GUARD = join(temporary(), 'records.mjs')
const built = run(PACKAGE, process.execPath, [join(PACKAGE, 'scripts', 'bundle.mjs'), '--out', GUARD])
if (built.status !== 0) throw new Error(`bundle failed: ${built.out}`)

const README = '# Bakery\n\n## Goal\n\nBread.\n\n## Environments\n\nLocal only.\n\n## Manual checks\n\nNone.\n'
const COMMANDS = [
  ['work'],
  ['task', 'T1'],
  ['new', 'A title'],
  ['claim', 'T1'],
  ['changes'],
  ['check'],
  ['config'],
  ['gates'],
  ['verify'],
  ['finish', 'T1'],
  ['handoff'],
  ['land', 'lane-a'],
  ['hooks'],
  ['pre-commit'],
  ['commit-msg', 'MESSAGE'],
  ['pre-push']
]

describe('outside a git repository', () => {
  for (const args of COMMANDS) {
    test(args[0], () => {
      const result = run(temporary(), process.execPath, [GUARD, ...args])
      assert.equal(result.status, 1, result.out)
      assert.match(result.out, /not inside a git repository/)
      assert.doesNotMatch(result.out, /\n +at /, 'a stack trace')
    })
  }
})

describe('with a configuration that is not valid', () => {
  for (const args of COMMANDS.filter(([name]) => !['hooks', 'commit-msg', 'pre-push'].includes(name))) {
    test(args[0], () => {
      const r = repository()
      r.write('ledger/scripts/records.mjs', readFileSync(GUARD, 'utf8'))
      r.write('ledger/README.md', README)
      r.write('ledger/tasks/T1-bread.md', '# T1 Bread\n\n- Status: todo\n')
      r.write('.resaledger.json', '{ "version": 2, "gates": { "verify": "npm test" } }\n')
      assert.equal(r.git('add', '-A').status, 0)
      assert.equal(r.git('commit', '-q', '-m', 'chore: start').status, 0)
      const result = r.node('ledger/scripts/records.mjs', ...args)
      assert.equal(result.status, 1, result.out)
      assert.match(result.out, /gates\.verify/)
      assert.doesNotMatch(result.out, /\n +at /, 'a stack trace')
    })
  }
})

// A hook that cannot look at the change refuses it; letting it through would be the wrong way to fail.
describe('commit-msg when it cannot check the commit', () => {
  /** A project with one commit and a staged change; judge() runs commit-msg on it. */
  function staged() {
    const r = repository()
    r.write('ledger/scripts/records.mjs', readFileSync(GUARD, 'utf8'))
    r.write('ledger/README.md', README)
    r.write('.resaledger.json', '{ "version": 2 }\n')
    r.write('src/a.js', 'one\n')
    assert.equal(r.git('add', '-A').status, 0)
    assert.equal(r.git('commit', '-q', '-m', 'chore: start').status, 0)
    r.write('src/a.js', 'two\n')
    assert.equal(r.git('add', '-A').status, 0)
    r.write('.git/MESSAGE', 'fix: a\n\nTask: maintenance\n')
    const judge = (file = '.git/MESSAGE') => r.node('ledger/scripts/records.mjs', 'commit-msg', file)
    const passes = judge()
    assert.equal(passes.status, 0, passes.out)
    const lose = (rev) => {
      const oid = r.git('rev-parse', rev).out.trim()
      rmSync(join(r.root, '.git', 'objects', oid.slice(0, 2), oid.slice(2)), { force: true })
    }
    return { r, judge, lose }
  }
  function refused(result, message) {
    assert.equal(result.status, 1, result.out)
    assert.match(result.out, message)
    assert.doesNotMatch(result.out, /\n +at /, 'a stack trace')
  }

  test('no message file', () => {
    refused(staged().judge('.git/NOTHING'), /cannot read the commit message file \.git\/NOTHING/)
  })

  test('a staged configuration that is not valid', () => {
    const { r, judge } = staged()
    r.write('.resaledger.json', '{ "version": 2, "gates": { "verify": "npm test" } }\n')
    assert.equal(r.git('add', '-A').status, 0)
    refused(judge(), /This commit is refused\n.*gates\.verify/)
  })

  test('a MERGE_HEAD that names no commit', () => {
    const { r, judge } = staged()
    r.write('.git/MERGE_HEAD', `${'a'.repeat(40)}\n`)
    refused(judge(), /cannot read MERGE_HEAD, so this merge is not checked/)
  })

  test('a tree or a file that git has lost', () => {
    const tree = staged()
    tree.lose('HEAD^{tree}')
    refused(tree.judge(), /; the commit is refused/)
    refused(tree.r.node('ledger/scripts/records.mjs', 'handoff'), /resaledger: git /)
    const file = staged()
    file.lose('HEAD:src/a.js')
    refused(file.judge(), /; the commit is refused/)
  })
})

test('pre-push refuses a commit whose configuration is not valid', () => {
  const r = repository()
  r.write('ledger/scripts/records.mjs', readFileSync(GUARD, 'utf8'))
  r.write('.resaledger.json', '{ "version": 2, "gates": { "verify": "npm test" } }\n')
  assert.equal(r.git('add', '-A').status, 0)
  assert.equal(r.git('commit', '-q', '-m', 'chore: start').status, 0)
  const line = `refs/heads/lane ${r.git('rev-parse', 'HEAD').out.trim()} refs/heads/lane ${'0'.repeat(40)}\n`
  const result = run(r.root, process.execPath, ['ledger/scripts/records.mjs', 'pre-push', 'origin', 'url'], line)
  assert.equal(result.status, 1, result.out)
  assert.match(result.out, /This push is refused\n +lane: \.resaledger\.json.*gates\.verify/)
})

test('the end of an agent\'s turn says that the gates have not passed, and is quiet once they have', () => {
  const r = repository()
  r.write('ledger/scripts/records.mjs', readFileSync(GUARD, 'utf8'))
  r.write('ledger/README.md', README)
  r.write('.resaledger.json', '{ "version": 2, "gates": { "verify": ["node --version"] } }\n')
  assert.equal(r.git('add', '-A').status, 0)
  assert.equal(r.git('commit', '-q', '-m', 'chore: start').status, 0)
  const hook = (session, event) => run(r.root, process.execPath, ['ledger/scripts/records.mjs', 'hook', 'claude', event], JSON.stringify({ session_id: session, cwd: r.root }))
  for (const session of ['one', 'two']) assert.equal(hook(session, 'session-start').status, 0)
  r.write('src/a.js', '1\n')
  assert.equal(r.git('add', '-A').status, 0)
  assert.equal(r.git('commit', '-q', '--no-verify', '-m', 'fix: a', '-m', 'Task: maintenance').status, 0)
  const early = hook('one', 'stop')
  assert.equal(early.status, 2, early.out)
  assert.match(early.out, /the gates have not passed on the code at HEAD: run handoff/)
  assert.equal(r.node('ledger/scripts/records.mjs', 'verify').status, 0)
  assert.doesNotMatch(hook('two', 'stop').out, /the gates have not passed/)
})

describe('before the first commit', () => {
  for (const [name, message] of [['changes', /this repository has no commits yet/], ['verify', /there is no commit to verify yet/], ['finish', /there is no commit yet/], ['handoff', /there is no commit yet: commit your work first/]]) {
    test(name, () => {
      const r = repository()
      r.write('ledger/scripts/records.mjs', readFileSync(GUARD, 'utf8'))
      r.write('ledger/README.md', README)
      r.write('ledger/tasks/T1-bread.md', '# T1 Bread\n\n- Status: doing\n- Lane: main\n')
      r.write('.resaledger.json', '{ "version": 2, "gates": { "verify": ["node --version"] } }\n')
      const result = r.node('ledger/scripts/records.mjs', name, ...(name === 'finish' ? ['T1'] : []))
      assert.equal(result.status, 1, result.out)
      assert.match(result.out, message)
    })
  }
})
