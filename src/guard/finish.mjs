// finish (spec 6.8): sets a task done and writes what the gates showed as its evidence, so that
// nobody copies a command's result by hand. It runs the gates that have no result yet, exactly as
// verify does. Evidence that is there already stays: a check made by eye is still written by hand.
// Staged work is tested as the next commit will hold it, so that one commit has the work and its closed task.
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { claimSetField } from './claim.mjs'
import { loadConfig } from './config.mjs'
import { gateResults, gatesFor, gatesTreeProblem, requiredGates, verifyGates } from './gates.mjs'
import { currentLane, laneTasks } from './lanes.mjs'
import { isEmptyValue } from './markdown.mjs'
import { writeWhole } from './results.mjs'
import { parseTask, TASK_ID } from './tasks.mjs'
import { fail, plural, repositoryRoot } from './util.mjs'
import { treeReader } from './workspace.mjs'

// A line that an earlier finish wrote; a new one takes its place.
const FINISH_LINE = /^`.+`: (?:passed(?:, \d+ tests?)?, (?:at [0-9a-f]{7,64}|in this commit)|runs when this lands on \S+)$/
const FINISH_ITEM = /^[ \t]+[-*+][ \t]+(.*)$/

/** Prints a refusal and stops with exit code 1. */
function finishRefuse(message) {
  console.error(`✖ ${message}`)
  process.exit(1)
}

/** A gate's command as a code span. */
function finishCode(run) {
  return run.includes('`') ? `\`\` ${run} \`\`` : `\`${run}\``
}

/** One gate's result as evidence: the command, the number of tests when it is known, and the commit, or null for the one about to be made. */
export function finishLine({ run, tests }, commit) {
  const code = finishCode(run)
  return `${code}: passed${tests ? `, ${plural(tests.passed, 'test')}` : ''}, ${commit === null ? 'in this commit' : `at ${commit}`}`
}

/**
 * The task's text as done, with the given lines at the end of its evidence. Evidence written by
 * hand stays, and lines of an earlier finish go. Every other byte is kept.
 */
export function finishText(text, lines) {
  let done = claimSetField(text, 'Status', 'done', null)
  const evidence = (value) => parseTask('task.md', value).fields.find((field) => field.name === 'Evidence')
  if (!evidence(done)) done = claimSetField(done, 'Evidence', '—', 'Plan')
  const field = evidence(done)
  const parts = done.split(/(\r\n|\r|\n)/)
  let end = field.line // the 1-based last line of the field's block
  while (parts[end * 2] !== undefined && /^[ \t]+\S/.test(parts[end * 2])) end += 1

  const nested = []
  for (let line = field.line; line < end; line += 1) nested.push(parts[line * 2])
  const items = nested.findIndex((line) => FINISH_ITEM.test(line))
  const kept = [...(isEmptyValue(field.value) ? [] : [`  - ${field.value}`]), ...(items === -1 ? [] : nested.slice(items))].filter((line) => {
    const item = line.match(FINISH_ITEM)
    return !item || !(isEmptyValue(item[1]) || FINISH_LINE.test(item[1].trim()))
  })
  const all = [...kept, ...lines.map((line) => `  - ${line}`)]
  const block = all.length === 1 ? [`- Evidence: ${all[0].match(FINISH_ITEM)[1]}`] : ['- Evidence:', ...all]
  const lineBreak = done.includes('\r\n') ? '\r\n' : '\n'
  parts.splice((field.line - 1) * 2, (end - field.line) * 2 + 1, block.join(lineBreak))
  return parts.join('')
}

/** finish <id>: the task of this lane is done, and its evidence says which gates passed on which commit. */
export function finishCommand(args = []) {
  const [id, ...rest] = args
  if (!id || id.startsWith('--')) finishRefuse('finish needs a task id, as in finish S4')
  if (rest.length > 0) finishRefuse(`finish takes one task id and nothing else, not "${rest.join(' ')}"`)
  if (!TASK_ID.test(id)) finishRefuse(`"${id}" is not a task id: write one to four capital letters and a number, such as S4 or S4.1`)
  let root
  try {
    root = repositoryRoot()
  } catch {
    fail('not inside a git repository')
  }
  const reader = treeReader({ kind: 'worktree', root })
  const { config, problems } = loadConfig(reader)
  if (!config) {
    for (const { file, line, message } of problems) console.error(`✖ ${file}${line ? `:${line}` : ''}: ${message}`)
    process.exit(1)
  }
  const task = laneTasks(reader, config.dir).find((each) => each.id === id)
  if (!task) finishRefuse(`there is no task ${id} in ${config.dir}/tasks; run work to see the tasks`)
  if (task.problems.length > 0) finishRefuse(`${task.file}: ${task.problems[0].message}`)
  if (task.status === 'done') finishRefuse(`${id} is done already`)
  const lane = currentLane(root)
  if (task.status !== 'doing' || task.lane !== lane) {
    const holder = task.status === 'doing' ? `held by lane ${task.lane}` : task.status
    finishRefuse(`${id} is ${holder}, and only the lane that holds a task finishes it. Take it first with claim ${id}`)
  }

  const gates = requiredGates(config, lane)
  // On a lane in the mode light the gates run when it lands, and evidence is optional.
  const light = config.mode === 'light'
  const written = task.evidence !== null && [task.evidence.value, ...task.evidence.items].some((value) => !isEmptyValue(value))
  if (gates.length === 0 && !written && !light) {
    finishRefuse(`no gates are configured, so there is no result to write. Write the evidence in ${task.file} yourself: a command in backticks with its result, a link or a URL`)
  }
  if (spawnSync('git', ['rev-parse', '--verify', '-q', 'HEAD'], { cwd: root }).status !== 0) fail('there is no commit yet; commit the work first')

  let lines = []
  let staged = spawnSync('git', ['diff', '--cached', '--quiet'], { cwd: root }).status === 1
  if (light && gates.length === 0 && !written) lines = gatesFor(config, lane).map(({ run }) => `${finishCode(run)}: runs when this lands on ${config.base}`)
  if (gates.length > 0) {
    let outcome
    try {
      staged = gatesTreeProblem(root, config) !== null
      outcome = verifyGates(root, config, gates, { staged })
    } catch (error) {
      fail(error.message)
    }
    if (outcome.problem !== null) finishRefuse(`${id} is not finished: ${outcome.problem}`)
    if (!outcome.ok) finishRefuse(`${id} is not finished: a gate failed. Fix the code; a gate is never weakened to make it pass`)
    const commit = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim()
    const results = gateResults(root, staged ? null : 'HEAD', config, gates)
    if (results.some(({ result }) => result === null)) finishRefuse(`${id} is not finished: what the gates read changed after they passed. Run finish again`)
    lines = results.map(({ gate, result }) => finishLine({ run: gate.run, tests: result.tests ?? null }, staged ? null : commit))
  }

  // Read again: the gates may have taken minutes, and the file may have changed meanwhile.
  const text = treeReader({ kind: 'worktree', root }).read(task.file)
  if (text === null) finishRefuse(`${task.file} is gone`)
  const now = parseTask(task.file, text)
  if (now.status !== 'doing' || now.lane !== lane || currentLane(root) !== lane) finishRefuse(`${task.file} changed while the gates ran, so nothing was written. Look at it and run finish again`)
  writeWhole(join(root, task.file), finishText(text, lines))

  console.log(`✔ ${id} is done${lines.length > 0 || written ? ', with its evidence' : ''} in ${task.file}`)
  for (const line of lines) console.log(`  ${line}`)
  if (light && gates.length === 0) console.log('  Nothing was run here: run the tests of what you changed yourself, and the gates run when the lane lands.')
  else console.log('  This says that the checks passed. Add by hand what they do not show, such as a page you looked at.')
  if (task.sections.handoff !== null) console.log('  The ## Handoff section is for work in progress: take it out, and move what is still useful to ## Notes.')
  if (staged && spawnSync('git', ['add', '--', task.file], { cwd: root }).status === 0) console.log(`  It is staged with the work. Commit both together, with the line "Task: ${id}"`)
  else console.log(`  Commit it: git add ${task.file} && git commit -m "chore: finish ${id}" -m "Task: ${id}"`)
}
