// The quality gates (spec 5.7): running their commands on the committed code, and keeping a
// result for each gate by what it reads.
import { spawnSync } from 'node:child_process'
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from './config.mjs'
import { allGates, gateKeys, gateReaders } from './inputs.mjs'
import { beatLane, leaseFolder } from './lease.mjs'
import { countTests, dropResult, keepResult, lastSeconds, readResult, sharedFolder } from './results.mjs'
import { gatePrefix, takeTurn, TURN_VARIABLE, turnText } from './turns.mjs'
import { fail, plural, repositoryRoot } from './util.mjs'
import { isCode, treeReader } from './workspace.mjs'

const GATES_OUTPUT_LINES = 80
const GATES_SHOWN_PATHS = 5
// How long a gate run says it takes when it has not run here before, in seconds.
const GATES_UNKNOWN_SECONDS = 30 * 60

/** A command as the shell runs it, with a personal prefix in front of the whole of it. */
function gatesCommandLine(run, prefix) {
  if (!prefix) return run
  return process.platform === 'win32' ? `${prefix} ${run}` : `${prefix} sh -c '${run.replaceAll("'", "'\\''")}'`
}

/**
 * Runs each gate through the shell (sh, or cmd.exe on Windows) from the repository root, in
 * order, and stops at the first failure. A pass prints one line; a failure prints the last 80
 * lines of the command's combined output. A run whose test runner reports no tests at all fails:
 * it proves nothing. options.env, when given, is the commands' whole environment, and
 * options.prefix goes in front of each command. options.onPass, called after each pass with the
 * gate's { command, seconds, tests, gate }, may return a reason to stop. Never exits: returns
 * { passed: [{ command, seconds, tests, gate }], failure: { command, status, output, gate } | null }.
 */
export function runGates(gates, options = {}) {
  const root = options.root ?? repositoryRoot()
  const passed = []
  for (const gate of gates) {
    const command = gate.run
    const started = Date.now()
    // stdout and stderr share one file, so the output keeps the order the command wrote it in.
    const folder = mkdtempSync(join(tmpdir(), 'resaledger-gate-'))
    const file = join(folder, 'output')
    let result
    let output
    try {
      const descriptor = openSync(file, 'w')
      try {
        result = spawnSync(gatesCommandLine(command, options.prefix), {
          cwd: root,
          env: { ...(options.env ?? process.env), [TURN_VARIABLE]: '1' },
          shell: true,
          stdio: ['ignore', descriptor, descriptor],
          windowsHide: true
        })
      } finally {
        closeSync(descriptor)
      }
      output = readFileSync(file, 'utf8')
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
    const seconds = Math.round((Date.now() - started) / 100) / 10
    if (result.error || result.status !== 0) {
      if (result.error) output += `${output === '' || output.endsWith('\n') ? '' : '\n'}${result.error.message}\n`
      const status = result.status ?? result.signal ?? 1
      const lines = output.replace(/\s+$/, '').split(/\r?\n/)
      if (lines.length > GATES_OUTPUT_LINES) console.error(`… ${lines.length - GATES_OUTPUT_LINES} lines above`)
      if (output.trim() !== '') console.error(lines.slice(-GATES_OUTPUT_LINES).join('\n'))
      console.error(`✖ ${command} exited with ${status}`)
      return { passed, failure: { command, status, output, gate } }
    }
    const tests = countTests(output)
    if (tests !== null && tests.total === 0) {
      console.error(`✖ ${command} passed without running a test, which proves nothing. Point it at the tests, or take it out of the gates`)
      return { passed, failure: { command, status: 'no tests', output, gate } }
    }
    const pass = { command, seconds, tests, gate }
    const stop = options.onPass?.(pass) ?? null
    if (stop !== null) {
      console.error(`✖ ${stop}`)
      return { passed, failure: { command, status: 'not kept', output, gate } }
    }
    console.log(`✔ ${command} (${seconds} s${tests === null ? '' : `, ${plural(tests.passed, 'test')}`}${options.note?.(pass) ?? ''})`)
    passed.push(pass)
  }
  return { passed, failure: null }
}

/** The gates verify runs on a branch: the commit and verify gates, on the base branch and in the mode max the land gates too, and on the base branch in the mode max the max gates. */
export function gatesFor(config, branch) {
  if (branch === config.base) return allGates(config)
  return [...config.gates.commit, ...config.gates.verify, ...(config.mode === 'max' ? config.gates.land : [])]
}

/** The gates that must have passed on a branch for finish and handoff: none on a lane in the mode light, where they run when it lands. */
export function requiredGates(config, branch) {
  return config.mode === 'light' && branch !== config.base ? [] : gatesFor(config, branch)
}

/** The branch the working tree is on, or null. */
function gatesBranch(root) {
  const result = spawnSync('git', ['symbolic-ref', '-q', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' })
  return result.status === 0 ? result.stdout.trim() : null
}

/** The configuration from the working tree of the repository, or a refusal. */
function gatesLoadConfig(root) {
  const { config, problems } = loadConfig(treeReader({ kind: 'worktree', root }))
  if (!config) {
    for (const { file, line, message } of problems) console.error(`✖ ${file}${line ? `:${line}` : ''}: ${message}`)
    process.exit(1)
  }
  return config
}

/** The given gates with their results in this clone for a commit, or for the index with rev null, as [{ gate, key, result }]; result null when it has none. */
export function gateResults(root, rev, config, gates) {
  const folder = sharedFolder(root, 'results')
  return gateKeys(root, gatesSource(rev), gates, config).map(({ gate, key }) => ({ gate, key, result: readResult(folder, key) }))
}

/** Whether every one of the given gates has passed in this clone on what a commit holds. */
export function gatesPassed(root, rev, config, gates) {
  return gateResults(root, rev, config, gates).every(({ result }) => result !== null)
}

/** What a run reads, as treeEntries takes it: a commit, or the index with rev null. */
function gatesSource(rev) {
  return rev === null ? { kind: 'index' } : { kind: 'commit', rev }
}

/** The paths a gate reads that have staged, unstaged or untracked changes, in git's order; with staged, only those the index does not hold. */
function gatesUncommitted(root, reads, staged) {
  // Not util's git(): its trim would cut the leading space of the first status code.
  const result = spawnSync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  if (result.error) throw result.error
  if (result.status !== 0) fail(`git status failed: ${result.stderr.trim()}`)
  const records = result.stdout.split('\0')
  const paths = []
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]
    if (record.length < 4) continue
    const state = record.slice(0, 2)
    if (!staged || state[1] !== ' ') paths.push(record.slice(3))
    // A rename or copy in the index is followed by its original path, which changed too.
    if (state[0] === 'R' || state[0] === 'C') {
      index += 1
      if (records[index] && !staged) paths.push(records[index])
    }
  }
  return [...new Set(paths)].filter(reads)
}

/**
 * The tracked paths a gate reads whose working-tree changes git hides: marked skip-worktree (tag S in
 * `git ls-files -v`) or assume-unchanged (a lowercase tag). git status shows no change for them,
 * so the gates could run on other content than the commit's.
 */
function gatesHidden(root, reads) {
  const result = spawnSync('git', ['ls-files', '-v', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  if (result.error) throw result.error
  if (result.status !== 0) fail(`git ls-files failed: ${result.stderr.trim()}`)
  const paths = []
  for (const record of result.stdout.split('\0')) {
    if (record.length < 3) continue
    const tag = record[0]
    if ((tag === 'S' || (tag >= 'a' && tag <= 'z')) && reads(record.slice(2))) paths.push(record.slice(2))
  }
  return [...new Set(paths)]
}

/** The first five paths, and how many more there are. */
function gatesShown(paths) {
  const shown = paths.slice(0, GATES_SHOWN_PATHS).join(', ')
  return paths.length > GATES_SHOWN_PATHS ? `${shown} and ${paths.length - GATES_SHOWN_PATHS} more` : shown
}

/** Why the working tree is not what a commit holds, or the index with staged, in what the gates read; or null. */
export function gatesTreeProblem(root, config, { staged = false } = {}) {
  const gates = allGates(config)
  const readers = gateReaders(config)
  const reads = (path) => isCode(path, config) || gates.some((gate) => readers(path, gate))
  const what = (paths) => (paths.every((path) => isCode(path, config)) ? 'code' : 'files the gates read')
  const uncommitted = gatesUncommitted(root, reads, staged)
  if (uncommitted.length > 0 && staged) {
    return `${what(uncommitted)} not staged: ${gatesShown(uncommitted)}. Stage them with git add, or put them away: the gates run on what the commit will hold`
  }
  if (uncommitted.length > 0) {
    return `uncommitted ${what(uncommitted)}: ${gatesShown(uncommitted)}. Commit it first: the gates run on what is committed, and every worktree of this clone shares their results`
  }
  const hidden = gatesHidden(root, reads)
  if (hidden.length > 0) {
    return `git hides working-tree changes to ${what(hidden)}: ${gatesShown(hidden)} ${hidden.length === 1 ? 'is' : 'are'} marked skip-worktree or assume-unchanged, so the gates could run on other content than the commit's. Undo it with "git update-index --no-skip-worktree --no-assume-unchanged <path>" (or "git sparse-checkout disable" in a sparse checkout), commit any change it reveals, and run verify again`
  }
  return null
}

/** The results on the base branch, by command, to compare the numbers of tests with; empty when there are none. */
function gatesBaseTests(root, config, gates) {
  const tests = new Map()
  for (const rev of [`refs/heads/${config.base}`, `refs/remotes/origin/${config.base}`]) {
    try {
      for (const { gate, result } of gateResults(root, rev, config, gates)) if (result?.tests && !tests.has(gate.run)) tests.set(gate.run, result.tests)
    } catch {
      // There is no such branch here.
    }
  }
  return tests
}

/**
 * The gates that ran fewer tests on what HEAD holds than on the base, as [{ command, tests, before }],
 * from the results in this clone. tests is null when the gate no longer says how many ran, which
 * counts as fewer: a changed reporter would otherwise hide it. Without a number on the base nothing is compared.
 */
export function gatesFewerTests(root, config, gates) {
  const base = gatesBaseTests(root, config, gates)
  return gateResults(root, 'HEAD', config, gates)
    .filter(({ gate, result }) => result && base.has(gate.run) && (!result.tests || result.tests.passed < base.get(gate.run).passed))
    .map(({ gate, result }) => ({ command: gate.run, tests: result.tests?.passed ?? null, before: base.get(gate.run).passed }))
}

/** The commands of the gates that say how many tests ran on what HEAD holds, while no number of the base is known here. */
export function gatesUncompared(root, config, gates) {
  const base = gatesBaseTests(root, config, gates)
  return gateResults(root, 'HEAD', config, gates)
    .filter(({ gate, result }) => result?.tests && !base.has(gate.run))
    .map(({ gate }) => gate.run)
}

/**
 * Runs those of the given gates that have no result yet for what HEAD holds, or all of them with
 * force, and keeps each pass; a gate that fails loses its earlier result. A pass counts only when
 * the files the gates read are the committed ones both before and after it. With staged, the gates
 * run on what the index holds, which the next commit will. Waits for a turn on this machine first. Returns { ok, problem, passed, failure, kept }: problem is a refusal from
 * before any run, passed and failure are runGates', kept the gates whose earlier result still holds.
 */
export function verifyGates(root, config, gates, { force = false, env, staged = false } = {}) {
  const refused = gatesTreeProblem(root, config, { staged })
  if (refused !== null) return { ok: false, problem: refused, passed: [], failure: null, kept: [] }
  const folder = sharedFolder(root, 'results')
  const rev = staged ? null : 'HEAD'
  const missing = () => gateResults(root, rev, config, gates).filter(({ result }) => force || result === null)
  if (missing().length === 0) return { ok: true, problem: null, passed: [], failure: null, kept: gates }

  // The run is a sign of life of its lane, so that nobody takes its tasks meanwhile.
  const lane = gatesBranch(root)
  const beats = leaseFolder(root)
  const release = takeTurn(root, (turn) => console.log(`… waiting: gates are running in ${turnText(turn)}`), () => beatLane(beats, lane))
  try {
    // Another worktree may have run the same gates on the same content meanwhile.
    const todo = missing()
    const commit = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim()
    const keys = new Map(todo.map(({ gate, key }) => [gate, key]))
    const expected = todo.map(({ gate }) => lastSeconds(folder, gate.run))
    const total = expected.every((seconds) => seconds !== null) ? Math.round(expected.reduce((sum, seconds) => sum + seconds, 0)) : null
    const prefix = gatePrefix(root)
    if (prefix !== null) console.log(`… each gate runs behind "${prefix}" (git config resaledger.gatePrefix)`)
    if (todo.length > 0 && total !== null && total >= 5) console.log(`… running ${plural(todo.length, 'gate')}, about ${total} s when last run`)
    if (todo.length > 0) beatLane(beats, lane, Date.now() + (total ?? GATES_UNKNOWN_SECONDS) * 1000)
    const base = gatesBaseTests(root, config, gates)
    const { passed, failure } = runGates(todo.map(({ gate }) => gate), {
      root,
      env,
      prefix,
      note: ({ command, tests }) => {
        const before = base.get(command)
        return tests !== null && before && before.passed !== tests.passed ? `, ${config.base} had ${before.passed}` : ''
      },
      onPass: ({ command, seconds, tests, gate }) => {
        const changed = gatesTreeProblem(root, config, { staged })
        const [now] = gateKeys(root, gatesSource(rev), [gate], config)
        if (changed !== null || now.key !== keys.get(gate)) {
          return `${command} passed, but what it reads changed while it ran, so the result is not kept${changed === null ? '. Run verify again' : `: ${changed}`}`
        }
        keepResult(folder, keys.get(gate), { run: command, commit: staged ? null : commit, seconds, tests, prefix })
        return null
      }
    })
    if (failure !== null) dropResult(folder, keys.get(failure.gate))
    const fewer = passed.filter(({ command, tests }) => tests !== null && base.has(command) && tests.passed < base.get(command).passed)
    for (const { command, tests } of fewer) console.log(`! ${command} ran ${plural(tests.passed, 'test')}, fewer than the ${base.get(command).passed} on ${config.base}. If tests were removed on purpose, say so in the task`)
    return { ok: failure === null, problem: null, passed, failure, kept: gates.filter((gate) => !keys.has(gate)) }
  } finally {
    beatLane(beats, lane, null)
    release()
  }
}

/**
 * verify [--force] [--mode max]: runs the gates that have no result yet on the committed code; --force
 * runs them all, and --mode max every gate the project has, gates.max too, as the mode max does before the base.
 */
export function verifyCommand(args = []) {
  let force = false
  let max = false
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--force') force = true
    else if (args[index] === '--mode') {
      if (args[index + 1] !== 'max') fail('--mode takes "max", which runs every gate; the project\'s own mode is the key "mode" in .resaledger.json')
      max = true
      force = true
      index += 1
    } else fail(`unknown option "${args[index]}" for verify; use --force or --mode max`)
  }
  let root
  try {
    root = repositoryRoot()
  } catch {
    fail('not inside a git repository')
  }
  const own = gatesLoadConfig(root)
  const config = max ? { ...own, mode: 'max' } : own
  const gates = max ? allGates(config) : gatesFor(config, gatesBranch(root))
  if (gates.length === 0) {
    const land = config.gates.land.length > 0 ? ` on this branch; the land gates run when it lands on ${config.base}` : ''
    console.log(land === '' ? 'No gates are configured in .resaledger.json, so there is nothing to verify.' : `There is nothing to verify${land}.`)
    return
  }
  if (spawnSync('git', ['rev-parse', '--verify', '-q', 'HEAD'], { cwd: root }).status !== 0) fail('there is no commit to verify yet; commit the code first')

  let outcome
  try {
    outcome = verifyGates(root, config, gates, { force })
  } catch (error) {
    fail(error.message)
  }
  if (outcome.problem !== null) fail(outcome.problem)
  if (!outcome.ok) {
    console.error('✖ not verified. Fix the code; a gate is never weakened to make it pass')
    process.exit(1)
  }
  if (outcome.passed.length === 0) {
    console.log('✔ already verified: every gate has passed on what it reads. Run "verify --force" to run the gates again.')
    return
  }
  for (const gate of outcome.kept) console.log(`✔ ${gate.run} (nothing it reads has changed since it passed)`)
  console.log(`✔ verified: ${gates.length === 1 ? 'the gate' : `all ${gates.length} gates`} passed on this code. There is nothing to commit.`)
}

/** gates: lists the commit gates, the verify gates and the land gates. */
export function gatesCommand() {
  let root
  try {
    root = repositoryRoot()
  } catch {
    fail('not inside a git repository')
  }
  const config = gatesLoadConfig(root)
  const print = (title, gates) => {
    console.log(title)
    if (gates.length === 0) console.log('  none')
    for (const { run, inputs } of gates) console.log(`  ${run}${inputs === null ? '' : `  (reads ${inputs.join(', ')})`}`)
  }
  print('Commit gates (pre-commit runs them on every commit that changes what they read):', config.gates.commit)
  print('Verify gates ("verify" runs them after the commit gates):', config.gates.verify)
  print(`Land gates (CI and "land" run them on the merged result, and "verify" on ${config.base}):`, config.gates.land)
  if (config.gates.max.length > 0) print(config.mode === 'max' ? `Max gates (CI, "land" and "verify" on ${config.base} run them last):` : 'Max gates (only "verify --mode max" runs them in this project):', config.gates.max)
  if (config.mode === 'light') console.log(`\nThe mode is light: on a lane, "verify" runs gates only when you ask, and all of them run before ${config.base}.`)
}
