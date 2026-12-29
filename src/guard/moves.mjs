// Where a branch moves (spec 9): the reference-transaction hook. git runs it for every change of a
// branch, whatever made it: a commit with --no-verify, an alias, update-ref or a fast-forward
// merge. It judges the commits that are on no branch yet, and a protected branch's every move.
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { adoptionStart } from './adoption.mjs'
import { CONFIG_FILE, DEFAULTS } from './config.mjs'
import { githooksBranchProblems, githooksCommittedConfig, githooksPushStart, githooksWithRules } from './githooks.mjs'
import { checkRange } from './range.mjs'
import { smallLaneStart } from './small.mjs'
import { fail } from './util.mjs'
import { checkWorkspace, loadWorkspace, treeReader } from './workspace.mjs'

const MOVES_BRANCH = 'refs/heads/'
const MOVES_REMOTE = 'refs/remotes/'
const MOVES_ZERO = /^0+$/

function movesGit(root, ...args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024 })
  if (result.error) throw result.error
  return { ok: result.status === 0, out: result.stdout.trimEnd() }
}

/** The changes git lists on stdin, as [{ to, ref }]: old values are left out, since git may give none. */
function movesParse(input) {
  return String(input)
    .split(/\r?\n/)
    .map((line) => line.split(' '))
    .filter((parts) => parts.length === 3 && /^[0-9a-f]+$/.test(parts[1]))
    .map(([, to, ref]) => ({ to, ref }))
}

/** Every branch and remote branch as it is before the change, as a Map from its full name to its commit. */
function movesRefs(root) {
  const { out } = movesGit(root, 'for-each-ref', '--format=%(refname) %(objectname)', MOVES_BRANCH, MOVES_REMOTE)
  return new Map(out.split('\n').filter((line) => line !== '').map((line) => line.split(' ')))
}

/** Whether a protected branch may move to a commit: one its remote copy has, or one it has itself. */
function movesProtected(root, branch, from, to, refs) {
  const remotes = movesGit(root, 'remote').out.split('\n').filter((name) => name !== '')
  const copies = remotes.map((remote) => refs.get(`${MOVES_REMOTE}${remote}/${branch}`)).filter((commit) => commit !== undefined)
  // A new branch with no remote copy, such as a release branch being made, is judged as any other.
  if (from === null && copies.length === 0) return null
  return [...copies, ...(from === null ? [] : [from])].some((commit) => movesGit(root, 'merge-base', '--is-ancestor', to, commit).ok)
}

/** The problems with one branch moving to a commit, as lines. */
function movesProblems(root, { ref, to }, refs) {
  const branch = ref.slice(MOVES_BRANCH.length)
  const from = refs.get(ref) ?? null
  if (from === to) return []
  const known = ['--not', ...new Set(refs.values())]
  const adds = movesGit(root, 'rev-list', '--max-count=1', to, ...known).out !== ''
  const own = githooksCommittedConfig(root, to)
  // The rules are those of the branch before it moves, or for a new branch those of HEAD.
  const head = movesGit(root, 'rev-parse', '--verify', '-q', 'HEAD^{commit}')
  const before = from ?? (head.ok ? head.out : null)
  const rules = githooksCommittedConfig(root, before)?.config ?? null
  const guard = `node ${(rules ?? own?.config)?.dir ?? DEFAULTS.dir}/scripts/records.mjs`
  if ((rules ?? own?.config)?.protected.includes(branch)) {
    const allowed = movesProtected(root, branch, from, to, refs)
    if (allowed === true) return []
    if (allowed === false) return [`"${branch}" is a protected branch, so it moves only to commits that its remote copy has. Work in a lane branch: "${guard} claim <id>" creates one. Changes reach "${branch}" through a pull request, and "git pull" brings them here`]
  }
  if (!adds) return []
  if (own && !own.config) return own.problems.map(({ file, line, message }) => `${file}${line ? `:${line}` : ''}: ${message}`)
  if (!own) return rules && (from !== null || movesGit(root, 'log', '--max-count=1', '--format=%H', to, '--', CONFIG_FILE).out !== '') ? [`the commit removes ${CONFIG_FILE}, so nothing would judge the work in this branch`] : []
  const config = githooksWithRules(own.config, rules)
  const start = adoptionStart(root, from ?? githooksPushStart(to, '0'.repeat(to.length), null, branch, config), to)
  const problems = [...githooksBranchProblems(branch, { ...config, protected: [] }), ...checkRange(start, to, { config, lane: branch, skipGitHubMerges: false, root, known, laneStart: smallLaneStart(root, config, branch, to) })]
  if (from === null || movesGit(root, 'diff', '--name-only', from, to, '--', own.config.dir, CONFIG_FILE).out !== '') {
    const reader = treeReader({ kind: 'commit', rev: to, root })
    problems.push(...checkWorkspace(loadWorkspace(reader, own.config), reader, own.config))
  }
  return problems.map(({ file, line, message }) => `${file ? `${file}${line ? `:${line}` : ''}: ` : ''}${message}`)
}

/**
 * The reference-transaction hook, given the state git names and its lines on stdin. Only the
 * "prepared" state can refuse. A deletion is not judged, and a branch that moves to commits other
 * branches have, here or as last fetched, adds nothing new, so a fetch or a sync stays quiet.
 */
export function referenceTransaction(state, input) {
  if (state !== 'prepared') return
  const changes = movesParse(input)
  const moves = changes.filter(({ ref, to }) => ref.startsWith(MOVES_BRANCH) && !MOVES_ZERO.test(to))
  if (moves.length === 0) return
  // Inside the git folder there is no work tree, and update-ref works there all the same.
  const top = movesGit(process.cwd(), 'rev-parse', '--show-toplevel')
  const root = top.ok && top.out !== '' ? resolve(top.out) : process.cwd()
  let refused = []
  try {
    const refs = movesRefs(root)
    // "git fetch origin main:main" moves the branch and its remote copy at once.
    for (const { ref, to } of changes) if (ref.startsWith(MOVES_REMOTE) && !MOVES_ZERO.test(to)) refs.set(ref, to)
    refused = moves.flatMap((move) => movesProblems(root, move, refs).map((problem) => `${move.ref.slice(MOVES_BRANCH.length)}: ${problem}`))
  } catch (error) {
    fail(`${error.message}; the branch is not moved`)
  }
  if (refused.length === 0) return
  console.error('✖ The branch is not moved')
  for (const problem of refused) console.error(`  ${problem}`)
  process.exit(1)
}
