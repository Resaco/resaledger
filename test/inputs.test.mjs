// What a gate reads: the patterns, the files every gate reads, and the key of a result.
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from './parts.mjs'
import { parseConfig } from '../src/guard/config.mjs'
import { gateKeys, gateReaders, matchesInputs } from '../src/guard/inputs.mjs'
import { repository } from './helpers.mjs'

const CONFIG = parseConfig('{ "version": 2 }').config
const EVERYTHING = { run: 'npm test', inputs: null }
const UNIT = { run: 'npm run unit', inputs: ['src/**', 'test/*.mjs'] }
const DOCS = { run: 'npm run docs', inputs: ['docs/', 'README.md'] }

/** The configuration with these verify gates. */
function withGates(gates) {
  return { ...CONFIG, gates: { commit: [], verify: gates, land: [] } }
}

/** The gates of a list that read a path, by command. */
function readers(gates, path) {
  const reads = gateReaders(withGates(gates))
  return gates.filter((gate) => reads(path, gate)).map(({ run }) => run)
}

describe('patterns', () => {
  const cases = [
    ['src/**', 'src/a.js', true],
    ['src/**', 'src/deep/er/a.js', true],
    ['src/**', 'srcs/a.js', false],
    ['src/**', 'lib/src/a.js', false],
    ['src/', 'src/deep/a.js', true],
    ['**/*.css', 'app.css', true],
    ['**/*.css', 'a/b/app.css', true],
    ['src/**/x.js', 'src/x.js', true],
    ['src/**/x.js', 'src/a/b/x.js', true],
    ['src/**/x.js', 'src/ax.js', false],
    ['test/*.mjs', 'test/a.mjs', true],
    ['test/*.mjs', 'test/sub/a.mjs', false],
    ['a?.js', 'ab.js', true],
    ['a?.js', 'a/.js', false],
    ['./README.md', 'README.md', true],
    ['a.js', 'abjs', false],
    ['[id].tsx', '[id].tsx', true],
    ['**', 'any/thing.md', true]
  ]
  for (const [pattern, path, expected] of cases) test(`${pattern} ${expected ? 'matches' : 'does not match'} ${path}`, () => assert.equal(matchesInputs(path, [pattern]), expected))
})

describe('who reads a path', () => {
  test('a gate without inputs reads all code and no Markdown or records', () => {
    assert.deepEqual(readers([EVERYTHING], 'src/app.js'), ['npm test'])
    assert.deepEqual(readers([EVERYTHING], 'README.md'), [])
    assert.deepEqual(readers([EVERYTHING], 'ledger/tasks/S1.md'), [])
  })

  test('a gate with inputs reads what they match, Markdown too', () => {
    assert.deepEqual(readers([UNIT, DOCS], 'src/app.js'), ['npm run unit'])
    assert.deepEqual(readers([UNIT, DOCS], 'docs/guide.md'), ['npm run docs'])
    assert.deepEqual(readers([UNIT, DOCS], 'CHANGELOG.md'), [])
  })

  test('a code file that no gate declares belongs to every gate', () => {
    for (const path of ['build.js', 'test/fixtures/a.json', '.resaledger.json', '.githooks/pre-commit', 'ledger/scripts/records.mjs'])
      assert.deepEqual(readers([UNIT, DOCS, EVERYTHING], path), ['npm run unit', 'npm run docs', 'npm test'], path)
  })

  test('files that define what a command runs belong to every gate, also when one gate declares them', () => {
    const gates = [{ run: 'a', inputs: ['**'] }, UNIT]
    for (const path of ['package.json', 'app/package.json', 'package-lock.json', 'pyproject.toml', 'requirements-dev.txt', 'Makefile', 'go.sum'])
      assert.deepEqual(readers(gates, path), ['a', 'npm run unit'], path)
    assert.deepEqual(readers(gates, 'my-package.json'), ['a'])
  })
})

describe('keys', () => {
  function project() {
    const r = repository()
    r.write('src/app.js', 'export const answer = 42\n')
    r.write('docs/guide.md', '# Guide\n')
    r.write('README.md', '# Project\n')
    r.write('CHANGELOG.md', '# Changes\n')
    r.write('package.json', '{}\n')
    assert.equal(r.commit('start').status, 0)
    return r
  }
  const keys = (r, source = { kind: 'commit', rev: 'HEAD' }, gates = [UNIT, DOCS, EVERYTHING]) => gateKeys(r.root, source, gates, withGates(gates)).map(({ key }) => key)

  /** Which keys a committed change moves, as the first letters u, d and e. */
  function moved(r, path, text) {
    const before = keys(r)
    r.write(path, text)
    assert.equal(r.commit(`change ${path}`).status, 0)
    const after = keys(r)
    assert.deepEqual(keys(r, { kind: 'index' }), after)
    return ['u', 'd', 'e'].filter((_, index) => before[index] !== after[index]).join('')
  }

  test('a change moves the keys of the gates that read it, and only those', () => {
    const r = project()
    assert.equal(moved(r, 'src/app.js', 'export const answer = 43\n'), 'ue')
    assert.equal(moved(r, 'docs/guide.md', '# A guide\n'), 'd')
    assert.equal(moved(r, 'CHANGELOG.md', '# Changelog\n'), '')
    assert.equal(moved(r, 'ledger/tasks/S1.md', '# S1 Start\n\n- Status: todo\n'), '')
    assert.equal(moved(r, 'package.json', '{ "scripts": {} }\n'), 'ude')
    assert.equal(moved(r, 'tools/new.js', '// nobody declares this\n'), 'ude')
    assert.equal(moved(r, 'tools/new.js', '// nor this\n'), 'ude')
  })

  test('the command, the mode and a removed file are part of the key; line endings on disk are not', () => {
    const r = project()
    const before = keys(r)
    assert.notEqual(keys(r, undefined, [{ ...UNIT, run: 'npm run other' }])[0], before[0])
    r.git('update-index', '--chmod=+x', 'src/app.js')
    assert.notEqual(keys(r, { kind: 'index' })[0], before[0])
    r.git('reset', '-q', '--hard')
    r.git('config', 'core.autocrlf', 'true')
    rmSync(join(r.root, 'src/app.js'))
    r.git('checkout', '--', '.')
    assert.match(r.read('src/app.js'), /\r\n$/)
    assert.deepEqual(keys(r, { kind: 'index' }), before)
    r.git('rm', '-q', 'src/app.js')
    assert.notEqual(keys(r, { kind: 'index' })[0], before[0])
  })
})
