// finish: a task becomes done with the gates' results as its evidence, in real repositories
// through the bundled guard.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from './parts.mjs'
import { finishLine, finishText } from '../src/guard/finish.mjs'
import { PACKAGE, repository, run, temporary } from './helpers.mjs'

const GUARD = join(temporary(), 'records.mjs')
const built = run(PACKAGE, process.execPath, [join(PACKAGE, 'scripts', 'bundle.mjs'), '--out', GUARD])
if (built.status !== 0) throw new Error(`bundle failed: ${built.out}`)

const TASK = 'ledger/tasks/T1-prices.md'
const COUNTS = 'node -e "console.log(\'# tests 3\\n# pass 3\\n# skipped 0\')"'

function task(fields = '- Evidence: —\n', rest = '\n## Plan\n\nPrices.\n') {
  return `# T1 Prices\n\n- Status: doing\n- Lane: main\n${fields}${rest}`
}

function workspace({ text = task(), gates = { verify: [COUNTS] } } = {}) {
  const r = repository()
  r.write('ledger/scripts/records.mjs', readFileSync(GUARD, 'utf8'))
  r.write('.resaledger.json', `${JSON.stringify({ version: 2, gates }, null, 2)}\n`)
  r.write('ledger/README.md', '# Bakery\n\n## Goal\n\nBread.\n\n## Environments\n\nLocal only.\n\n## Manual checks\n\nNone.\n')
  r.write(TASK, text)
  assert.equal(r.commit('chore: start').status, 0)
  r.finish = (...args) => r.node('ledger/scripts/records.mjs', 'finish', ...args)
  r.task = () => readFileSync(join(r.root, TASK), 'utf8')
  r.head = () => r.git('rev-parse', '--short', 'HEAD').out.trim()
  return r
}

describe('finishText', () => {
  const line = '`npm test`: passed, at 1234567'

  test('one result goes on the Evidence line, several make a list', () => {
    assert.match(finishText(task(), [line]), /- Status: done\n- Lane: main\n- Evidence: `npm test`: passed, at 1234567\n\n## Plan/)
    assert.match(finishText(task(), [line, line]), /- Evidence:\n {2}- `npm test`.*\n {2}- `npm test`.*\n\n## Plan/)
  })

  test('evidence written by hand stays, wrapped lines and items included, and lines of an earlier finish go', () => {
    const wrapped = finishText(task('- Evidence: [the page](https://example.com)\n  at 390 px\n- Issue: 4\n'), [line])
    assert.match(wrapped, /- Evidence:\n {2}- \[the page\]\(https:\/\/example\.com\) at 390 px\n {2}- `npm test`: passed, at 1234567\n- Issue: 4\n/)
    const listed = finishText(task('- Evidence:\n  - `npm test`: passed, 9 tests, at abcdef0\n  - Not verified: Safari\n'), [line])
    assert.match(listed, /- Evidence:\n {2}- Not verified: Safari\n {2}- `npm test`: passed, at 1234567\n\n/)
  })

  test('a missing field is added, and Windows line breaks are kept', () => {
    assert.match(finishText(task(''), [line]), /- Lane: main\n- Evidence: `npm test`: passed, at 1234567\n\n## Plan/)
    const windows = finishText(task().replaceAll('\n', '\r\n'), [line, line])
    assert.doesNotMatch(windows, /[^\r]\n/)
  })

  test('a command with a backtick stays one code span', () => {
    assert.equal(finishLine({ run: 'echo `date`', tests: null }, '1234567'), '`` echo `date` ``: passed, at 1234567')
  })
})

describe('finish', () => {
  test('runs the gates that have not passed, and writes the command, the count and the commit', () => {
    const r = workspace()
    const result = r.finish('T1')
    assert.equal(result.status, 0, result.out)
    assert.match(result.out, /✔ T1 is done/)
    assert.ok(r.task().includes(`- Status: done\n- Lane: main\n- Evidence: \`${COUNTS}\`: passed, 3 tests, at ${r.head()}\n`), r.task())
    const check = r.node('ledger/scripts/records.mjs', 'check')
    assert.equal(check.status, 0, check.out)
    assert.match(r.finish('T1').out, /T1 is done already/)
  })

  test('writes nothing when a gate fails, or when code is not staged', () => {
    const failing = workspace({ gates: { verify: ['exit 3'] } })
    const failed = failing.finish('T1')
    assert.equal(failed.status, 1)
    assert.match(failed.out, /T1 is not finished: a gate failed/)
    assert.equal(failing.task(), task())

    const dirty = workspace()
    dirty.write('src/a.js', 'a\n')
    const refused = dirty.finish('T1')
    assert.equal(refused.status, 1)
    assert.match(refused.out, /T1 is not finished: code not staged: src\/a\.js\. Stage them/)
    assert.equal(dirty.task(), task())
  })

  test('tests staged work, and one commit holds it and its closed task', () => {
    const r = workspace()
    const start = r.head()
    r.write('src/a.js', 'a\n')
    r.git('add', 'src/a.js')
    const result = r.finish('T1')
    assert.equal(result.status, 0, result.out)
    assert.ok(r.task().includes(`- Evidence: \`${COUNTS}\`: passed, 3 tests, in this commit\n`), r.task())
    assert.match(result.out, /It is staged with the work/)
    assert.equal(r.git('commit', '-qm', 'feat: prices', '-m', 'Task: T1').status, 0)
    assert.equal(r.git('status', '--porcelain').out, '')
    assert.equal(r.git('rev-list', '--count', `${start}..HEAD`).out.trim(), '1')
    assert.match(r.node('ledger/scripts/records.mjs', 'verify').out, /already verified/)
    assert.equal(r.node('ledger/scripts/records.mjs', 'check').status, 0)
  })

  test('a file staged and then edited again is not what the commit holds, nor is one a gate changes', () => {
    const r = workspace()
    r.write('src/a.js', 'a\n')
    r.git('add', 'src/a.js')
    r.write('src/a.js', 'b\n')
    assert.match(r.finish('T1').out, /code not staged: src\/a\.js/)
    assert.equal(r.task(), task())

    const writes = workspace({ gates: { verify: ["node -e \"require('fs').writeFileSync('src/a.js', 'changed')\""] } })
    writes.write('src/a.js', 'a\n')
    writes.git('add', 'src/a.js')
    const result = writes.finish('T1')
    assert.equal(result.status, 1)
    assert.match(result.out, /changed while it ran, so the result is not kept/)
    assert.equal(writes.task(), task())
  })

  test('writes nothing over a task that changed while the gates ran', () => {
    const change = "node -e \"const f = require('fs'); f.writeFileSync('ledger/tasks/T1-prices.md', f.readFileSync('ledger/tasks/T1-prices.md', 'utf8').replace('doing', 'todo'))\""
    const r = workspace({ gates: { verify: [change] } })
    const result = r.finish('T1')
    assert.equal(result.status, 1)
    assert.match(result.out, /changed while the gates ran, so nothing was written/)
    assert.equal(r.task(), task().replace('doing', 'todo'))
  })

  test('only the lane that holds a task finishes it', () => {
    const other = workspace({ text: task().replace('Lane: main', 'Lane: t1-prices') })
    assert.match(other.finish('T1').out, /✖ T1 is held by lane t1-prices/)
    const todo = workspace({ text: '# T1 Prices\n\n- Status: todo\n' })
    assert.match(todo.finish('T1').out, /✖ T1 is todo, and only the lane that holds a task/)
    assert.match(todo.finish('T2').out, /there is no task T2/)
    assert.match(todo.finish().out, /finish needs a task id/)
    assert.match(todo.finish('T1', '--force').out, /one task id and nothing else/)
  })

  test('without gates it needs evidence written by hand, and then only sets the status', () => {
    const none = workspace({ gates: {} })
    const refused = none.finish('T1')
    assert.equal(refused.status, 1)
    assert.match(refused.out, /no gates are configured, so there is no result to write/)
    const hand = workspace({ gates: {}, text: task('- Evidence: https://example.com/page\n') })
    const result = hand.finish('T1')
    assert.equal(result.status, 0, result.out)
    assert.equal(hand.task(), task('- Evidence: https://example.com/page\n').replace('doing', 'done'))
  })
})
