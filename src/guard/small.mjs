// Small changes (spec 5.9): how large a commit is, and why it may not go without a task. One
// rule for the commit hooks, handoff, land and CI. It limits "Task: maintenance" everywhere, and
// where the configuration has "small" it lets a change with no Task: line pass.
import { spawnSync } from 'node:child_process'
import { adoptionStart } from './adoption.mjs'
import { AGENT_CONFIGS, mergeAgentConfig } from './agentfiles.mjs'
import { CONFIG_FILE, loadConfig, smallLimit } from './config.mjs'
import { configChanges, ENFORCEMENT_ATTRIBUTES, fileChanges } from './enforcement.mjs'
import { allGates, matchesInputs } from './inputs.mjs'
import { cloneReleasedTable } from './managed.mjs'
import { plural } from './util.mjs'
import { isCode, treeReader } from './workspace.mjs'

const SMALL_LOCKFILE =
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|deno\.lock|uv\.lock|poetry\.lock|Pipfile\.lock|Cargo\.lock|go\.sum|Gemfile\.lock|composer\.lock)$/
// A guard whose text holds this name knows the limit; the commits of an older one are not judged by it.
const SMALL_MARK = 'SMALL_LIMIT'
const SMALL_SHOWN = 3
const SMALL_RUNNERS = /^(npm|pnpm|yarn|bun)$/
const SMALL_MAKERS = /^(make|gmake|just)$/
const SMALL_HOOK_MANAGERS = /^(\.husky\/[^/]+|\.?lefthook\.ya?ml|\.pre-commit-config\.yaml|\.?simple-git-hooks\.(json|js|cjs|mjs))$/

/** Runs git in a folder and returns stdout; throws when it fails, so that a change nobody could measure never passes. */
function smallGit(root, args, input) {
  const result = spawnSync('git', args, { cwd: root, input, encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024 })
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

/** A section of a package.json, or {} when it has none that can be read. */
function smallSection(text, name) {
  try {
    return JSON.parse(text)?.[name] ?? {}
  } catch {
    return {}
  }
}

/** The words of every command the gates run, with the root package.json's scripts they call written out. */
function smallGateWords(config, packageText) {
  const scripts = smallSection(packageText, 'scripts')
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
    const [was, now] = [before.read(path), after.read(path)].map((text) => JSON.stringify([smallSection(text, 'scripts'), text === null]))
    return was !== now && [...words].some((word) => SMALL_RUNNERS.test(word)) ? 'whose scripts the gates run' : null
  }
  if (/^(GNUm|M|m)akefile$|^\.?justfile$/.test(name)) return [...words].some((word) => SMALL_MAKERS.test(word)) ? 'which the gates run' : null
  if (words.has(path)) return 'which a gate runs'
  // A gate that changes folder first names its script from there.
  for (const word of words) if (/[\w-]\.\w+$|\w\//.test(word) && path.endsWith(`/${word}`)) return 'which a gate runs'
  return null
}

/** Whether a change to a path changes a hook manager's hooks, whatever they call: one file of it can override another. */
function smallHookManager(path, before, after) {
  if (path !== 'package.json') return SMALL_HOOK_MANAGERS.test(path)
  const [was, now] = [before, after].map((reader) => JSON.stringify(smallSection(reader.read(path), 'simple-git-hooks')))
  return was !== now
}

/** The base branch's commits in this clone, local and fetched. */
function smallBaseRefs(root, config) {
  return smallGit(root, ['for-each-ref', '--format=%(objectname)', `refs/heads/${config.base}`, `refs/remotes/*/${config.base}`]).split('\n').filter((line) => line !== '')
}

/**
 * Whether a commit's history left the base branch where a test of the base's tree still holds, such as
 * having no configuration. A lane's own commits cannot make it so: only the base's count. Without a
 * base branch to ask, only a commit being made (to null) is let off, as the first one of a repository.
 */
function smallForkedWhere(root, config, { from, to }, test) {
  const refs = smallBaseRefs(root, config)
  if (refs.length === 0) return to === null
  if (from === null) return refs.every((ref) => test(treeReader({ kind: 'commit', rev: ref, root })))
  const forks = refs.map((ref) => spawnSync('git', ['merge-base', ref, from], { cwd: root, encoding: 'utf8' })).map(({ status, stdout }) => (status === 0 ? stdout.trim() : null))
  return forks.every((fork) => fork !== null && test(treeReader({ kind: 'commit', rev: fork, root })))
}

/**
 * How large a change is: { lines, files, fixed }, or null when the limit does not judge it,
 * because the change adds ResaLedger, or was made with a guard from before the limit on a branch that
 * left the base before the base had a newer one. fixed holds
 * the paths that always need a task, as [{ path, why }]: what sets or enforces the rules, unless
 * it is a released text, and what decides what a gate runs. Those, lockfiles and the paths of
 * config.small.paths are not counted.
 *
 * config is the rules' configuration; from the commit before the change; to a commit, or null
 * for the index; paths the paths to judge, and parents the parents of a merge.
 */
export function smallSize(root, config, { from, to, paths, parents = [from], released = cloneReleasedTable(root) }) {
  // A commit with no parent is measured against the empty tree.
  const start = from ?? smallGit(root, ['hash-object', '-t', 'tree', '--stdin'], '').trim()
  const before = treeReader({ kind: 'commit', rev: start, root })
  const after = treeReader(to === null ? { kind: 'index', root } : { kind: 'commit', rev: to, root })
  const unadopted = (tree) => tree.read(CONFIG_FILE) === null
  if (unadopted(before) && smallForkedWhere(root, config, { from, to }, unadopted)) return null
  const was = loadConfig(before).config ?? config
  const now = loadConfig(after).config
  const [oldGuard, newGuard] = [`${was.dir}/scripts/records.mjs`, `${now?.dir ?? was.dir}/scripts/records.mjs`]
  const older = (text) => text !== null && !text.includes(SMALL_MARK)
  const outdated = (tree) => unadopted(tree) || older(tree.read(`${loadConfig(tree).config?.dir ?? was.dir}/scripts/records.mjs`))
  if (older(after.read(newGuard)) && older(before.read(oldGuard)) && smallForkedWhere(root, config, { from, to }, outdated)) return null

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
    // The guard moves along: a move that loses or changes it is a change to the guard.
    const guard = after.read(newGuard)
    if ((guard === null && before.read(oldGuard) !== null) || fixed.has(newGuard)) fixed.set(CONFIG_FILE, 'which moves the workspace away from its guard')
    else settled.add(oldGuard).add(newGuard)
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

  // Without a limit there is nothing to measure for what the gates run: only the rules themselves need a task.
  const words = smallLimit(config).lines === null ? new Set() : smallGateWords(config, before.read('package.json'))
  const counted = paths.filter((path) => isCode(path, config) && !settled.has(path))
  const sizes = (parents.some((parent) => parent !== null) ? parents : [start]).map((parent) => smallLines(root, parent, to))
  const files = []
  let lines = 0
  for (const path of counted) {
    if (path === CONFIG_FILE && fixed.has(path)) continue
    if (smallHookManager(path, before, after)) fixed.set(path, "which holds a hook manager's hooks")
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

/** Whether a number of lines and files is within a limit, whose numbers are null for none. */
function smallWithin(limit, lines, files) {
  return (limit.lines === null || lines <= limit.lines) && (limit.files === null || files <= limit.files)
}

/** Why a change is too large to go without a task, as a clause, or null when it is small. */
export function smallReason(size, config) {
  if (size.fixed.length > 0) {
    const [{ path, why }] = size.fixed
    return `it changes ${path}, ${why}${size.fixed.length > 1 ? `, and ${size.fixed.length - 1} more such ${size.fixed.length === 2 ? 'file' : 'files'}` : ''}`
  }
  const limit = smallLimit(config)
  if (smallWithin(limit, size.lines, size.files.length)) return null
  if (limit.lines === 0) return `it changes ${smallAmount({ lines: size.lines, files: size.files.length })}, and in the mode "${config.mode}" every code change needs a task`
  return `it changes ${smallAmount({ lines: size.lines, files: size.files.length })}, and the limit is ${smallAmount(limit)}`
}

/** What a lane's commits without a task change together: { commits, lines, files }, from [{ short, subject, kind, size }]. */
export function smallTotal(commits) {
  const files = new Set(commits.flatMap(({ size }) => size.files))
  return { commits: commits.length, lines: commits.reduce((sum, { size }) => sum + size.lines, 0), files: files.size }
}

/** The problem of a lane whose commits without a task are too large together, as a message, or null. */
export function smallLaneProblem(commits, config) {
  const limit = smallLimit(config)
  const total = smallTotal(commits)
  if (commits.length < 2 || smallWithin(limit, total.lines, total.files)) return null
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
  const refs = smallBaseRefs(root, config)
  const run = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' })
  const starts = refs.map((ref) => run('merge-base', ref, to)).filter(({ status }) => status === 0).map(({ stdout }) => stdout.trim())
  const newest = starts.reduce((best, start) => (best === null || run('merge-base', '--is-ancestor', best, start).status === 0 ? start : best), null)
  return newest === null ? null : adoptionStart(root, newest, to)
}
