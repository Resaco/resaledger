// Small changes (spec 5.9): how large a commit is, and why it may not go without a task. One
// rule for the commit hooks, handoff, land and CI. It limits "Task: maintenance" everywhere, and
// where the configuration has "small" it lets a change with no Task: line pass.
import { spawnSync } from 'node:child_process'
import { adoptionStart } from './adoption.mjs'
import { AGENT_CONFIGS, mergeAgentConfig } from './agentfiles.mjs'
import { CONFIG_FILE, loadConfig, SMALL_LIMIT } from './config.mjs'
import { configChanges, ENFORCEMENT_ATTRIBUTES, fileChanges } from './enforcement.mjs'
import { allGates, matchesInputs } from './inputs.mjs'
import { releasedTable } from './managed.mjs'
import { plural } from './util.mjs'
import { isCode, treeReader } from './workspace.mjs'

const SMALL_LOCKFILE =
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|deno\.lock|uv\.lock|poetry\.lock|Pipfile\.lock|Cargo\.lock|go\.sum|Gemfile\.lock|composer\.lock)$/
// A guard whose text holds this name knows the limit; the commits of an older one are not judged by it.
const SMALL_MARK = 'SMALL_LIMIT'
const SMALL_SHOWN = 3
const SMALL_RUNNERS = /^(npm|pnpm|yarn|bun)$/
const SMALL_MAKERS = /^(make|gmake|just)$/
const SMALL_HOOK_MANAGERS = /^(\.husky\/[^/]+|\.?lefthook\.ya?ml|\.pre-commit-config\.yaml)$/

/** Runs git in a folder and returns stdout; throws when it fails, so that a change nobody could measure never passes. */
function smallGit(root, args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024 })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`)
  return result.stdout
}

/** The added and removed lines of each path from a commit to another, or to the index with `to` null. */
function smallLines(root, from, to) {
  const diff = (options, ...paths) =>
    smallGit(root, ['--literal-pathspecs', 'diff', '--no-color', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', ...options, ...(to === null ? ['--cached', from] : [from, to]), '--', ...paths])
  const lines = new Map()
  for (const record of diff(['--numstat', '-z']).split('\0')) {
    const match = /^(\d+|-)\t(\d+|-)\t([^]+)$/.exec(record)
    if (!match) continue
    const [, added, removed, path] = match
    // "-" is a binary file, or one an attribute calls binary, which must not hide its lines.
    const counted = added === '-' ? diff(['--text', '-U0'], path).split(/\n(?=@@ )/).slice(1).join('\n').split('\n').filter((line) => /^[+-]/.test(line)).length : Number(added) + Number(removed)
    lines.set(path, counted)
  }
  return lines
}

/** The scripts of a package.json, or {} when it has none that can be read. */
function smallScripts(text) {
  try {
    return JSON.parse(text)?.scripts ?? {}
  } catch {
    return {}
  }
}

/** The words of every command the gates run, with the root package.json's scripts they call written out. */
function smallGateWords(config, packageText) {
  const scripts = smallScripts(packageText)
  const words = new Set()
  const seen = new Set()
  const read = (command) => {
    const parts = String(command).split(/[\s;&|()<>"'`=]+/).filter((part) => part !== '')
    parts.forEach((part, index) => {
      words.add(part.replace(/^\.\//, ''))
      if (!SMALL_RUNNERS.test(part)) return
      const name = parts.slice(index + 1).find((next) => !next.startsWith('-') && next !== 'run' && next !== 'run-script')
      for (const script of [`pre${name}`, name, `post${name}`]) {
        if (seen.has(script) || typeof scripts[script] !== 'string') continue
        seen.add(script)
        read(scripts[script])
      }
    })
  }
  for (const { run } of allGates(config)) read(run)
  return words
}

/** Why a changed path decides what a gate runs, or null. */
function smallGateReason(path, words, before, after) {
  const name = path.slice(path.lastIndexOf('/') + 1)
  if (name === 'package.json') {
    const [was, now] = [before.read(path), after.read(path)].map((text) => JSON.stringify([smallScripts(text), text === null]))
    return was !== now && [...words].some((word) => SMALL_RUNNERS.test(word)) ? 'whose scripts the gates run' : null
  }
  if (/^(GNUm|M|m)akefile$|^\.?justfile$/.test(name)) return [...words].some((word) => SMALL_MAKERS.test(word)) ? 'which the gates run' : null
  for (const word of words) {
    if (/[/.]/.test(word) && !word.startsWith('.') && /[\w-]\.\w+$|\//.test(word) && (path === word || path.endsWith(`/${word}`))) return 'which a gate runs'
  }
  return null
}

/** The lines of a hook manager's file that call the guard. */
function smallGuardCalls(text) {
  return (text ?? '').split(/\r?\n/).filter((line) => line.includes('scripts/records.mjs')).join('\n')
}

/**
 * How large a change is: { lines, files, fixed }, or null when the limit does not judge it,
 * because the change adds ResaLedger or was made with a guard from before the limit. fixed holds
 * the paths that always need a task, as [{ path, why }]: what sets or enforces the rules, unless
 * it is a released text, and what decides what a gate runs. Those, lockfiles and the paths of
 * config.small.paths are not counted.
 *
 * config is the rules' configuration; from the commit before the change; to a commit, or null
 * for the index; paths the paths to judge, and parents the parents of a merge.
 */
export function smallSize(root, config, { from, to, paths, parents = [from], released = releasedTable() }) {
  if (from === null) return null
  const before = treeReader({ kind: 'commit', rev: from, root })
  const after = treeReader(to === null ? { kind: 'index', root } : { kind: 'commit', rev: to, root })
  const was = loadConfig(before).config
  if (was === null) return null
  const now = loadConfig(after).config
  const [oldGuard, newGuard] = [`${was.dir}/scripts/records.mjs`, `${now?.dir ?? was.dir}/scripts/records.mjs`]
  const older = (text) => text !== null && !text.includes(SMALL_MARK)
  if (older(after.read(newGuard)) && older(before.read(oldGuard))) return null

  const settled = new Set()
  const fixed = new Map()
  const moved = now !== null && now.dir !== was.dir
  if (now === null || configChanges(was, now).some(({ id }) => id !== 'dir')) fixed.set(CONFIG_FILE, 'which sets the rules')
  for (const { kind, file } of fileChanges(before, after, was.dir, newGuard.slice(0, -'/scripts/records.mjs'.length), released)) {
    if (file === ENFORCEMENT_ATTRIBUTES) continue
    if (kind === 'weakening') fixed.set(file, 'which enforces the rules and is no released version')
    else settled.add(file)
  }
  if (moved) {
    settled.add(oldGuard)
    if (!fixed.has(newGuard)) settled.add(newGuard)
  }
  for (const [agent, { file }] of Object.entries(AGENT_CONFIGS)) {
    if (!paths.includes(file)) continue
    const merged = mergeAgentConfig(agent, before.read(file), now?.dir ?? was.dir)
    let same = false
    try {
      same = JSON.stringify(JSON.parse(after.read(file))) === JSON.stringify(JSON.parse(merged.text))
    } catch {
      // Removed, or not JSON: no text ResaLedger would write.
    }
    if (same) settled.add(file)
    else fixed.set(file, "which holds the agent's hooks")
  }

  const words = smallGateWords(config, before.read('package.json'))
  const counted = paths.filter((path) => isCode(path, config) && !settled.has(path))
  const sizes = parents.map((parent) => smallLines(root, parent, to))
  const files = []
  let lines = 0
  for (const path of counted) {
    if (path === CONFIG_FILE && fixed.has(path)) continue
    if (SMALL_HOOK_MANAGERS.test(path) && smallGuardCalls(before.read(path)) !== smallGuardCalls(after.read(path))) fixed.set(path, 'which calls the guard')
    const why = fixed.has(path) ? null : smallGateReason(path, words, before, after)
    if (why !== null) fixed.set(path, why)
    if (fixed.has(path) || SMALL_LOCKFILE.test(path) || matchesInputs(path, config.small?.paths ?? [])) continue
    // A file that moved along with the workspace changes nothing.
    if (moved && path.startsWith(`${was.dir}/`) && after.read(`${now.dir}/${path.slice(was.dir.length + 1)}`) === before.read(path)) continue
    if (moved && path.startsWith(`${now.dir}/`) && before.read(`${was.dir}/${path.slice(now.dir.length + 1)}`) === after.read(path)) continue
    files.push(path)
    lines += Math.max(...sizes.map((size) => size.get(path) ?? 0))
  }
  return { lines, files, fixed: [...fixed].filter(([path]) => paths.includes(path)).map(([path, why]) => ({ path, why })) }
}

/** The limit in words: "40 lines in 5 files". */
function smallAmount({ lines, files }) {
  return `${plural(lines, 'line')} in ${plural(files, 'file')}`
}

/** Why a change is too large to go without a task, as a clause, or null when it is small. */
export function smallReason(size, config) {
  if (size.fixed.length > 0) {
    const [{ path, why }] = size.fixed
    return `it changes ${path}, ${why}${size.fixed.length > 1 ? `, and ${size.fixed.length - 1} more such ${size.fixed.length === 2 ? 'file' : 'files'}` : ''}`
  }
  const limit = config.small ?? SMALL_LIMIT
  if (size.lines <= limit.lines && size.files.length <= limit.files) return null
  return `it changes ${smallAmount({ lines: size.lines, files: size.files.length })}, and the limit is ${smallAmount(limit)}`
}

/** What a lane's commits without a task change together: { commits, lines, files }, from [{ short, subject, kind, size }]. */
export function smallTotal(commits) {
  const files = new Set(commits.flatMap(({ size }) => size.files))
  return { commits: commits.length, lines: commits.reduce((sum, { size }) => sum + size.lines, 0), files: files.size }
}

/** The problem of a lane whose commits without a task are too large together, as a message, or null. */
export function smallLaneProblem(commits, config) {
  const limit = config.small ?? SMALL_LIMIT
  const total = smallTotal(commits)
  if (commits.length < 2 || (total.lines <= limit.lines && total.files <= limit.files)) return null
  const shown = commits.slice(-SMALL_SHOWN).map(({ short, subject }) => (short === '' ? 'this one' : `${short} "${subject}"`)).join(', ')
  return `the ${commits.length} commits of this lane that name no task change ${smallAmount(total)} together, and the limit is ${smallAmount(limit)} for a lane (${commits.length > SMALL_SHOWN ? 'the last ones: ' : ''}${shown}). Work of this size needs a task: add one, claim it and name it in the commits from here on`
}

/** One commit without a task as a line for ci and work. */
export function smallCommitLine({ short, subject, kind, size }) {
  return `${short} "${subject}": ${kind}, ${size === null ? 'made before the limit' : smallAmount({ lines: size.lines, files: size.files.length })}`
}

/**
 * Where a lane's own commits start: the newest of its merge bases with the local and the fetched
 * base branch, moved up to the commit that added ResaLedger. null on the base branch itself, in
 * a detached HEAD, and when there is no base to compare with.
 */
export function smallLaneStart(root, config, lane, to) {
  if (lane === null || lane === config.base) return null
  const refs = smallGit(root, ['for-each-ref', '--format=%(objectname)', `refs/heads/${config.base}`, `refs/remotes/*/${config.base}`]).split('\n').filter((line) => line !== '')
  const run = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' })
  const starts = refs.map((ref) => run('merge-base', ref, to)).filter(({ status }) => status === 0).map(({ stdout }) => stdout.trim())
  const newest = starts.reduce((best, start) => (best === null || run('merge-base', '--is-ancestor', best, start).status === 0 ? start : best), null)
  return newest === null ? null : adoptionStart(root, newest, to)
}
