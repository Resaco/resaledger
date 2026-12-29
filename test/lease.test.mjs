// Lanes that stop (spec 6.5): the signs of life of a lane, who may take its task and when, what a
// takeover brings along, and which lane holds a task that has been taken over more than once.
import assert from 'node:assert/strict'
import { chmodSync, existsSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from './parts.mjs'
import { beatLane, laneAtWork, laneLife, leaseFolder, leaseSpan, lifeText } from '../src/guard/lease.mjs'
import { outranksTask, takeoverOf } from '../src/guard/tasks.mjs'
import { PACKAGE, repository, run } from './helpers.mjs'

const GUARD = join(PACKAGE, 'dist', 'records.mjs')
const HERE = 'ledger/scripts/records.mjs'
const README = '# Shop\n\n## Goal\n\nSell bread.\n\n## Environments\n\nLocal only.\n\n## Manual checks\n\nNone.\n'
const MINUTE = 60 * 1000
const HOOKS = { 'pre-commit': 'pre-commit', 'commit-msg': 'commit-msg "$1"' }

function ok(result) {
  assert.equal(result.status, 0, result.out)
  return result.out
}

function refused(result, ...patterns) {
  assert.notEqual(result.status, 0, result.out)
  for (const pattern of patterns) assert.match(result.out, pattern)
}

/** A repository with the guard, its commit hooks and the task S1, which main holds nothing of. */
function project(config = {}) {
  const r = repository()
  for (const [name, call] of Object.entries(HOOKS)) {
    r.write(`.githooks/${name}`, `#!/bin/sh\nexec node ${HERE} ${call}\n`)
    chmodSync(join(r.root, '.githooks', name), 0o755)
  }
  r.write(HERE, readFileSync(GUARD, 'utf8'))
  r.write('.resaledger.json', `${JSON.stringify({ version: 2, ...config })}\n`)
  r.write('ledger/README.md', README)
  r.write('ledger/tasks/S1.md', '# S1 Bake\n\n- Status: todo\n\n## Plan\n\nBake.\n')
  ok(r.commit('chore: start'))
  ok(r.git('config', 'core.hooksPath', '.githooks'))
  return r
}

const claim = (r, ...args) => r.node(HERE, 'claim', 'S1', ...args)
const field = (r, name) => new RegExp(`^- ${name}: (.*)$`, 'm').exec(r.read('ledger/tasks/S1.md'))?.[1]
const work = (r) => JSON.parse(ok(r.node(HERE, 'work', '--json')))

/** A lane in its own worktree that has claimed S1 and committed one file of work. */
function holder(r, name, file = `src/${name}.js`) {
  const lane = r.worktree(name)
  ok(claim(lane))
  lane.write(file, `${name}\n`)
  ok(lane.commit(`feat: ${name}`, 'Task: S1'))
  return lane
}

/** Makes a lane look like it stopped two hours ago: its last commit is that old, and it has no heartbeat. */
function stop(lane) {
  const date = new Date(Date.now() - 125 * MINUTE).toISOString()
  ok(run(lane.root, 'env', [`GIT_COMMITTER_DATE=${date}`, 'git', '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--amend', '--no-edit', '--date', date]))
  rmSync(leaseFolder(lane.root), { recursive: true, force: true })
}

describe('signs of life', () => {
  test('a commit, a heartbeat and a gate run each show one, and a branch that is gone shows none', () => {
    const r = project()
    const lane = holder(r, 'a')
    assert.ok(laneAtWork(laneLife(r.root, 'a'), 30))
    stop(lane)
    const quiet = laneLife(r.root, 'a')
    assert.ok(!laneAtWork(quiet, 30))
    assert.ok(laneAtWork(quiet, 180))
    assert.equal(lifeText(quiet), 'last commit 2 hours ago')

    const folder = leaseFolder(r.root)
    beatLane(folder, 'a')
    const beating = laneLife(r.root, 'a')
    assert.ok(laneAtWork(beating, 30))
    // A loop that only refreshes the heartbeat still shows how old the last commit is.
    assert.equal(lifeText(beating), 'last seen less than a minute ago, last commit 2 hours ago')

    // An hour into a gate run that takes two, and after it.
    const now = Date.now()
    beatLane(folder, 'a', now + 120 * MINUTE)
    const later = laneLife(r.root, 'a', now + 60 * MINUTE)
    assert.ok(laneAtWork(later, 30, now + 60 * MINUTE))
    assert.match(lifeText(later, now + 60 * MINUTE), /^running its gates, for about \d+ minutes more, last seen/)
    assert.ok(!laneAtWork(laneLife(r.root, 'a', now + 125 * MINUTE), 30, now + 125 * MINUTE))
    beatLane(folder, 'a', null)
    assert.ok(!laneAtWork(laneLife(r.root, 'a', now + 60 * MINUTE), 30, now + 60 * MINUTE))

    beatLane(folder, 'gone')
    assert.deepEqual(laneLife(r.root, 'gone'), { exists: false, at: null, commit: null, until: null })
  })

  test('a date from the future is no sign of life', () => {
    const r = project()
    const lane = holder(r, 'a')
    stop(lane)
    const date = new Date(Date.now() + 48 * 60 * MINUTE).toISOString()
    ok(run(lane.root, 'env', [`GIT_COMMITTER_DATE=${date}`, 'git', '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--amend', '--no-edit']))
    assert.ok(!laneAtWork(laneLife(r.root, 'a'), 30))
  })

  test('the agent hook refreshes the heartbeat at most once a minute, for the lane it works in', () => {
    const r = project()
    const lane = holder(r, 'a')
    stop(lane)
    const hook = (event) => ok(run(lane.root, 'node', [HERE, 'hook', 'claude', 'pre-tool'], JSON.stringify(event)))
    const call = { hook_event_name: 'PreToolUse', session_id: 's', cwd: lane.root, tool_name: 'Bash', tool_input: { command: 'npm test' } }
    hook(call)
    const first = laneLife(r.root, 'a').at
    assert.ok(Date.now() - first < MINUTE)
    hook(call)
    assert.equal(laneLife(r.root, 'a').at, first)
  })

  test('an edit from another folder counts for the lane it edits', () => {
    const r = project()
    const lane = holder(r, 'a')
    stop(lane)
    const call = { hook_event_name: 'PreToolUse', session_id: 's', cwd: r.root, tool_name: 'Edit', tool_input: { file_path: join(lane.root, 'src/a.js') } }
    ok(run(r.root, 'node', [HERE, 'hook', 'claude', 'pre-tool'], JSON.stringify(call)))
    assert.ok(laneAtWork(laneLife(r.root, 'a'), 30))
  })

  test('verify shows life while it runs, and says when it expects to end', () => {
    const r = project({ gates: { verify: [`node -e "const fs = require('fs'); const [name] = fs.readdirSync('.git/resaledger/lanes'); fs.copyFileSync('.git/resaledger/lanes/' + name, '.git/seen')"`] } })
    ok(r.node(HERE, 'verify'))
    const seen = JSON.parse(r.read('.git/seen'))
    assert.equal(seen.lane, 'main')
    assert.ok(Date.parse(seen.until) > Date.now())
    assert.equal(laneLife(r.root, 'main').until, null)
  })

  test('spans are rounded down', () => {
    assert.deepEqual([30, 60, 119 * 60, 120 * 60, 47 * 3600, 48 * 3600].map((seconds) => leaseSpan(seconds * 1000)), ['less than a minute', '1 minute', '119 minutes', '2 hours', '47 hours', '2 days'])
  })
})

describe('taking a task over', () => {
  test('is refused while the lane is at work, and an agent cannot override it', () => {
    const r = project()
    holder(r, 'a')
    refused(claim(r, '--take', '--branch', 'b'), /✖ S1 is held by lane "a", which is at work: last (commit|seen) less than a minute ago/, /once its lane has been quiet for 30 minutes/, /An agent asks its user first/)
    refused(claim(r, '--anyway'), /--anyway goes with --take/)
    const call = (command) => run(r.root, 'node', [HERE, 'hook', 'claude', 'pre-tool'], JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's', cwd: r.root, tool_name: 'Bash', tool_input: { command } }))
    const denied = call(`cd . && node ${HERE} claim S1 --take --anyway --branch b`)
    assert.equal(denied.status, 2, denied.out)
    assert.match(denied.out, /only a person decides that/)
    assert.equal(call('npx resaledger@file:/x/y.tgz claim S1 --take --anyway').status, 2)
    ok(call(`node ${HERE} claim S1 --take --branch b`))
    ok(claim(r, '--take', '--anyway', '--branch', 'b'))
  })

  for (const name of ['S1.md', 'S1-bake.md']) test(`does not write through a symbolic link that the old lane put at ${name}`, () => {
    const r = project()
    const lane = holder(r, 'a')
    const outside = join(r.root, '..', `outside-${process.pid}.md`)
    rmSync(join(lane.root, 'ledger/tasks/S1.md'))
    const text = '# S1 Bake\n\n- Status: doing\n- Lane: a\n\n## Plan\n\nBake.\n'
    symlinkSync(outside, join(lane.root, 'ledger/tasks', name))
    ok(lane.git('add', '-A'))
    ok(lane.git('-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'chore: a link'))
    stop(lane)
    rmSync(join(lane.root, 'ledger/tasks', name))
    lane.write('ledger/tasks/S1.md', text)
    const result = claim(r, '--take', '--branch', 'b')
    if (name === 'S1.md') refused(result, /a symbolic link in the path of ledger\/tasks\/S1\.md/)
    assert.ok(!existsSync(outside))
    assert.notEqual(r.git('rev-parse', '--verify', '-q', 'refs/heads/b').status, 0)
  })

  test('a shorter lease counts once it is committed', () => {
    const r = project()
    const lane = holder(r, 'a')
    stop(lane)
    ok(r.git('config', 'user.name', 'Test'))
    r.write('.resaledger.json', '{ "version": 2, "lease": 180 }\n')
    ok(r.git('add', '-A'))
    ok(r.git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'chore: lease'))
    r.write('.resaledger.json', '{ "version": 2, "lease": 1 }\n')
    refused(claim(r, '--take', '--branch', 'b'), /quiet for 180 minutes/)
  })

  test('starts from the old lane\'s commits, on a new branch and in a new worktree', () => {
    for (const where of [['--branch', 'b'], ['--worktree', '../b', '--branch', 'b']]) {
      const r = project()
      const lane = holder(r, 'a')
      lane.write('ledger/tasks/S1.md', `${lane.read('ledger/tasks/S1.md')}\n## Handoff\n\nSlice it.\n`)
      ok(lane.commit('docs: handoff', 'Task: S1'))
      stop(lane)
      lane.write('src/draft.js', 'draft\n')
      const tip = lane.git('rev-parse', '--short', 'HEAD').out.trim()
      const out = ok(claim(r, '--take', ...where))
      assert.match(out, /! the worktree of lane "a" at .* has 1 uncommitted path, which stay there/)
      assert.match(out, /taken over from a at [0-9a-f]+, starting from its commits/)
      const next = where[0] === '--branch' ? r : { ...r, read: (path) => readFileSync(join(r.root, '../b', path), 'utf8') }
      assert.equal(next.read('src/a.js'), 'a\n')
      assert.match(next.read('ledger/tasks/S1.md'), /Slice it\./)
      assert.equal(field(next, 'Lane'), 'b')
      assert.equal(field(next, 'Taken over from'), `a at ${tip}, takeover 1`)
    }
  })

  test('on a branch without the old lane\'s commits says how to bring them along', () => {
    const r = project()
    stop(holder(r, 'a'))
    const b = r.worktree('b')
    refused(claim(b, '--take'), /lane "a" has 1 commit that this branch does not have/, /git merge a/)
    ok(b.git('merge', '-q', '--no-edit', 'a'))
    ok(claim(b, '--take'))
    ok(b.commit('chore: take S1 over', 'Task: S1'))
  })

  test('does not lose an edit of the task that is not committed', () => {
    const r = project()
    stop(holder(r, 'a'))
    r.write('ledger/tasks/S1.md', `${r.read('ledger/tasks/S1.md')}\nMine.\n`)
    refused(claim(r, '--take', '--branch', 'b'), /S1\.md has changes that are not committed, and the new branch starts from lane "a"/)
    assert.match(r.read('ledger/tasks/S1.md'), /Mine\./)
  })
})

describe('who holds a task that was taken over', () => {
  const copy = (lane, from) => ({ lane, takenOverFrom: from ?? null })

  test('the number is read from the field, and is 1 where none was written', () => {
    assert.deepEqual(takeoverOf(copy('a')), { from: [], number: 0, written: 0 })
    assert.deepEqual(takeoverOf(copy('b', 'a at abc1234')), { from: ['a', 'at', 'abc1234'], number: 1, written: 1 })
    assert.deepEqual(takeoverOf(copy('b', 'a at abc1234, takeover 12')), { from: ['a', 'at', 'abc1234'], number: 12, written: 12 })
    // One written by hand to outrank every later takeover outranks none, and is a record problem.
    assert.ok(!outranksTask(copy('b', 'x, takeover 1000000'), copy('a', 'c at 1, takeover 2')))
    const r = project()
    r.write('ledger/tasks/S1.md', '# S1 Bake\n\n- Status: doing\n- Lane: b\n- Taken over from: a, takeover 1000\n\n## Plan\n\nBake.\n')
    refused(r.node(HERE, 'check'), /the number of a takeover is at most 999/)
  })

  test('the higher number, then the name, with exactly one winner between two takeovers', () => {
    const pairs = [
      [copy('b', 'a at 1, takeover 1'), copy('a')],
      [copy('c', 'b at 1, takeover 2'), copy('a')],
      [copy('c', 'b at 1, takeover 2'), copy('b', 'a at 1, takeover 1')],
      [copy('a', 'b at 1, takeover 2'), copy('b', 'a at 1, takeover 1')],
      [copy('b', 'a at 1, takeover 1'), copy('c', 'a at 1, takeover 1')],
      // Written before takeovers were numbered: c took the task from b.
      [copy('c', 'b at 1'), copy('b', 'a at 1')]
    ]
    for (const [winner, loser] of pairs) {
      assert.ok(outranksTask(winner, loser), JSON.stringify([winner, loser]))
      assert.ok(!outranksTask(loser, winner), JSON.stringify([loser, winner]))
    }
    for (const [one, other] of [[copy('a'), copy('b')], [copy('b', 'x at 1, takeover 1'), copy('a')]]) {
      assert.ok(!outranksTask(one, other))
      assert.ok(!outranksTask(other, one))
    }
  })

  test('two lanes that take it at once: the first by name holds it, and the other is told', () => {
    const r = project()
    stop(holder(r, 'a'))
    const c = r.worktree('c')
    const b = r.worktree('b')
    for (const lane of [b, c]) ok(lane.git('merge', '-q', '--no-edit', 'a'))
    ok(claim(c, '--take'))
    const taken = c.read('ledger/tasks/S1.md')
    ok(c.git('stash', '-q'))
    ok(claim(b, '--take'))
    ok(b.commit('chore: take S1 over', 'Task: S1'))
    c.write('ledger/tasks/S1.md', taken)

    const told = /task S1 is held by lane "b", which took it over \(takeover 1\), and no longer by "c"\. Stop work on it here/
    refused(c.commit('chore: take S1 over', 'Task: S1'), told)
    assert.match(ok(c.node(HERE, 'work')), told)
    refused(c.node(HERE, 'handoff'), told)
    assert.deepEqual(work(c).warnings.takenOver.map(({ id, holder: by }) => [id, by]), [['S1', 'b']])
    assert.deepEqual(work(b).warnings.takenOver, [])
    assert.deepEqual(work(r).warnings.doubleClaims, [])
    // ci says the same of the two branches.
    ok(c.git('add', '-A'))
    ok(c.git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'chore: take S1 over', '-m', 'Task: S1'))
    const ci = (lane) => r.node(HERE, 'ci', '--base', 'main', '--head', lane, '--lane', lane)
    refused(ci('c'), told)
    assert.doesNotMatch(ci('b').out, /claimed twice|took it over/)
  })

  test('a lane can take its task back, and a chain of takeovers has one holder', () => {
    const r = project()
    const a = holder(r, 'a')
    stop(a)
    const b = r.worktree('b')
    ok(b.git('merge', '-q', '--no-edit', 'a'))
    ok(claim(b, '--take'))
    ok(b.commit('chore: take S1 over', 'Task: S1'))
    refused(claim(a), /S1 is held by another lane:\n {2}lane "b"/)
    stop(b)
    ok(a.git('merge', '-q', '--no-edit', 'b'))
    ok(claim(a, '--take'))
    ok(a.commit('chore: take S1 back', 'Task: S1'))
    assert.match(field(a, 'Taken over from'), /^b at [0-9a-f]+, takeover 2$/)
    refused(claim(r, '--branch', 'c'), /S1 is held by another lane:\n {2}lane "a"/)
    const ci = r.node(HERE, 'ci', '--base', 'main', '--head', 'a', '--lane', 'a')
    assert.doesNotMatch(ci.out, /claimed twice|took it over/)
    refused(r.node(HERE, 'ci', '--base', 'main', '--head', 'b', '--lane', 'b'), /held by lane "a", which took it over \(takeover 2\)/)
  })

  test('work shows which lanes are quiet', () => {
    const r = project()
    const lane = holder(r, 'a')
    assert.match(ok(r.node(HERE, 'work')), /\n {2}a: S1 · last (seen|commit) less than a minute ago/)
    stop(lane)
    assert.match(ok(r.node(HERE, 'work')), /\n {2}a: S1 · quiet: last commit 2 hours ago\n/)
    const [life] = work(r).lanes.filter(({ branch }) => branch === 'a').map((each) => each.life)
    assert.equal(life.atWork, false)
  })
})
