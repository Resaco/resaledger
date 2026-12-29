// A change without tests (spec 7): in the mode max, a lane that changes code changes a test file
// too, or one of its tasks says why not in its "No tests:" field. One rule for handoff, land and CI.
import { spawnSync } from 'node:child_process'
import { loadConfig } from './config.mjs'
import { isEmptyValue } from './markdown.mjs'
import { taskRecordsById } from './ownership.mjs'
import { readCommits, taskTrailers } from './range.mjs'
import { smallSize } from './small.mjs'
import { isCode, treeReader } from './workspace.mjs'

export const TESTCHANGE_FIELD = 'No tests'
const TESTCHANGE_FOLDER = /(^|\/)(tests?|__tests__|specs?|e2e|cypress|testing)\//i
const TESTCHANGE_NAME = /(^|\/)(test_[^/]+|conftest\.py|[^/]+([._-](test|tests|spec|e2e|cy))\.[^/]+|[^/]+(Test|Tests|Spec|TestCase)\.[A-Za-z]+)$/
const TESTCHANGE_SHOWN = 3

/** Whether a path is a test file, by the folders and names the common test runners use. */
export function isTestFile(path) {
  return TESTCHANGE_FOLDER.test(path) || TESTCHANGE_NAME.test(path)
}

/** The paths a range changes: { changed, kept }, kept those that still exist at its end. */
function testchangePaths(root, from, to) {
  const list = (...options) => {
    const result = spawnSync('git', ['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', ...options, from, to, '--'], { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error(`git diff failed: ${result.stderr.trim()}`)
    return result.stdout.split('\0').filter((path) => path !== '')
  }
  return { changed: list(), kept: list('--diff-filter=d') }
}

/**
 * Why a range of a lane's commits needs a test, as a problem, or null: the mode is max, it changes
 * code, it adds or changes no test file (deleting one is no test, and neither is a
 * document in a test folder), and no task its commits name got the field in the range: a reason given
 * for an earlier change does not cover this one. tasks are the parsed tasks at its end. The guard's own released files and lockfiles are no code here.
 */
export function testChangeProblem(root, config, { from, to, tasks, released }) {
  if (config.mode !== 'max' || from === null) return null
  const { changed, kept } = testchangePaths(root, from, to)
  if (kept.some((path) => isTestFile(path) && isCode(path, config) && !path.startsWith(`${config.dir}/`))) return null
  const size = smallSize(root, config, { from, to, paths: changed, released })
  const code = size === null ? [] : [...new Set([...size.files, ...size.fixed.map(({ path }) => path)])]
  if (code.length === 0) return null
  const ids = new Set(readCommits(root, [`${from}..${to}`]).flatMap(({ message }) => taskTrailers(message).ids))
  const reason = (task) => task?.fields.find(({ name, value }) => name === TESTCHANGE_FIELD && !isEmptyValue(value))?.value ?? null
  // The workspace may have had another folder where the range starts.
  const reader = treeReader({ kind: 'commit', rev: from, root })
  const before = taskRecordsById(reader, loadConfig(reader).config?.dir ?? config.dir)
  if (tasks.some((task) => ids.has(task.id) && reason(task) !== null && reason(task) !== reason(before.get(task.id)?.task))) return null
  const shown = code.slice(0, TESTCHANGE_SHOWN).join(', ')
  return {
    file: '',
    line: 0,
    message: `this lane changes code (${shown}${code.length > TESTCHANGE_SHOWN ? ` and ${code.length - TESTCHANGE_SHOWN} more` : ''}) and no test file. Add or change a test, or say why none is needed with "- ${TESTCHANGE_FIELD}: <why>" in the task its commits name; the mode "max" asks for one`
  }
}
