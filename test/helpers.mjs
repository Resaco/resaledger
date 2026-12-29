// Test helpers: real git repositories in temporary folders, with a git configuration
// isolated from the machine's, commits through whatever hooks the repository has
// installed, worktrees, and a bare remote to push to and fetch from.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { availableParallelism, loadavg, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after } from 'node:test'
import { fileURLToPath } from 'node:url'

export const PACKAGE = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// Time budgets are written for an idle Linux or macOS machine. Windows starts processes several
// times more slowly, so its budgets are three times as long, and a busy machine (several test
// runs at once) gets more time in proportion to its load per CPU. Windows reports no load.
const PLATFORM_FACTOR = process.platform === 'win32' ? 3 : 1

/** The time budget in milliseconds for something that takes at most `ms` on an idle machine. */
export function budget(ms) {
  const load = loadavg()[0] / availableParallelism()
  return ms * PLATFORM_FACTOR * Math.max(1, load)
}

const created = []
after(() => created.forEach((folder) => rmSync(folder, { recursive: true, force: true })))

/** A new temporary folder, removed after the tests in this file. */
export function temporary(prefix = 'resaledger-') {
  const folder = mkdtempSync(join(tmpdir(), prefix))
  created.push(folder)
  return folder
}

// A global configuration file of its own: /dev/null does not exist on Windows.
const GLOBAL_CONFIG = join(temporary('resaledger-config-'), 'gitconfig')
// The test files run at once and call verify, so they do not wait for each other's turn on the machine.
writeFileSync(GLOBAL_CONFIG, '[resaledger]\n\tgateRuns = 0\n')

// Variables such as GIT_DIR or GIT_INDEX_FILE leak in when the tests run inside a git hook, and
// GitHub Actions sets GITHUB_EVENT_NAME, GITHUB_EVENT_PATH and RESALEDGER_RESULTS for its own run, which ci would read.
const LEAKING = ['GIT_', 'GITHUB_', 'PRE_COMMIT_', 'RESALEDGER_']
const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !LEAKING.some((prefix) => name.startsWith(prefix))))
export const ENV = {
  ...inherited,
  GIT_CONFIG_GLOBAL: GLOBAL_CONFIG,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com'
}

/** Runs a command without a shell and returns its exit status and combined output. */
export function run(cwd, command, args = [], input) {
  const result = spawnSync(command, args, { cwd, env: ENV, encoding: 'utf8', input })
  if (result.error) throw result.error
  return { status: result.status, out: `${result.stdout}${result.stderr}` }
}

/**
 * A clone of this repository at its last 0.x commit, the parent of the commit that moved it to
 * 1.0, so that tests keep reading real 0.x records; null when that history is missing, as in a
 * shallow clone.
 */
export function legacyClone() {
  const found = run(PACKAGE, 'git', ['log', '--no-renames', '--diff-filter=D', '--format=%H', '-1', '--', '.agent-ledger.json'])
  const migration = found.status === 0 ? found.out.trim() : ''
  if (!/^[0-9a-f]{40}$/.test(migration)) return null
  const root = join(temporary(), 'legacy')
  if (run(PACKAGE, 'git', ['clone', '-q', '--no-checkout', PACKAGE, root]).status !== 0) return null
  return run(root, 'git', ['checkout', '-q', '-b', 'legacy', `${migration}^`]).status === 0 ? root : null
}

/** Helpers bound to one working folder: a repository or one of its worktrees. */
function bind(base, root) {
  const r = {
    base,
    root,
    run: (command, args, input) => run(root, command, args, input),
    git: (...args) => run(root, 'git', args),
    node: (...args) => run(root, process.execPath, args),
    read: (path) => readFileSync(join(root, path), 'utf8'),
    write: (path, text) => {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), text)
    },
    append: (path, text) => r.write(path, `${r.read(path)}${text}`),
    commit: (...messages) => {
      r.git('add', '-A')
      return r.git('commit', '-q', ...messages.flatMap((message) => ['-m', message]))
    },
    push: (...args) => r.git('push', '-q', 'origin', ...args),
    fetch: (...args) => r.git('fetch', '-q', 'origin', ...args),
    /** A new worktree next to the repository, on a new branch, with the same helpers. */
    worktree: (name, branch = name) => {
      const path = join(base, name)
      const added = r.git('worktree', 'add', '-q', '-b', branch, path)
      if (added.status !== 0) throw new Error(`git worktree add failed: ${added.out}`)
      return bind(base, path)
    },
    /** A bare repository next to this one, added as origin. */
    remote: () => {
      const path = join(base, 'remote.git')
      const made = run(base, 'git', ['init', '-q', '--bare', '-b', 'main', path])
      if (made.status !== 0) throw new Error(`git init --bare failed: ${made.out}`)
      r.git('remote', 'add', 'origin', path)
      return path
    }
  }
  return r
}

/** An empty git repository on main, in its own temporary folder. */
export function repository() {
  const base = temporary()
  const root = join(base, 'repo')
  mkdirSync(root)
  const made = run(root, 'git', ['init', '-q', '-b', 'main'])
  if (made.status !== 0) throw new Error(`git init failed: ${made.out}`)
  return bind(base, root)
}
