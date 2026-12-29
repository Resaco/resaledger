// The CI check (spec 10): the hooks' rules where nobody can skip them, judged by the rules of the
// branch a pull request merges into. ciResult returns the result as data; ciCommand prints it,
// writes the job summary, comments on the pull request (report.mjs) and sets the exit code.
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { adoptionStart } from './adoption.mjs'
import { CONFIG_FILE, loadConfig } from './config.mjs'
import { enforcementCheck } from './enforcement.mjs'
import { gatesFewerTests, gatesUncompared, runGates, verifyGates } from './gates.mjs'
import { branchTaskFiles, idCollisions } from './ids.mjs'
import { allGates, gateKeys } from './inputs.mjs'
import { mergeReleased, packageReleased, releasedTable } from './managed.mjs'
import { doubleClaimProblems, foreignLaneTasks, heldTasks, laneCopyProblems, ownershipProblems, taskRecordsById } from './ownership.mjs'
import { isEmptyValue } from './markdown.mjs'
import { checkRange, laneBranches, rangeObjects } from './range.mjs'
import { ciComment, ciErrorMarkdown, ciHost, ciMarkdown, ciShort, ciText, writeSummary } from './report.mjs'
import { keepResult, readResult } from './results.mjs'
import { parseTask } from './tasks.mjs'
import { testChangeProblem } from './testchange.mjs'
import { fail, repositoryRoot } from './util.mjs'
import { compareTaskIds } from './work.mjs'
import { checkWorkspace, loadWorkspace, treeReader } from './workspace.mjs'

const CI_ZERO = /^0+$/
// The variables that give access to the repository, to GitHub's runner services or to the folder of earlier results. The gates run
// the pull request's code, so they never see them (spec 12).
const CI_GATES_HIDDEN = /^(GITHUB_TOKEN|ACTIONS_.*|RESALEDGER_RESULTS)$/i
const CI_FETCH_HINT =
  'Fetch the full history: in GitHub Actions, give actions/checkout "fetch-depth: 0"; elsewhere, run "git fetch --unshallow" or fetch the missing commits'

/** A failure that stops the check before it can judge anything, such as a missing commit. */
class CiError extends Error {}

/** Runs git in a folder and returns its trimmed output; throws with git's message when it fails. */
function ciGit(root, args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`)
  return result.stdout.trim()
}

/** The full id of a revision's commit, or null when the clone does not have it. */
function ciCommit(root, rev) {
  try {
    return ciGit(root, ['rev-parse', '--verify', '-q', `${rev}^{commit}`]) || null
  } catch {
    return null
  }
}

/**
 * Resolves the revisions the check needs, or stops: a shallow clone or a missing commit cannot
 * be judged, because the merge base and the commit range would be wrong.
 */
function ciRequireHistory(root, revs) {
  let shallow = false
  try {
    shallow = ciGit(root, ['rev-parse', '--is-shallow-repository']) === 'true'
  } catch {
    throw new CiError('not inside a git repository')
  }
  const commits = revs.map((rev) => ({ rev, commit: ciCommit(root, rev) }))
  const missing = commits.filter(({ commit }) => commit === null).map(({ rev }) => rev)
  if (missing.length > 0) {
    throw new CiError(`${missing.length === 1 ? 'commit' : 'commits'} ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not in this clone${shallow ? ', which is shallow' : ''}. ${CI_FETCH_HINT}`)
  }
  if (shallow) throw new CiError(`this clone is shallow, so the merge base and the commit range cannot be trusted. ${CI_FETCH_HINT}`)
  return commits.map(({ commit }) => commit)
}

/** The merge base of two commits, or a stop when they share no history. */
function ciMergeBase(root, a, b) {
  try {
    const base = ciGit(root, ['merge-base', a, b])
    if (base !== '') return base
  } catch {
    // Unrelated histories, reported below.
  }
  throw new CiError(`${ciShort(a)} and ${ciShort(b)} share no history, so there is no merge base to judge the change from. ${CI_FETCH_HINT}`)
}

/** Whether `ancestor` is an ancestor of `commit`. */
function ciIsAncestor(root, ancestor, commit) {
  return spawnSync('git', ['merge-base', '--is-ancestor', ancestor, commit], { cwd: root, stdio: 'ignore' }).status === 0
}

/**
 * The rules: the configuration of `primary` (the base, or the commit before a push). When that
 * commit has no configuration, the change adds ResaLedger and is judged by the configuration of
 * `fallback`. Returns { config, from, commit, adds }; an invalid configuration stops the check.
 */
function ciRules(root, primary, fallback) {
  const candidates = [primary, fallback].filter((item) => item.commit !== null)
  for (const { commit, from } of candidates) {
    const reader = treeReader({ kind: 'commit', rev: commit, root })
    if (reader.read(CONFIG_FILE) === null) continue
    const { config, problems } = loadConfig(reader)
    if (!config) {
      const lines = problems.map(({ file, line, message }) => `  ${file}${line ? `:${line}` : ''}: ${message}`).join('\n')
      throw new CiError(`the configuration in ${ciShort(commit)} (the ${from}), which sets the rules, is invalid:\n${lines}`)
    }
    return { config, from, commit, adds: primary.commit !== null && from !== primary.from }
  }
  throw new CiError(`neither ${candidates.map(({ commit, from }) => `the ${from} ${ciShort(commit)}`).join(' nor ')} has ${CONFIG_FILE}, so there are no rules to check against`)
}

/**
 * The rules with the workspace folder of a commit's own valid configuration, so that each tree's
 * records are read where that tree keeps them: a pull request may move `dir` (spec 10). Every
 * other rule stays the base's.
 */
function ciTreeConfig(root, commit, config) {
  const own = loadConfig(treeReader({ kind: 'commit', rev: commit, root })).config
  return own && own.dir !== config.dir ? { ...config, dir: own.dir } : config
}

/** The records check of a commit: its own configuration must be valid, and every record. */
function ciRecordsCheck(root, commit, config) {
  const reader = treeReader({ kind: 'commit', rev: commit, root })
  const problems = []
  const own = loadConfig(reader)
  if (!own.config) problems.push(...own.problems)
  const workspace = loadWorkspace(reader, config)
  problems.push(...checkWorkspace(workspace, reader, config))
  return {
    name: 'records',
    ok: problems.length === 0,
    problems,
    counts: { tasks: workspace.tasks.length, decisions: workspace.decisions.length, logs: workspace.logs.length },
    note: null
  }
}

/**
 * The commits check of a range, with checkRange; `from` null checks nothing (a new branch). A
 * start older than the commit that added .resaledger.json moves up to it, as in handoff and
 * pre-push, so commits made before the project adopted ResaLedger are not judged.
 */
function ciCommitsCheck(root, from, to, config, lane, { skipGitHubMerges, released, note }) {
  if (from === null) return { name: 'commits', ok: true, skipped: true, problems: [], counts: { commits: 0 }, note }
  const start = adoptionStart(root, from, to)
  const commits = Number(ciGit(root, ['rev-list', '--count', `${start}..${to}`]))
  const exempt = new Map()
  const unnamed = []
  // A pull request's commits are its lane's, so those without a task are also judged together.
  const problems = checkRange(start, to, { config, lane, skipGitHubMerges, root, exempt, released, unnamed, laneStart: skipGitHubMerges ? null : start })
  // Trusted by the committer address alone, so the output says how many (spec 10).
  return { name: 'commits', ok: problems.length === 0, problems, counts: { commits, github: exempt.get('github') ?? 0 }, note, unnamed }
}

/**
 * The decisions and log entries the merge base has (in its folder `beforeDir`) and the head lacks
 * (in `afterDir`), as problems: they are only ever added (spec 6.2), and a renamed one would also
 * pass for a new decision.
 */
function ciRemovedRecords(root, mergeBase, head, beforeDir, afterDir) {
  const before = treeReader({ kind: 'commit', rev: mergeBase, root })
  const after = treeReader({ kind: 'commit', rev: head, root })
  const problems = []
  for (const [folder, kind] of [['decisions', 'decision'], ['log', 'log entry']]) {
    const prefix = `${beforeDir}/${folder}/`
    for (const file of before.list(`${beforeDir}/${folder}`)) {
      const name = file.slice(prefix.length)
      if (!/\.md$/i.test(file) || name.includes('/') || after.exists(`${afterDir}/${folder}/${name}`)) continue
      problems.push({ file, line: 0, message: `this ${kind} is deleted or renamed, but the merge base has it. Decisions and log entries are only added: restore it${kind === 'decision' ? ', and supersede it with a new decision' : ''}` })
    }
  }
  return problems
}

/** The text of a task's Evidence field, or null; "—", as new writes it, is empty. */
function ciEvidence(task) {
  if (!task.evidence) return null
  const parts = [task.evidence.value, ...task.evidence.items].map((part) => (part ?? '').trim()).filter((part) => !isEmptyValue(part))
  return parts.length > 0 ? parts.join('; ') : null
}

/** The tasks whose status differs between two task Maps, in id order: { id, title, file, from, to, evidence }. */
function ciMovedTasks(before, after) {
  const moved = []
  for (const [id, { task }] of after) {
    const from = before.get(id)?.task.status ?? null
    if (from === task.status) continue
    moved.push({ id, title: task.title, file: task.file, from, to: task.status, evidence: ciEvidence(task) })
  }
  return moved.sort((a, b) => compareTaskIds(a.id, b.id))
}

/** The names of the remotes of a clone. */
function ciRemotes(root) {
  return ciGit(root, ['remote'])
    .split('\n')
    .filter((name) => name !== '')
}

/**
 * The copies of tasks on the branches of the lanes they name (spec 6.2), read in one
 * `git cat-file --batch`. tasks is [{ id, task, holder }] from foreignLaneTasks. Returns a Map
 * from id to { branch, task, text }, task and text null when that branch has no such file; an
 * id whose lane has no branch in the clone is left out. No fetch: the workflow fetches every branch.
 */
function ciLaneCopies(root, tasks) {
  const copies = new Map()
  if (tasks.length === 0) return copies
  const branches = laneBranches(root, [...new Set(tasks.map(({ holder }) => holder))])
  const wanted = tasks.filter(({ holder }) => branches.has(holder)).map(({ id, task, holder }) => ({ id, branch: branches.get(holder), spec: `${branches.get(holder).commit}:${task.file}` }))
  const objects = rangeObjects(root, wanted.map(({ spec }) => spec))
  for (const { id, branch, spec } of wanted) {
    const object = objects.get(spec)
    const text = object?.type === 'blob' ? object.data.toString('utf8') : null
    const file = spec.slice(spec.indexOf(':') + 1)
    copies.set(id, { branch: branch.branch, task: text === null ? null : parseTask(file, text), text })
  }
  return copies
}

/** The refs of a pull request's own branch in the clone; none for a fork, whose branch name says nothing about this repository's. */
function ciOwnRefs(root, lane, fork) {
  const own = new Set()
  if (fork || !lane) return own
  own.add(`refs/heads/${lane}`)
  for (const remote of ciRemotes(root)) own.add(`refs/remotes/${remote}/${lane}`)
  return own
}

/**
 * The copies of the tasks a pull request holds on the other open branches of the clone (those
 * not merged into the base), from one `git for-each-ref --no-merged` and one
 * `git cat-file --batch`: [{ id, branch, task }]. held is from heldTasks; the pull request's
 * own branch, the head and the base are left out. No fetch: the workflow fetches every branch.
 */
function ciOpenCopies(root, held, context) {
  const { base, head, own } = context
  if (held.length === 0) return []
  const output = ciGit(root, ['for-each-ref', `--no-merged=${base}`, '--format=%(objectname)%00%(objecttype)%00%(refname)%00%(refname:short)%00%(symref)', 'refs/heads/', 'refs/remotes/'])
  const wanted = []
  for (const line of output.split('\n')) {
    const [commit, type, ref, branch, symref] = line.split('\0')
    if (type !== 'commit' || symref !== '' || own.has(ref) || commit === head || commit === base) continue
    for (const { id, task } of held) wanted.push({ id, branch, file: task.file, spec: `${commit}:${task.file}` })
  }
  const objects = rangeObjects(root, wanted.map(({ spec }) => spec))
  return wanted.flatMap(({ id, branch, file, spec }) => {
    const object = objects.get(spec)
    return object?.type === 'blob' ? [{ id, branch, task: parseTask(file, object.data.toString('utf8')) }] : []
  })
}

/**
 * The ids check of a pull request: ids the head adds (not at the merge base) against the base's
 * tip and every other branch in the clone, except the pull request's own branch (own, from ciOwnRefs).
 */
function ciIdsCheck(root, config, context) {
  const { mergeBaseTasks, headTasks, baseTasks, base, head, own } = context
  const added = [...headTasks.values()].filter(({ task }) => !mergeBaseTasks.has(task.id)).map(({ task }) => ({ id: task.id, file: task.file }))
  const others = [{ branch: config.base, files: new Map([...baseTasks.values()].map(({ task }) => [task.id, task.file])) }]
  let branches = 0
  if (added.length > 0) {
    const scanned = branchTaskFiles({ root, dir: config.dir, exclude: ({ ref, commit }) => commit === head || commit === base || own.has(ref) })
    branches = scanned.length
    others.push(...scanned)
  }
  const problems = idCollisions(added, others, config)
  return { name: 'ids', ok: problems.length === 0, problems, counts: { added: added.length, branches: branches + 1 }, note: null }
}

/** The environment of the gates: this process's, without the token and GitHub's runner credentials. */
function ciGatesEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !CI_GATES_HIDDEN.test(name)))
}

/**
 * What a pull request's checkout holds: { ranOn, merged, problem, note }. It is the head, or the
 * head merged with the base, as the workflow and land prepare it: a commit that has both in its
 * history. Anything else is a problem, since the gates would judge other code. A head that lacks
 * the base's newest commits is tested as it is, and the note says so.
 */
function ciCheckout(root, base, head, baseName) {
  const ranOn = ciCommit(root, 'HEAD')
  const checkout = { ranOn, merged: false, problem: null, note: null }
  if (ranOn === head) {
    const behind = Number(ciGit(root, ['rev-list', '--count', `${head}..${base}`]))
    if (behind > 0) checkout.note = `${baseName} has ${behind} newer ${behind === 1 ? 'commit' : 'commits'}, and the merged result was not tested: merge ${baseName} into the branch, or run "npx resaledger update" for a workflow that does`
  } else if (ranOn !== null && ciIsAncestor(root, head, ranOn) && ciIsAncestor(root, base, ranOn)) {
    checkout.merged = true
    checkout.note = `the head merged with ${baseName} at ${ciShort(base)}`
  } else {
    checkout.problem = `the working tree is at ${ciShort(ranOn)}, not at the head ${ciShort(head)}`
  }
  return checkout
}

/** The gates that read the same on two commits, each with its own configuration's folder. */
function ciSameGates(root, config, one, other) {
  const keys = (commit) => gateKeys(root, { kind: 'commit', rev: commit }, allGates(config), ciTreeConfig(root, commit, config)).map(({ key }) => key)
  const [before, after] = [keys(one), keys(other)]
  return allGates(config).filter((gate, index) => before[index] === after[index])
}

/**
 * The gates check: every gate of the configuration on what the checkout holds. options:
 * - checkout: from ciCheckout, or { ranOn } for a commit that is checked out as it is;
 * - same: { commit, name }, a commit whose own check runs the gates: a gate that reads the same
 *   there does not run again, because this change cannot be what breaks it;
 * - results: a folder of results that only checks of the base branch write;
 * - local: this is a landing in a clone, whose kept results and turns count (verifyGates);
 * - fresh: with local, no kept result counts, as for the first lane of a landing in the mode max;
 * - before: { commit, results }, the base and its folder of results, to compare the numbers of tests with.
 * In the mode max no earlier result counts, so every gate runs. gates.fewer are the gates that ran fewer tests than on the base,
 * and gates.uncompared the commands whose number the base's is not known for.
 */
function ciGatesCheck(root, config, { checkout, same = null, results = null, local = false, fresh = false, before = null }) {
  const all = allGates(config)
  const result = { name: 'gates', ok: true, problems: [], counts: { gates: all.length }, note: checkout.note ?? null }
  const gates = { mode: 'none', ranOn: null, passed: [], kept: [], failure: null, fewer: [], uncompared: [] }
  if (all.length === 0) return { check: { ...result, skipped: true, note: 'no gates are configured' }, gates }
  const refuse = (message) => {
    result.ok = false
    result.problems.push({ file: '', line: 0, message })
  }

  gates.mode = 'run'
  gates.ranOn = checkout.ranOn
  if (checkout.problem) {
    result.note = checkout.problem
    refuse(`the gates did not run: ${checkout.problem}, so they would judge other code. Check out the head before running ci`)
    return { check: result, gates }
  }
  // Read before the gates run the change's own code, and only the numbers: they can fail a change, never let one through.
  const numbers = new Map()
  if (before?.results) {
    const keys = gateKeys(root, { kind: 'commit', rev: before.commit }, all, ciTreeConfig(root, before.commit, config))
    for (const { gate, key } of keys) numbers.set(gate.run, readResult(before.results, key)?.tests ?? null)
  }
  let outcome
  if (local) {
    outcome = verifyGates(root, config, all, { env: ciGatesEnv(process.env), force: fresh })
    if (outcome.ok) {
      gates.fewer = gatesFewerTests(root, config, all)
      gates.uncompared = gatesUncompared(root, config, all)
    }
    if (outcome.problem !== null) refuse(`the gates did not run: ${outcome.problem}`)
    gates.kept = outcome.kept.map(({ run }) => ({ command: run, why: 'passed on the same content' }))
  } else {
    const keep = (gate, why) => gates.kept.push({ command: gate.run, why })
    const max = config.mode === 'max'
    const unchanged = same === null || max ? [] : ciSameGates(root, config, same.commit, gates.ranOn)
    const keys = results === null ? new Map() : new Map(gateKeys(root, { kind: 'commit', rev: gates.ranOn }, all, config).map(({ gate, key }) => [gate, key]))
    const todo = all.filter((gate) => {
      if (unchanged.includes(gate)) keep(gate, `reads the same as ${same.name} at ${ciShort(same.commit)}, which its own check tests`)
      else if (!max && keys.has(gate) && readResult(results, keys.get(gate)) !== null) keep(gate, 'passed on the same content')
      else return true
      return false
    })
    outcome = runGates(todo, {
      root,
      env: ciGatesEnv(process.env),
      onPass: ({ command, seconds, tests, gate }) => {
        if (keys.has(gate)) keepResult(results, keys.get(gate), { run: command, commit: gates.ranOn, seconds, tests })
        return null
      }
    })
  }
  gates.passed = outcome.passed
  for (const { command, tests } of local ? [] : gates.passed) {
    const was = numbers.get(command) ?? null
    if (was === null && tests) gates.uncompared.push(command)
    if (was !== null && (!tests || tests.passed < was.passed)) gates.fewer.push({ command, tests: tests?.passed ?? null, before: was.passed })
  }
  if (outcome.failure) {
    const { command, status } = outcome.failure
    gates.failure = { command, status }
    refuse(`the gate "${command}" failed with ${status} on ${ciShort(gates.ranOn)}. Fix the code; a gate is never weakened to make it pass`)
  }
  return { check: result, gates }
}

/**
 * The newest commit of a pull request's base in the clone: the event names the base as it was
 * when the event happened, and the branch may have moved since.
 */
function ciBaseTip(root, options) {
  if (options.source !== 'github' || !options.baseRef) return options.base
  const tip = ciCommit(root, `refs/remotes/origin/${options.baseRef}`)
  return tip !== null && ciCommit(root, options.base) !== null && ciIsAncestor(root, options.base, tip) ? tip : options.base
}

/** The checks of a pull request, in order, and its result. */
function ciPullRequest(root, options) {
  const [base, head] = ciRequireHistory(root, [ciBaseTip(root, options), options.head])
  const mergeBase = ciMergeBase(root, base, head)
  const rules = ciRules(root, { commit: base, from: 'base' }, { commit: head, from: 'head' })
  const { config } = rules
  const { lane } = options
  // Each tree is read with its own folder, and tasks are compared by id, so a move of dir is judged.
  const configAt = (commit) => ciTreeConfig(root, commit, config)
  const tasksAt = (commit) => taskRecordsById(treeReader({ kind: 'commit', rev: commit, root }), configAt(commit).dir)
  const mergeBaseTasks = tasksAt(mergeBase)
  const headTasks = tasksAt(head)
  const baseTasks = base === mergeBase ? mergeBaseTasks : tasksAt(base)

  const checkout = ciCheckout(root, base, head, options.baseRef ?? config.base)
  const checks = [ciRecordsCheck(root, head, configAt(head))]
  if (checkout.merged) {
    // Two lanes whose records are each valid can still clash, such as over one new id.
    const known = new Set(checks[0].problems.map(({ file, message }) => `${file} ${message}`))
    const more = ciRecordsCheck(root, checkout.ranOn, configAt(checkout.ranOn)).problems.filter(({ file, message }) => !known.has(`${file} ${message}`))
    checks[0].problems.push(...more)
    checks[0].ok = checks[0].problems.length === 0
  }
  checks.push(ciCommitsCheck(root, mergeBase, head, config, lane, { skipGitHubMerges: false, released: options.released ?? releasedTable(), note: null }))

  // A release pull request: the head is the base branch itself (develop → main). Every task change in it came
  // through a lane's own pull request into the base and was judged there, so the lanes that hold those tasks
  // are not this pull request's lane. Judging them again would fail every release that carries a task still
  // in doing on its lane.
  // The head ref name alone is not enough: a fork may name its branch after the base. It must be a branch of
  // this repository, and its head must be in the history of this repository's own base branch.
  const baseTip = ciCommit(root, `refs/remotes/origin/${config.base}`) ?? ciCommit(root, `refs/heads/${config.base}`)
  const release =
    typeof lane === 'string' && lane === config.base && !options.fork && baseTip !== null && ciIsAncestor(root, head, baseTip)
  const ownership = release
    ? []
    : ownershipProblems({
        before: mergeBaseTasks,
        after: headTasks,
        lane,
        config,
        holders: [baseTasks],
        accepted: [baseTasks],
        baseName: config.base
      })
  // A task that names another lane and changes here must be that lane's copy (a stacked branch).
  if (!release) {
    const reported = new Set(ownership.map(({ file }) => file))
    const foreign = foreignLaneTasks({ before: mergeBaseTasks, after: headTasks, lane, accepted: [baseTasks] }).filter(({ task }) => !reported.has(task.file))
    ownership.push(...laneCopyProblems(foreign, ciLaneCopies(root, foreign), config))
  }
  // A task this lane holds that another open branch holds under another lane: a double claim.
  const own = ciOwnRefs(root, lane, options.fork)
  const held = lane ? heldTasks(headTasks, lane) : []
  ownership.push(...doubleClaimProblems(held, ciOpenCopies(root, held, { base, head, own }), lane, config))
  ownership.push(...ciRemovedRecords(root, mergeBase, head, configAt(mergeBase).dir, configAt(head).dir))
  const changed = [...headTasks].filter(([id, { text }]) => mergeBaseTasks.get(id)?.text !== text).length
  checks.push({ name: 'ownership', ok: ownership.length === 0, problems: ownership, counts: { changed }, note: null })
  checks.push(ciIdsCheck(root, config, { mergeBaseTasks, headTasks, baseTasks, base, head, own }))

  const moved = ciMovedTasks(mergeBaseTasks, headTasks)
  checks.push({ name: 'moved', ok: true, problems: [], counts: { moved: moved.length }, note: null })

  // On GitHub, the push to the base runs the gates there, so a gate this change does not touch
  // rests. No push runs them on any other branch, so a pull request into one runs them all.
  const same = options.source === 'github' && !rules.adds && options.baseRef === config.base ? { commit: base, name: config.base } : null
  const { check, gates } = ciGatesCheck(root, configAt(head), { checkout, same, local: options.local, fresh: options.fresh, before: { commit: base, results: options.results ?? null } })
  checks.push(check)

  // The mode max also asks for tests: a changed test file, and no fewer tests than on the base.
  const max = config.mode === 'max' && !rules.adds && !release
  if (max) {
    const problem = testChangeProblem(root, configAt(head), { from: mergeBase, to: head, tasks: [...headTasks.values()].map(({ task }) => task), released: options.released ?? releasedTable() })
    checks.push({ name: 'tests', ok: problem === null, problems: problem === null ? [] : [problem], counts: {}, note: gates.uncompared.length === 0 ? null : `not compared with ${config.base}, whose number of tests is not known here: ${gates.uncompared.join(', ')}` })
  }
  const more = max ? gates.fewer.map(({ command, tests, before }) => ({ id: 'tests', what: `${JSON.stringify(command)} ${tests === null ? 'no longer says how many tests ran' : `ran ${tests} tests`}, and ${config.base} has ${before}` })) : []

  // The pull request's own changes start at the merge base; a merge base from before the base
  // added ResaLedger has no configuration, so the base stands in for it.
  const mergeBaseConfig = loadConfig(treeReader({ kind: 'commit', rev: mergeBase, root })).config
  const from = mergeBaseConfig ? mergeBase : base
  const enforcement = enforcementCheck(root, { from, mergeBase, head, adds: rules.adds, more, released: options.released ?? releasedTable() })
  checks.push(enforcement.check)
  return { base, mergeBase, rules, checks, moved, gates, enforcement: enforcement.changes }
}

/**
 * Why a push is not checked, or null. With --only-base-pushes, as the workflow runs it, only a
 * push to the base branch or a protected branch is checked; a lane's commits are checked in
 * its pull request.
 */
function ciSkippedPush(options, config) {
  if (!options.onlyBasePushes || !options.ref) return null
  const branches = [config.base, ...config.protected]
  const branch = options.ref.replace(/^refs\/heads\//, '')
  if (options.ref.startsWith('refs/heads/') && branches.includes(branch)) return null
  return `a push to ${options.ref}, which is not the base branch or a protected branch (--only-base-pushes); its commits are checked in their pull request`
}

/** The checks of a push, in order, and its result. */
function ciPush(root, options) {
  const newBranch = options.before === null || CI_ZERO.test(options.before)
  const [after] = ciRequireHistory(root, [options.after])
  let before = null
  let from = null
  if (!newBranch) {
    before = ciRequireHistory(root, [options.before])[0]
    // A forced push: only the commits that are new since the common history are checked.
    from = ciIsAncestor(root, before, after) ? before : ciMergeBase(root, before, after)
  }
  const rules = ciRules(root, { commit: before, from: 'before' }, { commit: after, from: 'after' })
  const { config } = rules
  const skipped = ciSkippedPush(options, config)
  if (skipped) return { from: null, rules, checks: [], moved: [], gates: null, enforcement: null, skipped }
  const checks = [ciRecordsCheck(root, after, ciTreeConfig(root, after, config))]
  const note = newBranch ? 'a new branch: its commits are checked in their pull request' : null
  checks.push(ciCommitsCheck(root, from, after, config, null, { skipGitHubMerges: true, released: options.released ?? releasedTable(), note }))
  const tasksAt = (commit) => taskRecordsById(treeReader({ kind: 'commit', rev: commit, root }), ciTreeConfig(root, commit, config).dir)
  const moved = from === null ? [] : ciMovedTasks(tasksAt(from), tasksAt(after))
  checks.push({ name: 'moved', ok: true, problems: [], counts: { moved: moved.length }, note: null })
  // What reached the base is tested there, by its own configuration: two pull requests that each
  // passed can break each other. The merge queue's branch holds exactly what the base becomes.
  const queued = options.event === 'merge_group'
  // --base and --head name no branch; without --lane they are for a push to the base.
  const onBase = options.source === 'flags' || options.ref === `refs/heads/${config.base}`
  if (!queued && !onBase) return { from, rules, checks, moved, gates: null, enforcement: null }
  const own = loadConfig(treeReader({ kind: 'commit', rev: after, root })).config ?? config
  const ranOn = ciCommit(root, 'HEAD')
  const problem = ranOn === after ? null : `the working tree is at ${ciShort(ranOn)}, not at the head ${ciShort(after)}`
  const same = queued && before !== null && !rules.adds ? { commit: before, name: 'the commit before it' } : null
  const { check, gates } = ciGatesCheck(root, own, { checkout: { ranOn, problem }, same, results: queued ? null : options.results ?? null })
  checks.push(check)
  return { from, rules, checks, moved, gates, enforcement: null }
}

/**
 * The released table of ci --release: this guard's own table with the unpacked package's added,
 * so that an update of the guard to that release passes without a decision. { version, table }.
 */
function ciRelease(folder) {
  try {
    const { version, table } = packageReleased(folder)
    return { version, table: mergeReleased(releasedTable(), table) }
  } catch (error) {
    throw new CiError(`--release: ${error.message}`)
  }
}

/**
 * The CI check as data. options is { event, source, base, baseRef, head, lane, fork, number, local }
 * for a pull request or { event: 'push' | 'merge_group', source, before, after, ref, results } for a
 * push or a merge queue's group, plus an optional root, release (an unpacked package's folder) and
 * onlyBasePushes.
 *
 * Returns { event, source, base, head, lane, fork, ref, mergeBase, from, rules, checks, moved,
 * gates, enforcement, release, skipped, ok }:
 * - rules: { from: 'base' | 'head' | 'before' | 'after', commit, adds } (adds: the change adds
 *   ResaLedger and is judged by its own rules);
 * - checks: [{ name, ok, skipped?, problems, counts, note }] in the order they ran: records,
 *   commits, ownership, ids, moved, gates, enforcement for a pull request; records, commits,
 *   moved for a push, and gates for a push to the base or a merge queue's group;
 * - moved: [{ id, title, file, from, to, evidence }];
 * - gates: { mode: 'run' | 'none', ranOn, passed: [{ command, seconds, tests }], kept: [{ command, why }],
 *   failure }, or null for a push to another branch;
 * - enforcement: for a pull request, the changes to enforcement from the merge base to the head,
 *   [{ id, kind: 'listed' | 'weakening', file, what, decidedBy: { file, by } | null }]; empty
 *   when nothing changed or when the change adds ResaLedger; null for a push;
 * - release: { version, folder } when options.release names an unpacked package, else null;
 * - skipped: why a push is not checked (options.onlyBasePushes), else null; then checks is empty.
 * Throws a CiError when the check cannot run, such as for a missing commit.
 */
export function ciResult(options) {
  let root = options.root
  if (!root) {
    try {
      root = repositoryRoot()
    } catch {
      throw new CiError('not inside a git repository')
    }
  }
  const pullRequest = options.event === 'pull_request'
  const release = options.release ? ciRelease(options.release) : null
  const outcome = pullRequest ? ciPullRequest(root, { ...options, released: release?.table }) : ciPush(root, { ...options, released: release?.table })
  return {
    event: options.event,
    source: options.source ?? 'flags',
    base: pullRequest ? outcome.base : null,
    head: pullRequest ? ciCommit(root, options.head) : ciCommit(root, options.after),
    lane: pullRequest ? options.lane : null,
    fork: pullRequest ? Boolean(options.fork) : false,
    ref: options.ref ?? null,
    before: pullRequest ? null : options.before,
    mergeBase: outcome.mergeBase ?? null,
    from: outcome.from ?? null,
    rules: { from: outcome.rules.from, commit: outcome.rules.commit, adds: outcome.rules.adds },
    checks: outcome.checks,
    moved: outcome.moved,
    gates: outcome.gates,
    enforcement: outcome.enforcement,
    release: release ? { version: release.version, folder: options.release } : null,
    skipped: outcome.skipped ?? null,
    ok: outcome.checks.every((check) => check.ok)
  }
}

const CI_USAGE = 'use --base <rev> --head <rev> [--lane <branch>], --release <folder>, --only-base-pushes, --local and --fresh'

/** The flags of ci: { base, head, lane, release, onlyBasePushes }; throws on an unknown one. */
function ciFlags(args) {
  const flags = { onlyBasePushes: false, local: false, fresh: false }
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--only-base-pushes') {
      flags.onlyBasePushes = true
      continue
    }
    if (arg === '--local') {
      flags.local = true
      continue
    }
    if (arg === '--fresh') {
      flags.fresh = true
      continue
    }
    if (!['--base', '--head', '--lane', '--release'].includes(arg)) throw new CiError(`unknown option "${arg}" for ci; ${CI_USAGE}`)
    const value = args[index + 1]
    if (!value || value.startsWith('--')) throw new CiError(`${arg} needs a value`)
    flags[arg.slice(2)] = value
    index += 1
  }
  return flags
}

/**
 * The options of ci from its arguments, or from the GitHub event when --base and --head are not
 * given. --base and --head with --lane check a pull request from that lane; without --lane, they
 * check a push of the commits from --base to --head. --release and --only-base-pushes apply to both.
 */
export function ciOptions(args, env = process.env) {
  const { base, head, lane, release = null, onlyBasePushes, local, fresh } = ciFlags(args)
  // The folder with the results of the base branch's own checks, which the workflow brings back.
  const extra = { release, onlyBasePushes, results: env.RESALEDGER_RESULTS || null }
  if (local && !(base && head && lane)) throw new CiError('--local is for the check of a landing: it needs --base, --head and --lane')
  if (fresh && !local) throw new CiError('--fresh is for the check of a landing: it needs --local')
  if (base || head || lane) {
    if (!base || !head) throw new CiError('ci needs both --base <rev> and --head <rev>, and --lane <branch> for a pull request')
    if (lane) return { event: 'pull_request', source: 'flags', base, head, lane, fork: false, number: null, local, fresh, ...extra }
    return { event: 'push', source: 'flags', before: base, after: head, ref: null, ...extra }
  }

  const name = env.GITHUB_EVENT_NAME
  const path = env.GITHUB_EVENT_PATH
  if (!name || !path) throw new CiError('no CI event found: run ci in GitHub Actions, or pass --base <rev> --head <rev> [--lane <branch>]')
  let payload
  try {
    payload = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new CiError(`cannot read the event file GITHUB_EVENT_PATH: ${error.message}`)
  }
  if (name === 'pull_request_target') {
    throw new CiError(
      'the pull_request_target event runs with a write token and the repository\'s secrets, which the gates would expose to the pull request\'s code, so ci refuses it. Run ci on pull_request (ResaLedger spec, section 10: CI)'
    )
  }
  if (name === 'pull_request') {
    const pr = payload.pull_request
    if (!pr?.base?.sha || !pr?.head?.sha || !pr?.head?.ref) throw new CiError(`the ${name} event has no pull_request.base.sha, head.sha and head.ref`)
    const baseRepo = pr.base.repo?.full_name ?? null
    const headRepo = pr.head.repo?.full_name ?? null
    const number = Number.isInteger(pr.number) ? pr.number : null
    return { event: 'pull_request', source: 'github', base: pr.base.sha, baseRef: pr.base.ref ?? null, head: pr.head.sha, lane: pr.head.ref, fork: headRepo === null || headRepo !== baseRepo, number, ...extra }
  }
  if (name === 'merge_group') {
    const group = payload.merge_group
    if (!group?.base_sha || !group?.head_sha) throw new CiError('the merge_group event has no merge_group.base_sha and head_sha')
    return { event: 'merge_group', source: 'github', before: group.base_sha, after: group.head_sha, ref: group.base_ref ?? null, ...extra }
  }
  if (name === 'push') {
    if (!payload.after) throw new CiError('the push event has no "after" commit')
    return { event: 'push', source: 'github', before: payload.before ?? null, after: payload.after, ref: payload.ref ?? null, ...extra }
  }
  throw new CiError(`the ${name} event is not one ci checks; run it on pull_request, merge_group and push, or pass --base <rev> --head <rev> [--lane <branch>]`)
}

/**
 * ci [--base <rev> --head <rev> [--lane <branch>]] [--release <folder>] [--only-base-pushes] [--local [--fresh]]:
 * runs the CI check and prints it; writes the job summary when GITHUB_STEP_SUMMARY is set, also
 * when the check fails or cannot run; comments on the pull request when it can; exits 1 when a
 * check fails.
 */
export async function ciCommand(args, env = process.env) {
  let options
  let result
  try {
    options = ciOptions(args, env)
    result = ciResult(options)
  } catch (error) {
    // Any error, such as a commit the range reader refuses, is a check that could not run: it
    // gets the summary and exit 1, never a stack trace.
    writeSummary(env, ciErrorMarkdown(error.message))
    fail(error.message)
  }
  result.host = await ciHost(env, options, result)
  console.log(ciText(result))
  const markdown = ciMarkdown(result)
  writeSummary(env, markdown)
  await ciComment(env, options, markdown)
  if (!result.ok) process.exit(1)
}
