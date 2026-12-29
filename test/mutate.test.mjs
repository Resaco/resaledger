// scripts/mutate.mjs and scripts/test.mjs: what counts as a refusal, how one is switched off, and
// that a test run with nothing in it fails.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { refusals, switchOff } from '../scripts/mutate.mjs'
import { PACKAGE, temporary } from './helpers.mjs'
import { test } from './parts.mjs'

test('a refusal is a call that reports or stops, not its definition, a comment or another call', () => {
  const source = [
    'function report(line, message) {',
    '  problems.push({ line, message })',
    '}',
    "// report('in a comment')",
    "if (bad) claimRefuse('no')",
    "if (worse) fail(\n  'never')",
    'list.push(1)',
    'failing(2)'
  ].join('\n')
  assert.deepEqual(refusals(source).map(({ line }) => line), [2, 5, 6])
})

test('a refusal that is switched off still parses, and does nothing', () => {
  const source = "const said = []\nconst fail = (text) => said.push(text)\nif (true) fail('no', { a: 1 })\nreturn said.length"
  const [place] = refusals(source)
  assert.equal(new Function(source)(), 1)
  assert.equal(new Function(switchOff(source, place))(), 0)
})

test('a run that finds no tests fails', () => {
  const folder = temporary()
  mkdirSync(join(folder, 'scripts'))
  mkdirSync(join(folder, 'test'))
  cpSync(join(PACKAGE, 'scripts', 'test.mjs'), join(folder, 'scripts', 'test.mjs'))
  const result = spawnSync(process.execPath, [join(folder, 'scripts', 'test.mjs')], { encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /no test files found/)
  const unknown = spawnSync(process.execPath, [join(PACKAGE, 'scripts', 'test.mjs'), 'nothing'], { encoding: 'utf8' })
  assert.equal(unknown.status, 1)
  assert.match(unknown.stderr, /there is no group "nothing"/)
})
