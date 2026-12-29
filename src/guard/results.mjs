// The results of gates (spec 5.7): kept in the clone's common git folder, so that every worktree
// shares them and none is committed; and how many tests a run reported.
import { spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const RESULTS_VERSION = 1
const RESULTS_MAX = 500
const RESULTS_KEPT = 400
const RESULTS_KEY = /^[0-9a-f]{64}$/

/** A folder of ResaLedger's in the repository's common git folder, which its worktrees share. */
export function sharedFolder(root, name) {
  const result = spawnSync('git', ['rev-parse', '--git-common-dir'], { cwd: root, encoding: 'utf8' })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`git rev-parse failed: ${result.stderr.trim()}`)
  return join(resolve(root, result.stdout.trim()), 'resaledger', name)
}

/** Writes a file so that a reader sees the old text or the whole new one, never a part. */
export function writeWhole(path, text) {
  const draft = `${path}.${process.pid}.tmp`
  writeFileSync(draft, text)
  renameSync(draft, path)
}

function resultsParse(text) {
  try {
    const result = JSON.parse(text)
    return result !== null && typeof result === 'object' && result.version === RESULTS_VERSION ? result : null
  } catch {
    return null
  }
}

/** The kept result for a key, { run, commit, at, seconds, tests }, or null; commit is null for a run on staged work. */
export function readResult(folder, key) {
  let text
  try {
    text = readFileSync(join(folder, `${key}.json`), 'utf8')
  } catch {
    return null
  }
  const result = resultsParse(text)
  return result !== null && result.key === key ? result : null
}

/** Keeps a passed gate's result, and drops the oldest ones when there are too many. */
export function keepResult(folder, key, { run, commit, seconds, tests, prefix = null }) {
  if (!RESULTS_KEY.test(key)) throw new Error('a result needs its key')
  mkdirSync(folder, { recursive: true })
  const at = new Date().toISOString()
  writeWhole(join(folder, `${key}.json`), `${JSON.stringify({ version: RESULTS_VERSION, key, run, commit, at, seconds, tests, ...(prefix === null ? {} : { prefix }) }, null, 2)}\n`)
  const names = readdirSync(folder).filter((name) => name.endsWith('.json'))
  if (names.length <= RESULTS_MAX) return
  const aged = names.flatMap((name) => {
    try {
      return [{ name, time: statSync(join(folder, name)).mtimeMs }]
    } catch {
      return [] // Another worktree dropped it first.
    }
  })
  aged.sort((a, b) => b.time - a.time)
  for (const { name } of aged.slice(RESULTS_KEPT)) rmSync(join(folder, name), { force: true })
}

/** Forgets a gate's result, when the same content has failed since. */
export function dropResult(folder, key) {
  rmSync(join(folder, `${key}.json`), { force: true })
}

/** How long a command took when it last passed here, in seconds, or null. */
export function lastSeconds(folder, run) {
  let names
  try {
    names = readdirSync(folder).filter((name) => name.endsWith('.json'))
  } catch {
    return null
  }
  let newest = null
  for (const name of names) {
    const result = readResult(folder, name.slice(0, -5))
    if (result !== null && result.run === run && (newest === null || result.at > newest.at)) newest = result
  }
  return newest === null ? null : newest.seconds
}

// The summaries of common test runners: { total, passed } from one match. Each runner prints one
// for a run, or one for each package, which add up.
const RESULTS_RUNNERS = [
  // node --test: "ℹ tests 32" and "ℹ pass 31", or "# tests 32" in TAP.
  { pattern: /^(?:ℹ|#) tests (\d+)\n(?:(?:ℹ|#) suites \d+\n)?(?:ℹ|#) pass (\d+)$/gm, read: ([, total, passed]) => ({ total, passed }) },
  // Jest: "Tests:       1 skipped, 5 passed, 6 total".
  { pattern: /^Tests: +(.*?)(\d+) total$/gm, read: ([, parts, total]) => ({ total, passed: parts.match(/(\d+) passed/)?.[1] ?? 0 }) },
  // Vitest: "      Tests  5 passed | 1 skipped (6)".
  { pattern: /^ +Tests +(.*?)\((\d+)\)$/gm, read: ([, parts, total]) => ({ total, passed: parts.match(/(\d+) passed/)?.[1] ?? 0 }) },
  { pattern: /^No test files found\b/gm, read: () => ({ total: 0, passed: 0 }) },
  { pattern: /^No tests found, exiting with code 0$/gm, read: () => ({ total: 0, passed: 0 }) },
  // pytest: "===== 5 passed, 1 skipped in 0.12s =====", or without the bars under -q.
  {
    pattern: /^(?:=+ )?((?:\d+ (?:passed|skipped|failed|deselected|xfailed|xpassed|warnings?|errors?)(?:, )?)+) in [\d.]+s\b.*$/gm,
    read: ([, parts]) => {
      const count = (word) => Number(parts.match(new RegExp(`(\\d+) ${word}`))?.[1] ?? 0)
      return { total: count('passed') + count('skipped') + count('failed') + count('xfailed') + count('xpassed'), passed: count('passed') }
    }
  },
  { pattern: /^(?:=+ )?no tests ran in [\d.]+s\b.*$/gm, read: () => ({ total: 0, passed: 0 }) },
  // Mocha: "  12 passing (30ms)", perhaps with "  2 pending".
  { pattern: /^ +(\d+) passing \(.*\)(?:\n +(\d+) pending)?$/gm, read: ([, passed, pending]) => ({ total: Number(passed) + Number(pending ?? 0), passed }) },
  // Playwright: "  5 passed (3.2s)", perhaps after "  1 skipped".
  { pattern: /^(?: +(\d+) skipped\n)? +(\d+) passed \([\d.]+m?s?.*\)$/gm, read: ([, skipped, passed]) => ({ total: Number(passed) + Number(skipped ?? 0), passed }) },
  // cargo test: "test result: ok. 5 passed; 0 failed; 1 ignored; ...".
  { pattern: /^test result: \w+\. (\d+) passed; (\d+) failed; (\d+) ignored;.*$/gm, read: ([, passed, failed, ignored]) => ({ total: Number(passed) + Number(failed) + Number(ignored), passed }) },
  // PHPUnit: "OK (5 tests, 10 assertions)", or "Tests: 5, Assertions: 10, Skipped: 1.".
  { pattern: /^OK \((\d+) tests?, \d+ assertions?\)$/gm, read: ([, total]) => ({ total, passed: total }) },
  { pattern: /^Tests: (\d+), Assertions: \d+(?:.*?Skipped: (\d+))?.*\.$/gm, read: ([, total, skipped]) => ({ total, passed: Number(total) - Number(skipped ?? 0) }) },
  { pattern: /^No tests executed!$/gm, read: () => ({ total: 0, passed: 0 }) },
  // Python's unittest: "Ran 5 tests in 0.001s".
  { pattern: /^Ran (\d+) tests? in [\d.]+s$/gm, read: ([, total]) => ({ total, passed: total }) }
]

/**
 * The tests a gate's output reports, { total, passed }, added up over its runs; or null when no
 * known runner wrote it. null is not zero: a linter runs no tests and says nothing about them.
 */
export function countTests(output) {
  const text = output.replace(/\r\n?/g, '\n').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
  let found = null
  for (const { pattern, read } of RESULTS_RUNNERS) {
    for (const match of text.matchAll(pattern)) {
      const { total, passed } = read(match)
      found = { total: (found?.total ?? 0) + Number(total), passed: (found?.passed ?? 0) + Number(passed) }
    }
  }
  return found
}
