// What every command refuses before it does anything: a folder that is no repository, a
// configuration that is not valid, and a repository without a commit.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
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
  ['hooks']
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
  for (const args of COMMANDS.filter(([name]) => name !== 'hooks')) {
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

describe('before the first commit', () => {
  for (const [name, message] of [['changes', /this repository has no commits yet/], ['verify', /there is no commit to verify yet/], ['finish', /there is no commit yet/]]) {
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
