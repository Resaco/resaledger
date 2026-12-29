// land (spec 8): puts finished lanes on the base branch of a solo project without CI. It merges
// the lanes with the base in a lane's own worktree, has the base's guard judge the result by the
// base's rules, and moves the base only to what was tested.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from './config.mjs'
import { currentLane } from './lanes.mjs'
import { sharedFolder } from './results.mjs'
import { takeSlot, turnText } from './turns.mjs'
import { fail, plural, repositoryRoot } from './util.mjs'
import { treeReader } from './workspace.mjs'

// Several lanes may be tried one at a time, so an earlier one can have landed.
const LAND_STOPPED = 'stopped before the gates had finished: what they were testing did not land'
const LAND_SHOWN_PATHS = 5

/** Runs git in a folder: { ok, out, error } with both outputs trimmed. */
function landGit(root, ...args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  if (result.error) throw result.error
  return { ok: result.status === 0, out: result.stdout.trim(), error: `${result.stderr}${result.stdout}`.trim() }
}

function landCommit(root, rev) {
  const { ok, out } = landGit(root, 'rev-parse', '--verify', '-q', `${rev}^{commit}`)
  return ok ? out : null
}

/** The local worktrees by the branch they have checked out. */
function landWorktrees(root) {
  const worktrees = new Map()
  let path = null
  for (const line of landGit(root, 'worktree', 'list', '--porcelain').out.split('\n')) {
    if (line.startsWith('worktree ')) path = line.slice('worktree '.length)
    else if (line.startsWith('branch refs/heads/')) worktrees.set(line.slice('branch refs/heads/'.length), path)
  }
  return worktrees
}

/** Why a lane cannot land, or null. */
function landLaneProblem(root, lane, base, worktrees) {
  if (lane === base) return `${base} is the base branch itself: name the lane to land, or run land in its worktree`
  const commit = landCommit(root, `refs/heads/${lane}`)
  if (commit === null) return `there is no local branch "${lane}"`
  if (landGit(root, 'merge-base', '--is-ancestor', commit, `refs/heads/${base}`).ok) return `${lane} has nothing to land: ${base} has all its commits`
  const path = worktrees.get(lane)
  if (path === undefined) return `${lane} is checked out in no worktree, and the gates need one: run "git switch ${lane}" first`
  const dirty = landGit(path, 'status', '--porcelain').out
  if (dirty !== '') return `${lane} has uncommitted work in ${path}: commit it first, since only commits land`
  return null
}

/** Why the base cannot take a landing, or null. */
function landBaseProblem(root, config) {
  const { base } = config
  if (config.protected.includes(base)) return `${base} is protected, so changes reach it through a pull request, where CI tests the merged result`
  const upstream = landGit(root, 'rev-parse', '--verify', '-q', `refs/heads/${base}@{upstream}`)
  if (upstream.ok && !landGit(root, 'merge-base', '--is-ancestor', upstream.out, `refs/heads/${base}`).ok) {
    return `${base} does not have every commit of its upstream: pull it first, so that the lane is tested with them`
  }
  if (landJudge(root, config) === null) return `the guard on ${base} is missing or older than land, and nothing else may judge a landing. Update it on ${base} first: npx resaledger update`
  return null
}

/** Merges a lane into the detached HEAD of a worktree; null, or why it cannot be merged. */
function landMerge(worktree, lane, base) {
  const merged = landGit(worktree, 'merge', '-q', '--no-ff', '-m', `Merge branch '${lane}'`, `refs/heads/${lane}`)
  if (merged.ok) return null
  const paths = landGit(worktree, 'diff', '--name-only', '--diff-filter=U').out.split('\n').filter((path) => path !== '')
  landGit(worktree, 'merge', '--abort')
  if (paths.length === 0) return `git did not merge ${lane}:\n${merged.error}`
  const shown = `${paths.slice(0, LAND_SHOWN_PATHS).join(', ')}${paths.length > LAND_SHOWN_PATHS ? ` and ${paths.length - LAND_SHOWN_PATHS} more` : ''}`
  return `${lane} conflicts with what ${base} would hold, in ${shown}. Merge ${base} into the lane, resolve it, commit and land again`
}

/** The text of the base's own guard, which judges a landing, or null when it is missing or older than land. */
function landJudge(root, config) {
  const text = treeReader({ kind: 'commit', rev: `refs/heads/${config.base}`, root }).read(`${config.dir}/scripts/records.mjs`)
  return text !== null && text.includes("'--local'") ? text : null
}

/** Moves the base to a tested commit; null, or why it did not move. */
function landMove(root, base, before, commit) {
  const path = landWorktrees(root).get(base)
  const moved = path === undefined ? landGit(root, 'update-ref', '-m', 'land', `refs/heads/${base}`, commit, before) : landGit(path, 'merge', '-q', '--ff-only', commit)
  if (moved.ok) return null
  if (landCommit(root, `refs/heads/${base}`) !== before) return `${base} moved while the gates ran, so what they tested is not what it would hold. Run land again`
  return `${base} was not moved${path === undefined ? '' : ` in ${path}`}: ${moved.error}`
}

/**
 * Lands lanes as one: merges them on top of the base in the last lane's worktree, checks each by
 * the base's rules with the gates on the merged result, and moves the base there. The worktree
 * goes back to its lane whatever happens, and the lanes stay as they were. Returns null, or why
 * nothing landed.
 */
function landTogether(root, config, lanes) {
  const { base } = config
  const before = landCommit(root, `refs/heads/${base}`)
  const last = lanes.at(-1)
  const worktree = landWorktrees(root).get(last)
  const folder = mkdtempSync(join(tmpdir(), 'resaledger-land-'))
  const detached = landGit(worktree, 'checkout', '-q', '--detach', before)
  if (!detached.ok) {
    rmSync(folder, { recursive: true, force: true })
    return `git could not check out ${base} in ${worktree}: ${detached.error}`
  }
  try {
    for (const lane of lanes) {
      const problem = landMerge(worktree, lane, base)
      if (problem !== null) return problem
    }
    const tested = landCommit(worktree, 'HEAD')
    const judge = join(folder, 'records.mjs')
    const text = landJudge(root, config)
    writeFileSync(judge, text)
    // In the mode max every landing runs every gate from scratch, once for all its lanes.
    const fresh = config.mode === 'max' && text.includes("'--fresh'")
    for (const lane of lanes) {
      const args = ['ci', '--local', '--base', before, '--head', landCommit(root, `refs/heads/${lane}`), '--lane', lane, ...(fresh && lane === lanes[0] ? ['--fresh'] : [])]
      const result = spawnSync(process.execPath, [judge, ...args], { cwd: worktree, stdio: ['ignore', 'inherit', 'inherit'] })
      // Ended by a signal: an interrupt, which says nothing about the lane.
      if (result.signal !== null) return LAND_STOPPED
      if (result.status !== 0) return `${lane} did not pass on the merged result. Merge ${base} into the lane to see it there, fix it, commit and land again`
    }
    if (landCommit(worktree, 'HEAD') !== tested) return `something committed in ${worktree} while the gates ran, so ${base} was not moved. Run land again`
    return landMove(root, base, before, tested)
  } finally {
    rmSync(folder, { recursive: true, force: true })
    const back = landGit(worktree, 'checkout', '-q', last)
    if (!back.ok) console.error(`! ${worktree} is still on the merged result; go back with "git checkout ${last}": ${back.error}`)
  }
}

/**
 * land [<lane> …]: lands this lane, or the named ones. Several are tested once, together; when
 * that fails, each is tried alone, so one bad lane does not stop the others.
 */
export function landCommand(args = []) {
  const option = args.find((arg) => arg.startsWith('-'))
  if (option !== undefined) fail(`unknown option "${option}" for land; it takes the names of the lanes to land`)
  let root
  try {
    root = repositoryRoot()
  } catch {
    fail('not inside a git repository')
  }
  const here = loadConfig(treeReader({ kind: 'worktree', root }))
  if (!here.config) fail(`${here.problems[0].file}: ${here.problems[0].message}`)
  if (landCommit(root, `refs/heads/${here.config.base}`) === null) fail(`there is no local branch "${here.config.base}" to land on`)
  // The rules are the base's, so a lane cannot loosen what judges it.
  const { config, problems } = loadConfig(treeReader({ kind: 'commit', rev: `refs/heads/${here.config.base}`, root }))
  if (!config) fail(`${here.config.base} has no valid .resaledger.json${problems.length > 0 ? `: ${problems[0].message}` : ''}`)
  if (config.base !== here.config.base) fail(`${here.config.base} names "${config.base}" as its base branch, and this folder "${here.config.base}": run land where the two agree, since the branch that sets the rules is the one that moves`)
  const lane = currentLane()
  if (args.length === 0 && lane === null) fail('the HEAD is detached, so there is no lane here: name the lane to land')
  const lanes = [...new Set(args.length > 0 ? args : [lane])]

  // git and the gates get the interrupt themselves; this process stays to put the worktree back.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => {})
  const release = takeSlot(sharedFolder(root, 'land'), 1, root, (turn) => console.log(`… waiting: another landing runs in ${turnText(turn)}`))
  const landed = []
  const refused = []
  try {
    const worktrees = landWorktrees(root)
    const problem = landBaseProblem(root, config)
    if (problem !== null) refused.push(problem)
    else {
      const ready = lanes.filter((name) => {
        const reason = landLaneProblem(root, name, config.base, worktrees)
        if (reason !== null) refused.push(reason)
        return reason === null
      })
      const attempt = (names) => {
        const reason = landTogether(root, config, names)
        if (reason === null) landed.push(...names)
        return reason
      }
      const reason = ready.length > 0 ? attempt(ready) : null
      if (reason !== null && (ready.length === 1 || reason === LAND_STOPPED)) refused.push(reason)
      else if (reason !== null) {
        console.log(`! The ${ready.length} lanes do not land together: ${reason}\nTrying them one at a time.`)
        for (const name of ready) {
          const alone = attempt([name])
          if (alone !== null) refused.push(alone)
          if (alone === LAND_STOPPED) break
        }
      }
    }
  } finally {
    release()
  }
  if (landed.length > 0) console.log(`✔ landed ${landed.join(', ')}: ${config.base} is at ${landCommit(root, `refs/heads/${config.base}`).slice(0, 7)}, and the ${plural(landed.length, 'lane')} can be removed`)
  for (const reason of refused) console.error(`✖ ${reason}`)
  if (refused.length > 0) process.exit(1)
}
