// Kept results, the numbers of tests in the output of common runners, and turns.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from './parts.mjs'
import { pathToFileURL } from 'node:url'
import { countTests, keepResult, lastSeconds, readResult, sharedFolder } from '../src/guard/results.mjs'
import { budget, ENV, PACKAGE, repository, run, temporary } from './helpers.mjs'

const key = (index) => index.toString(16).padStart(64, '0')

describe('kept results', () => {
  test('a result is read back by its key only, and a damaged file is no result', () => {
    const folder = join(temporary(), 'results')
    assert.equal(readResult(folder, key(1)), null)
    keepResult(folder, key(1), { run: 'npm test', commit: 'abc', seconds: 3, tests: { total: 2, passed: 2 } })
    assert.deepEqual(readResult(folder, key(1)).tests, { total: 2, passed: 2 })
    assert.equal(readResult(folder, key(2)), null)
    writeFileSync(join(folder, `${key(2)}.json`), readFileSync(join(folder, `${key(1)}.json`)))
    assert.equal(readResult(folder, key(2)), null)
    writeFileSync(join(folder, `${key(3)}.json`), '{ "version": 1, ')
    assert.equal(readResult(folder, key(3)), null)
    assert.equal(lastSeconds(folder, 'npm test'), 3)
    assert.equal(lastSeconds(folder, 'npm run other'), null)
  })

  test('the oldest results are dropped when there are more than 500', () => {
    const folder = join(temporary(), 'results')
    mkdirSync(folder)
    for (let index = 1; index <= 500; index += 1) {
      writeFileSync(join(folder, `${key(index)}.json`), '{}')
      utimesSync(join(folder, `${key(index)}.json`), index, index)
    }
    keepResult(folder, key(501), { run: 'x', commit: 'abc', seconds: 1, tests: null })
    const names = readdirSync(folder)
    assert.equal(names.length, 400)
    assert.ok(names.includes(`${key(501)}.json`) && names.includes(`${key(102)}.json`) && !names.includes(`${key(101)}.json`))
  })

  test('worktrees share the folder', () => {
    const r = repository()
    r.write('a.txt', 'a\n')
    r.commit('start')
    const lane = r.worktree('lane')
    // git names the folder by its real path in a worktree, and temporary folders often stand behind a
    // link (macOS) or a short name (Windows).
    mkdirSync(sharedFolder(r.root, 'results'), { recursive: true })
    assert.equal(realpathSync.native(sharedFolder(lane.root, 'results')), realpathSync.native(sharedFolder(r.root, 'results')))
  })
})

describe('the number of tests', () => {
  const cases = {
    'node --test': ['ℹ tests 32\nℹ suites 3\nℹ pass 31\nℹ fail 0\n', 32, 31],
    'node --test in TAP': ['# tests 4\n# suites 0\n# pass 4\n# fail 0\n', 4, 4],
    'node --test with no files': ['ℹ tests 0\nℹ suites 0\nℹ pass 0\n', 0, 0],
    Jest: ['Test Suites: 1 passed, 1 total\nTests:       1 skipped, 5 passed, 6 total\n', 6, 5],
    'Jest with colours': ['\x1b[1mTests:       \x1b[22m\x1b[1m\x1b[32m5 passed\x1b[39m\x1b[22m, 5 total\n', 5, 5],
    'Jest with no tests': ['No tests found, exiting with code 0\n', 0, 0],
    Vitest: [' Test Files  1 passed (1)\n      Tests  5 passed | 1 skipped (6)\n', 6, 5],
    'Vitest with no files': ['No test files found, exiting with code 0\n', 0, 0],
    pytest: ['===== 5 passed, 1 skipped in 0.12s =====\n', 6, 5],
    'pytest -q': ['.....\n5 passed in 0.12s\n', 5, 5],
    'pytest with only warnings beside': ['== 947 passed, 3 warnings in 61.20s (0:01:01) ==\n', 947, 947],
    'pytest with no tests': ['===== no tests ran in 0.01s =====\n', 0, 0],
    Mocha: ['  12 passing (30ms)\n  2 pending\n', 14, 12],
    Playwright: ['  1 skipped\n  5 passed (3.2s)\n', 6, 5],
    'cargo test, two crates': ['test result: ok. 5 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.00s\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured\n', 6, 5],
    PHPUnit: ['OK (5 tests, 10 assertions)\n', 5, 5],
    'PHPUnit with skipped': ['Tests: 5, Assertions: 10, Skipped: 1.\n', 5, 4],
    unittest: ['Ran 5 tests in 0.001s\n\nOK\n', 5, 5]
  }
  for (const [name, [output, total, passed]] of Object.entries(cases)) test(name, () => assert.deepEqual(countTests(output), { total, passed }))

  test('output that no known runner wrote gives an unknown number, not zero', () => {
    for (const output of ['', 'All files are formatted.\n', 'ok  \texample.com/bakery\t0.1s\n', '0 problems\n']) assert.equal(countTests(output), null, output)
  })
})

describe('turns', () => {
  const module = pathToFileURL(join(PACKAGE, 'src', 'guard', 'turns.mjs')).href
  /** Holds a turn for a while, and until so many others have said that they wait. */
  const holder = (root, file, ms, waits = 0) =>
    `import { takeTurn } from ${JSON.stringify(module)}; import { appendFileSync, readFileSync } from 'node:fs'
     const release = takeTurn(${JSON.stringify(root)}, () => appendFileSync(${JSON.stringify(file)}, 'w'))
     appendFileSync(${JSON.stringify(file)}, '('); const start = Date.now()
     do await new Promise((r) => setTimeout(r, ${ms})); while (readFileSync(${JSON.stringify(file)}, 'utf8').split('w').length - 1 < ${waits} && Date.now() - start < 20000)
     appendFileSync(${JSON.stringify(file)}, ')'); release()`

  /** Starts processes that each hold a turn for a while; resolves to what they wrote, in order. */
  async function together(count, { limit, env = {}, waits = 0 }) {
    const base = temporary()
    const file = join(base, 'order')
    const config = join(base, 'gitconfig')
    writeFileSync(config, limit === null ? '' : `[resaledger]\n\tgateRuns = ${limit}\n`)
    const children = Array.from({ length: count }, () => {
      const root = repository().root
      const child = spawn(process.execPath, ['--input-type=module', '-e', holder(root, file, 300, waits)], { env: { ...ENV, GIT_CONFIG_GLOBAL: config, XDG_CACHE_HOME: join(base, 'cache'), RESALEDGER_TURN: '', ...env }, stdio: 'inherit' })
      return new Promise((resolve) => child.on('exit', resolve))
    })
    assert.deepEqual(await Promise.all(children), children.map(() => 0))
    return readFileSync(file, 'utf8')
  }

  test('runs in different repositories take turns by default, and say that they wait', async () => {
    const order = await together(3, { limit: null, waits: 2 })
    assert.equal(order.replaceAll('w', ''), '()()()')
    assert.equal(order.match(/w/g).length, 2)
  })

  test('with the limit off, or inside another run, nobody waits', async () => {
    assert.doesNotMatch(await together(2, { limit: 0 }), /w/)
    assert.doesNotMatch(await together(2, { limit: null, env: { RESALEDGER_TURN: '1' } }), /w/)
  })

  test('a turn whose process is gone is taken over', () => {
    const base = temporary()
    const cache = join(base, 'cache')
    const folder = join(cache, 'resaledger', 'turns')
    mkdirSync(folder, { recursive: true })
    const gone = run(base, process.execPath, ['-p', 'process.pid']).out.trim()
    writeFileSync(join(folder, '1.json'), JSON.stringify({ pid: Number(gone), root: '/gone', since: new Date().toISOString() }))
    const file = join(base, 'order')
    const config = join(base, 'gitconfig')
    writeFileSync(config, '')
    const root = repository().root
    const started = Date.now()
    const env = { ...ENV, GIT_CONFIG_GLOBAL: config, XDG_CACHE_HOME: cache, RESALEDGER_TURN: '' }
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', holder(root, file, 1)], { cwd: base, env, encoding: 'utf8' })
    assert.equal(child.status, 0, child.stderr)
    assert.equal(readFileSync(file, 'utf8'), '()')
    assert.ok(Date.now() - started < budget(5000))
    assert.equal(existsSync(join(folder, '1.json')), false)
  })
})
