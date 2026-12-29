// The local layer (spec 9): the reference-transaction hook, which judges where a branch moves
// whatever moves it, and the committed guard, which the hooks run in place of the working tree's.
import assert from 'node:assert/strict'
import { chmodSync, cpSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from './parts.mjs'
import { HOOK_NAMES, renderHook } from '../src/cli/hooks.mjs'
import { PACKAGE, repository, run, temporary } from './helpers.mjs'

const GUARD = readFileSync(join(PACKAGE, 'dist', 'records.mjs'), 'utf8')
const HERE = 'ledger/scripts/records.mjs'
const README = '# Shop\n\n## Goal\n\nSell bread.\n\n## Environments\n\nLocal only.\n\n## Manual checks\n\nNone.\n'

function ok(result) {
  assert.equal(result.status, 0, result.out)
  return result.out.trim()
}

function refused(result, pattern) {
  assert.notEqual(result.status, 0, result.out)
  assert.match(result.out, pattern)
}

function install(r) {
  for (const name of HOOK_NAMES) {
    r.write(`.githooks/${name}`, renderHook(name, 'ledger'))
    chmodSync(join(r.root, '.githooks', name), 0o755)
  }
}

/** A repository with every hook on, and lane "lane" checked out, which holds S1. */
function project({ config = {}, guard = GUARD, remote = false } = {}) {
  const r = repository()
  install(r)
  r.write(HERE, guard)
  r.write('.resaledger.json', `${JSON.stringify({ version: 2, ...config })}\n`)
  r.write('ledger/README.md', README)
  r.write('ledger/tasks/S1.md', '# S1 Bake\n\n- Status: doing\n- Lane: lane\n\n## Plan\n\nBake.\n')
  ok(r.commit('chore: start'))
  if (remote) {
    r.remote()
    ok(r.push('main'))
  }
  ok(r.git('config', 'core.hooksPath', '.githooks'))
  ok(r.git('switch', '-q', '-c', 'lane'))
  return r
}

const tip = (r, name = 'HEAD') => ok(r.git('rev-parse', name))
const NO_TASK = /✖ The branch is not moved\n {2}lane: [0-9a-f]+: "feat: sneak" changes code but names no task/

/** Another person's clone, without the hooks. */
function colleague(r) {
  const path = join(r.base, 'colleague')
  ok(run(r.base, 'git', ['clone', '-q', join(r.base, 'remote.git'), path]))
  return {
    commit(name) {
      writeFileSync(join(path, name), `${name}\n`)
      ok(run(path, 'git', ['add', '-A']))
      ok(run(path, 'git', ['commit', '-q', '-m', `feat: ${name}`]))
      ok(run(path, 'git', ['push', '-q', 'origin', 'main']))
    }
  }
}

/** A commit object with one changed file that no branch has, made without any hook. */
function loose(r, message = 'feat: sneak') {
  r.write('src/loose.js', `${message}\n`)
  ok(r.git('add', '-A'))
  const commit = ok(r.git('commit-tree', ok(r.git('write-tree')), '-p', 'HEAD', '-m', message))
  ok(r.git('reset', '-q', '--hard'))
  return commit
}

describe('a branch does not move to a commit the hooks would refuse', () => {
  test('with --no-verify, through an alias, with update-ref, by a merge, or from a detached HEAD', () => {
    const r = project()
    const before = tip(r)
    const sneak = loose(r)
    ok(r.git('config', 'alias.ship', 'commit --no-verify'))
    r.write('src/a.js', 'a\n')
    ok(r.git('add', '-A'))
    refused(r.git('commit', '-q', '--no-verify', '-m', 'feat: sneak'), NO_TASK)
    refused(r.git('ship', '-q', '-m', 'feat: sneak'), NO_TASK)
    assert.equal(r.git('diff', '--cached', '--name-only').out.trim(), 'src/a.js', 'the staged work is still there')
    ok(r.git('reset', '-q', '--hard'))
    refused(r.git('update-ref', 'refs/heads/lane', sneak), NO_TASK)
    refused(r.git('--git-dir=.git', 'update-ref', 'refs/heads/lane', sneak), NO_TASK)
    refused(r.git('merge', '-q', '--ff-only', sneak), NO_TASK)
    refused(r.git('branch', 'other', sneak), /other: [0-9a-f]+: "feat: sneak" changes code/)
    ok(r.git('checkout', '-q', '--detach'))
    r.write('src/a.js', 'a\n')
    ok(r.git('add', '-A'))
    ok(r.git('commit', '-q', '--no-verify', '-m', 'feat: sneak'))
    refused(r.git('switch', '-q', '-C', 'lane'), NO_TASK)
    assert.equal(tip(r, 'lane'), before)
  })

  test('and records that check refuses do not get in either', () => {
    const r = project()
    r.write('ledger/tasks/S1.md', '# S1 Bake\n\n- Status: finished\n- Lane: lane\n')
    ok(r.git('add', '-A'))
    refused(r.git('commit', '-q', '--no-verify', '-m', 'docs: S1'), /lane: ledger\/tasks\/S1\.md:3: "finished" is not a status/)
  })

  test('a commit that removes the configuration is refused, a branch from before it is not', () => {
    const r = project()
    ok(r.git('rm', '-q', '.resaledger.json'))
    refused(r.git('commit', '-q', '--no-verify', '-m', 'chore: gone'), /the commit removes \.resaledger\.json/)
    const empty = ok(r.git('hash-object', '-t', 'tree', '/dev/null'))
    const before = ok(r.git('commit-tree', empty, '-m', 'chore: before'))
    refused(r.git('update-ref', 'refs/heads/lane', before), /the commit removes \.resaledger\.json/)
    ok(r.git('branch', 'old', before))
  })
})

describe('what adds no new commit is left alone', () => {
  test('ordinary work, a new branch, a rebase, a reset, a rename and a deletion', () => {
    const r = project()
    const start = tip(r)
    r.write('src/a.js', 'a\n')
    ok(r.commit('feat: a', 'Task: S1'))
    ok(r.git('branch', 'copy'))
    ok(r.git('branch', '-m', 'copy', 'renamed'))
    ok(r.git('reset', '-q', '--hard', start))
    ok(r.git('merge', '-q', '--ff-only', 'renamed'))
    ok(r.git('branch', '-D', 'renamed'))
    ok(r.git('commit', '-q', '--amend', '-m', 'feat: b', '-m', 'Task: S1'))
    ok(r.git('switch', '-q', 'main'))
    r.write('note.md', 'A note.\n')
    ok(r.commit('docs: a note'))
    ok(r.git('switch', '-q', 'lane'))
    ok(r.git('rebase', '-q', 'main'))
    ok(r.git('pack-refs', '--all'))
    ok(r.git('gc', '-q'))
  })

  test('packing the branches, which git does on its own, starts the guard once and not for each of them', { skip: process.platform === 'win32' }, () => {
    const r = project({ config: { protected: ['main'] } })
    for (let index = 1; index <= 8; index += 1) ok(r.git('branch', `other-${index}`))
    // A node that counts its starts, in front of the real one.
    const shim = temporary()
    const starts = join(shim, 'starts')
    writeFileSync(join(shim, 'node'), `#!/bin/sh\necho start >> '${starts}'\nexec '${process.execPath}' "$@"\n`, { mode: 0o755 })
    writeFileSync(starts, '')
    ok(run(r.root, 'env', [`PATH=${shim}:${process.env.PATH}`, 'git', 'pack-refs', '--all', '--prune']))
    assert.deepEqual(readdirSync(join(r.root, '.git', 'refs', 'heads')), [])
    assert.ok(readFileSync(starts, 'utf8').split('\n').length - 1 <= 1, 'the guard started for the deletions')
    refused(r.git('update-ref', 'refs/heads/lane', loose(r)), NO_TASK)
  })

  test('a fetch, and another person\'s commits that no hook of this clone judged', () => {
    const r = project({ remote: true })
    colleague(r).commit('theirs.js')
    ok(r.git('fetch', '-q'))
    ok(r.git('merge', '-q', '--ff-only', 'origin/main'))
  })
})

describe('a protected branch', () => {
  const team = () => project({ config: { protected: ['main'] }, remote: true })

  test('moves with its remote copy, by pull and by a fetch into it, and back', () => {
    const r = team()
    const start = tip(r)
    const other = colleague(r)
    for (const name of ['one', 'two']) {
      other.commit(`${name}.js`)
      if (name === 'one') ok(r.git('fetch', '-q', 'origin', 'main:main'))
    }
    ok(r.git('switch', '-q', 'main'))
    ok(r.git('branch', '-q', '--set-upstream-to=origin/main'))
    ok(r.git('pull', '-q', '--ff-only'))
    assert.equal(tip(r, 'main'), tip(r, 'origin/main'))
    ok(r.git('reset', '-q', '--hard', start))
  })

  test('takes neither a lane nor a commit fetched from another remote branch', () => {
    const r = team()
    r.write('src/a.js', 'a\n')
    ok(r.commit('feat: a', 'Task: S1'))
    ok(r.push('lane'))
    ok(r.git('switch', '-q', 'main'))
    const pattern = /main: "main" is a protected branch, so it moves only to commits that its remote copy has\. Work in a lane branch: "node ledger\/scripts\/records\.mjs claim <id>" creates one/
    refused(r.git('merge', '-q', '--ff-only', 'origin/lane'), pattern)
    refused(r.git('update-ref', 'refs/heads/main', 'origin/lane'), pattern)
  })
})

describe('the hooks run the committed guard', () => {
  test('so an edit to it that is not committed loosens nothing, nor does one to the copy they keep', () => {
    const r = project()
    r.write(HERE, 'process.exit(0)\n')
    r.write('src/a.js', 'a\n')
    ok(r.git('add', 'src'))
    refused(r.git('commit', '-q', '-m', 'feat: a'), /changes code but names no task/)
    const kept = join(r.root, '.git', 'resaledger', 'guards')
    const [name] = readdirSync(kept)
    writeFileSync(join(kept, name), 'process.exit(0)\n')
    refused(r.git('commit', '-q', '-m', 'feat: a'), /changes code but names no task/)
    assert.equal(readFileSync(join(kept, name), 'utf8'), GUARD)
    ok(r.git('commit', '-q', '-m', 'feat: a', '-m', 'Task: S1'))
  })

  test('and the one that judges a branch is its own, not one that the new commits bring', () => {
    const r = project()
    ok(r.git('checkout', '-q', '--detach'))
    r.write(HERE, "if ('reference-transaction') process.exit(0)\n")
    r.write('src/a.js', 'a\n')
    ok(r.git('add', '-A'))
    ok(r.git('commit', '-q', '--no-verify', '-m', 'feat: sneak'))
    refused(r.git('switch', '-q', '-C', 'lane'), NO_TASK)
  })

  test('and a committed guard from before the hook lets the branch move', () => {
    const old = 'if (process.argv[2] === "reference" + "-transaction") process.exit(1)\n'
    const r = project({ guard: old })
    r.write('src/a.js', 'a\n')
    ok(r.commit('feat: a'))
  })

  test('a release that update installed is known to the older guard, which takes its commit as maintenance', () => {
    const home = join(temporary(), 'node_modules', 'resaledger')
    for (const name of ['bin', 'dist', 'scripts', 'src', 'templates', 'package.json']) cpSync(join(PACKAGE, name), join(home, name), { recursive: true })
    const manifest = JSON.parse(readFileSync(join(home, 'package.json'), 'utf8'))
    writeFileSync(join(home, 'package.json'), `${JSON.stringify({ ...manifest, version: '99.0.0' }, null, 2)}\n`)
    ok(run(home, 'node', ['scripts/bundle.mjs']))
    const update = (r, from) => {
      const result = run(r.root, 'node', [join(from, 'bin', 'resaledger.mjs'), 'update', '--force'])
      assert.equal(result.status, 0, result.out)
      ok(r.git('add', '-A'))
      return r.git('commit', '-q', '-m', 'chore: update ResaLedger', '-m', 'Task: maintenance')
    }
    ok(update(project(), home))
    // The same files from a folder that is no installed package are not taken for a release.
    const source = join(temporary(), 'source')
    cpSync(home, source, { recursive: true })
    refused(update(project(), source), /it changes ledger\/scripts\/records\.mjs, which enforces the rules and is no released version/)
  })
})
