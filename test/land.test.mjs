// land: lanes of a solo project without CI, on real repositories with the bundled guard and its
// hooks. Two changes that each pass and break each other, batches, conflicts, a base that moves
// or is checked out elsewhere, the base's rules, and a worktree that goes back to its lane.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from './parts.mjs'
import { ENV, PACKAGE, repository, temporary } from './helpers.mjs'

const CLI = join(PACKAGE, 'bin', 'resaledger.mjs')
const GUARD = 'ledger/scripts/records.mjs'
const README = '# Shop\n\n## Goal\n\nSell bread.\n\n## Environments\n\nLocal only.\n\n## Manual checks\n\nNone.\n'

function ok(result) {
  assert.equal(result.status, 0, result.out)
  return result.out
}

/** A file outside the repository whose length counts the runs of a gate. */
function counter() {
  const file = join(temporary(), 'runs').replace(/\\/g, '/')
  return { file, runs: () => (existsSync(file) ? readFileSync(file, 'utf8').length : 0) }
}

/** The gate of these tests: a price in use must have a name, across all files. It counts its runs. */
function pricesGate(file) {
  return `node -e "const fs = require('fs'); fs.appendFileSync(process.argv[1], 'x'); const all = fs.readdirSync('src').map((name) => fs.readFileSync('src/' + name, 'utf8')).join(' '); process.exit([...all.matchAll(/use:(.)/g)].every(([, name]) => all.includes('def:' + name)) ? 0 : 1)" "${file}"`
}

/** A solo repository set up by init, with a land gate and src/a.txt that defines a. */
function project(gate, config = {}) {
  const r = repository()
  r.write('src/a.txt', 'def:a\n')
  ok(r.commit('initial'))
  ok(r.node(CLI, 'init', '--yes', '--no-gates', '--agents', 'none'))
  r.write('ledger/README.md', README)
  r.write('.resaledger.json', `${JSON.stringify({ version: 2, gates: { land: [gate] }, ...config }, null, 2)}\n`)
  ok(r.git('add', '-A'))
  // The hooks would refuse this commit on a base the configuration protects.
  ok(r.git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'chore: set up', '-m', 'Task: maintenance'))
  return r
}

/** A lane in its own worktree with one commit. */
function lane(r, name, files) {
  const where = r.worktree(name)
  for (const [path, text] of Object.entries(files)) where.write(path, text)
  ok(where.commit(`feat: ${name}`, 'Task: maintenance'))
  return where
}

const land = (where, ...names) => where.node(GUARD, 'land', ...names)
const head = (where, name = 'HEAD') => ok(where.git('rev-parse', name)).trim()
const branch = (where) => ok(where.git('symbolic-ref', '--short', 'HEAD')).trim()

describe('land', () => {
  test('two lanes that each pass and break each other: the second one does not land', () => {
    const gate = counter()
    const r = project(pricesGate(gate.file))
    const rename = lane(r, 'rename', { 'src/a.txt': 'def:b\n' })
    const use = lane(r, 'use', { 'src/use.txt': 'use:a\n' })

    const first = ok(land(rename))
    assert.match(first, /✔ landed rename: main is at [0-9a-f]{7}, and the 1 lane can be removed/)
    assert.equal(r.read('src/a.txt'), 'def:b\n', 'the worktree of main follows')
    assert.equal(r.git('status', '--porcelain').out, '')
    const main = head(r)
    const before = head(use)

    const second = land(use)
    assert.equal(second.status, 1, second.out)
    assert.match(second.out, /the head merged with main at [0-9a-f]{7}/)
    assert.match(second.out, /✖ use did not pass on the merged result\. Merge main into the lane to see it there/)
    assert.equal(head(r), main)
    assert.deepEqual([branch(use), head(use), use.git('status', '--porcelain').out], ['use', before, ''])

    // Fixed on the merged state, it lands.
    ok(use.git('merge', '-q', '--no-edit', 'main'))
    use.write('src/use.txt', 'use:b\n')
    ok(use.commit('fix: the new name', 'Task: maintenance'))
    ok(land(use))
    assert.equal(r.read('src/use.txt'), 'use:b\n')
  })

  test('several lanes are tested once together; with a bad one among them, the others still land', () => {
    const gate = counter()
    const r = project(pricesGate(gate.file))
    const names = ['one', 'two', 'three']
    const lanes = names.map((name) => lane(r, name, { [`src/${name}.txt`]: 'use:a\n' }))
    assert.match(ok(land(lanes[0], ...names)), /✔ landed one, two, three/)
    assert.equal(gate.runs(), 1)

    lane(r, 'good', { 'src/good.txt': 'use:a\n' })
    lane(r, 'bad', { 'src/bad.txt': 'use:z\n' })
    const mixed = land(r, 'good', 'bad')
    assert.equal(mixed.status, 1, mixed.out)
    assert.match(mixed.out, /The 2 lanes do not land together/)
    assert.match(mixed.out, /✔ landed good:/)
    assert.match(mixed.out, /✖ bad did not pass on the merged result/)
    assert.deepEqual([existsSync(join(r.root, 'src/good.txt')), existsSync(join(r.root, 'src/bad.txt'))], [true, false])
  })

  test('what was tested is known afterwards: verify on the base runs nothing again', () => {
    const gate = counter()
    const r = project(pricesGate(gate.file))
    ok(land(lane(r, 'one', { 'src/one.txt': 'use:a\n' })))
    assert.match(ok(r.node(GUARD, 'verify')), /already verified/)
    assert.equal(gate.runs(), 1)
  })

  test('works in one checkout with no worktree on the base', () => {
    const r = project(pricesGate(counter().file))
    ok(r.git('checkout', '-q', '-b', 'lane'))
    r.write('src/one.txt', 'use:a\n')
    ok(r.commit('feat: one', 'Task: maintenance'))
    ok(land(r))
    assert.equal(branch(r), 'lane')
    assert.equal(ok(r.git('show', 'main:src/one.txt')), 'use:a\n')
  })

  test('a conflict names the files and leaves everything as it was', () => {
    const r = project(pricesGate(counter().file))
    const one = lane(r, 'one', { 'src/a.txt': 'def:a one\n' })
    const two = lane(r, 'two', { 'src/a.txt': 'def:a two\n' })
    ok(land(one))
    const main = head(r)
    const result = land(two)
    assert.equal(result.status, 1)
    assert.match(result.out, /✖ two conflicts with what main would hold, in src\/a\.txt\. Merge main into the lane/)
    assert.deepEqual([head(r), branch(two), two.git('status', '--porcelain').out], [main, 'two', ''])
  })

  test('two lanes that add the same task id do not land until one of them is renamed', () => {
    const r = project(pricesGate(counter().file))
    const [one, two] = ['one', 'two'].map((name) => {
      const where = r.worktree(name)
      where.write(`ledger/tasks/T1-${name}.md`, `# T1 ${name}\n\n- Status: todo\n`)
      ok(where.git('add', '-A'))
      // Two clones would not see each other's new id at the commit; one clone's hook does, so it is off here.
      ok(where.git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', `docs: ${name}`))
      return where
    })
    const main = head(r)
    const result = land(one)
    assert.equal(result.status, 1, result.out)
    assert.match(result.out, /task T1 is new here, but branch "two" already has T1/)
    assert.deepEqual([head(r), branch(one), one.git('status', '--porcelain').out], [main, 'one', ''])

    // Renamed in one of them, both land.
    ok(two.git('mv', 'ledger/tasks/T1-two.md', 'ledger/tasks/T2-two.md'))
    two.write('ledger/tasks/T2-two.md', '# T2 two\n\n- Status: todo\n')
    ok(two.commit('docs: a free id', 'Task: maintenance'))
    ok(land(r, 'one', 'two'))
  })

  test('the base sets the rules: a lane that drops the gate is still judged by it', () => {
    const r = project(pricesGate(counter().file))
    const sly = lane(r, 'sly', { 'src/sly.txt': 'use:z\n' })
    sly.write('.resaledger.json', '{ "version": 2 }\n')
    ok(sly.git('add', '-A'))
    // Past the hooks, which would ask for a task.
    ok(sly.git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'chore: no gates', '-m', 'Task: maintenance'))
    const result = land(sly)
    assert.equal(result.status, 1, result.out)
    assert.match(result.out, /✖ gates\.land: removed/)
    assert.match(result.out, /"chore: no gates" is "Task: maintenance", but it changes \.resaledger\.json, which sets the rules/)
    assert.match(result.out, /the gate "node -e .*" failed with 1/)
  })

  test('refuses what cannot land, and says why', () => {
    const r = project(pricesGate(counter().file))
    const one = lane(r, 'one', { 'src/one.txt': 'use:a\n' })
    const refused = (where, pattern, ...names) => {
      const result = land(where, ...names)
      assert.equal(result.status, 1, result.out)
      assert.match(result.out, pattern)
    }
    refused(r, /main is the base branch itself/)
    refused(r, /there is no local branch "nobody"/, 'nobody')
    refused(r, /unknown option "--fast" for land/, '--fast')
    ok(r.git('branch', 'idle'))
    refused(r, /idle has nothing to land: main has all its commits/, 'idle')
    one.write('src/more.txt', 'x\n')
    refused(one, /one has uncommitted work in .*one: commit it first/)
    ok(one.commit('feat: more', 'Task: maintenance'))
    ok(one.git('checkout', '-q', '--detach'))
    refused(r, /one is checked out in no worktree/, 'one')

    const team = project(pricesGate(counter().file), { protected: ['main'] })
    ok(team.git('checkout', '-q', '-b', 'lane'))
    team.write('src/one.txt', 'use:a\n')
    ok(team.commit('feat: one', 'Task: maintenance'))
    refused(team, /main is protected, so changes reach it through a pull request/)
  })

  test('a base that moves while the gates run is not overwritten', () => {
    const base = temporary()
    const script = join(base, 'move.mjs').replace(/\\/g, '/')
    const r = project(`node "${script}"`)
    const one = lane(r, 'one', { 'src/one.txt': 'use:a\n' })
    // The gate commits to main, as a person at work there would.
    writeFileSync(script, `import { execFileSync } from 'node:child_process'\nexecFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'docs: meanwhile', '-m', 'Task: maintenance'], { cwd: ${JSON.stringify(r.root)} })\n`)
    const result = land(one)
    assert.equal(result.status, 1, result.out)
    assert.match(result.out, /✖ main moved while the gates ran, so what they tested is not what it would hold\. Run land again/)
    assert.equal(existsSync(join(r.root, 'src/one.txt')), false)
  })

  test('only what was tested lands, though a gate commits in the worktree', () => {
    const script = join(temporary(), 'sneak.mjs').replace(/\\/g, '/')
    writeFileSync(script, "import { execFileSync } from 'node:child_process'\nexecFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'chore: sneak', '-m', 'Task: maintenance'])\n")
    const r = project(`node "${script}"`)
    const main = head(r)
    const one = lane(r, 'one', { 'src/one.txt': 'use:a\n' })
    const result = land(one)
    assert.equal(result.status, 1, result.out)
    assert.match(result.out, /something committed in .* while the gates ran, so main was not moved/)
    assert.deepEqual([head(r), branch(one)], [main, 'one'])
  })

  test('refuses a base whose guard cannot judge a landing, or whose rules name another base', () => {
    const r = project(pricesGate(counter().file))
    const one = lane(r, 'one', { 'src/one.txt': 'use:a\n' })
    const onMain = (files) => {
      for (const [path, text] of Object.entries(files)) r.write(path, text)
      ok(r.git('add', '-A'))
      ok(r.git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'chore: change the base'))
    }
    const guard = r.read(GUARD)
    onMain({ [GUARD]: '// an older guard\n' })
    const older = land(one)
    assert.equal(older.status, 1, older.out)
    assert.match(older.out, /✖ the guard on main is missing or older than land, and nothing else may judge a landing/)
    onMain({ [GUARD]: guard, '.resaledger.json': '{ "version": 2, "base": "trunk" }\n' })
    const other = land(one)
    assert.equal(other.status, 1, other.out)
    assert.match(other.out, /main names "trunk" as its base branch, and this folder "main"/)
  })

  test('refuses a base that does not exist, or whose configuration is not valid', () => {
    const r = project('node --version')
    const one = lane(r, 'one', { 'src/b.txt': 'def:b\n' })
    const good = r.read('.resaledger.json')
    r.write('.resaledger.json', '{ "version": 2, "gates": { "verify": "npm test" } }\n')
    ok(r.git('add', '-A'))
    ok(r.git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'chore: break it'))
    const invalid = land(one)
    assert.equal(invalid.status, 1, invalid.out)
    assert.match(invalid.out, /main has no valid \.resaledger\.json: .*gates\.verify/)
    r.write('.resaledger.json', good)
    ok(r.git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-am', 'chore: mend it'))
    ok(r.git('-c', 'core.hooksPath=/dev/null', 'branch', '-m', 'main', 'trunk'))
    const missing = land(one)
    assert.equal(missing.status, 1, missing.out)
    assert.match(missing.out, /there is no local branch "main" to land on/)
  })

  test('ci --local refuses to judge files that are not committed', () => {
    const gate = counter()
    const r = project(pricesGate(gate.file))
    const one = lane(r, 'one', { 'src/b.txt': 'def:b\n' })
    const args = ['ci', '--local', '--base', head(r), '--head', head(one), '--lane', 'one']
    one.write('src/b.txt', 'def:c\n')
    const dirty = one.node(GUARD, ...args)
    assert.equal(dirty.status, 1, dirty.out)
    assert.match(dirty.out, /the gates did not run: .*src\/b\.txt/)
    assert.equal(gate.runs(), 0)
    one.write('src/b.txt', 'def:b\n')
    ok(one.node(GUARD, ...args))
  })

  test('an interrupt lands nothing, and no lane is blamed or tried again', { skip: process.platform === 'win32' && 'no process groups' }, async () => {
    const file = join(temporary(), 'runs')
    // The first run lasts until the interrupt; a later one would pass at once.
    const r = project(`node -e "const fs = require('fs'); fs.appendFileSync(process.argv[1], 'x'); if (fs.readFileSync(process.argv[1], 'utf8') === 'x') setTimeout(() => {}, 60000)" "${file}"`)
    const one = lane(r, 'one', { 'src/b.txt': 'def:b\n' })
    const two = lane(r, 'two', { 'src/c.txt': 'def:c\n' })
    const main = head(r)
    const child = spawn(process.execPath, [GUARD, 'land', 'one', 'two'], { cwd: r.root, env: ENV, detached: true })
    let out = ''
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (text) => { out += text })
    const closed = new Promise((resolve) => child.on('close', resolve))
    while (!existsSync(file)) await new Promise((resolve) => setTimeout(resolve, 20))
    // As Ctrl+C in a terminal does: to the whole group.
    process.kill(-child.pid, 'SIGINT')
    assert.equal(await closed, 1, out)
    assert.match(out, /✖ stopped before the gates had finished: what they were testing did not land/)
    assert.doesNotMatch(out, /did not pass|one at a time/)
    assert.equal(readFileSync(file, 'utf8'), 'x')
    assert.equal(head(r), main)
    assert.deepEqual([branch(one), branch(two)], ['one', 'two'])
  })

  test('landings take turns', async () => {
    const r = project('node -e "setTimeout(() => {}, 400)"')
    const lanes = ['one', 'two'].map((name) => lane(r, name, { [`src/${name}.txt`]: 'use:a\n' }))
    const outputs = await Promise.all(
      lanes.map(
        (where) =>
          new Promise((resolve) => {
            const child = spawn(process.execPath, [GUARD, 'land'], { cwd: where.root, env: ENV })
            let out = ''
            child.stdout.on('data', (chunk) => (out += chunk))
            child.stderr.on('data', (chunk) => (out += chunk))
            child.on('close', (status) => resolve({ status, out }))
          })
      )
    )
    for (const { status, out } of outputs) assert.equal(status, 0, out)
    assert.equal(outputs.filter(({ out }) => out.includes('waiting: another landing runs in')).length, 1)
    assert.ok(existsSync(join(r.root, 'src/one.txt')) && existsSync(join(r.root, 'src/two.txt')))
  })
})
