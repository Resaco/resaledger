// Builds the guard and runs the test files, side by side:
//
//   node scripts/test.mjs [code | guides | repository]
//
// Without a group it runs every test/**/*.test.mjs. The groups are the gates of this repository:
// guides and repository are the folders of those names in test/, and code is the rest. A
// slow file runs in parts (test/parts.mjs). It prints the output of what failed and the totals,
// and fails when there is nothing to run. Set TEST_JOBS to run fewer files at a time, and
// TEST_BAIL=1 to stop at the first failure; TEST_FIRST names a file to begin with.
// No shell globs: npm runs scripts through cmd.exe on Windows.
import { spawn, spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE = resolve(dirname(fileURLToPath(import.meta.url)), '..')
// The slow files, slowest first, and in how many parts each of them runs.
const PARTS = { small: 6, agents: 6, land: 6, ci: 5, prepush: 5, guides: 4, acceptance: 4, commitmsg: 4, precommit: 3, migrate: 3, handoff: 3, moves: 2, update: 2, 'ci-output': 2, lease: 2, ids: 2, init: 2, claim: 2, detect: 2 }

function testFiles(folder) {
  return readdirSync(folder, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => {
      const path = join(folder, entry.name)
      if (entry.isDirectory()) return testFiles(path)
      return entry.isFile() && entry.name.endsWith('.test.mjs') ? [path] : []
    })
}

const running = new Set()

/** Runs one part of a file: { name, status, output }. */
function runPart({ file, part }) {
  return new Promise((done) => {
    const child = spawn(process.execPath, ['--test-reporter=spec', file], { cwd: PACKAGE, env: { ...process.env, TEST_PART: part }, stdio: ['ignore', 'pipe', 'pipe'] })
    running.add(child)
    const chunks = []
    child.stdout.on('data', (chunk) => chunks.push(chunk))
    child.stderr.on('data', (chunk) => chunks.push(chunk))
    child.on('error', (error) => done({ name: file, status: 1, output: error.message }))
    child.on('close', () => running.delete(child))
    child.on('close', (status) => done({ name: part === '1/1' ? file : `${file} (part ${part})`, status: status ?? 1, output: Buffer.concat(chunks).toString('utf8') }))
  })
}

const GROUPS = ['guides', 'repository']
const group = process.argv[2]
if (group !== undefined && group !== 'code' && !GROUPS.includes(group)) {
  console.error(`✖ there is no group "${group}"; use code, ${GROUPS.join(' or ')}`)
  process.exit(1)
}
const inGroup = (path) => GROUPS.find((name) => path.startsWith(join(PACKAGE, 'test', name) + sep)) ?? 'code'
const files = testFiles(join(PACKAGE, 'test')).filter((path) => group === undefined || inGroup(path) === group)
if (files.length === 0) {
  console.error('✖ no test files found')
  process.exit(1)
}
const built = spawnSync(process.execPath, [join(PACKAGE, 'scripts', 'bundle.mjs')], { cwd: PACKAGE, stdio: 'inherit' })
if (built.status !== 0) process.exit(built.status ?? 1)

const order = Object.keys(PARTS)
const nameOf = (path) => basename(path, '.test.mjs')
const rank = (path) => {
  if (nameOf(path) === process.env.TEST_FIRST) return -1
  return order.includes(nameOf(path)) ? order.indexOf(nameOf(path)) : order.length
}
const waiting = files
  .sort((a, b) => rank(a) - rank(b))
  .flatMap((path) => {
    const parts = PARTS[basename(path, '.test.mjs')] ?? 1
    return Array.from({ length: parts }, (_, index) => ({ file: relative(PACKAGE, path), part: `${index + 1}/${parts}` }))
  })
const jobs = Math.max(1, Number(process.env.TEST_JOBS) || availableParallelism() - 1)
const results = []
await Promise.all(
  Array.from({ length: Math.min(jobs, waiting.length) }, async () => {
    while (waiting.length > 0) {
      const result = await runPart(waiting.shift())
      results.push(result)
      if (process.env.TEST_BAIL === '1' && result.status !== 0) {
        waiting.length = 0
        for (const child of running) child.kill()
      }
    }
  })
)

const count = (output, name) => Number(output.match(new RegExp(`^ℹ ${name} (\\d+)$`, 'm'))?.[1] ?? 0)
const total = (name) => results.reduce((sum, { output }) => sum + count(output, name), 0)
// A run that ends without its totals has crashed or left early, whatever its status says.
const failed = results.filter(({ status, output }) => status !== 0 || !/^ℹ tests \d+$/m.test(output))
for (const { name, output } of failed) console.log(`✖ ${name}\n${output.slice(Math.max(0, output.indexOf('✖ failing tests:')))}`)
for (const name of ['tests', 'pass', 'fail', 'skipped']) console.log(`ℹ ${name} ${total(name)}`)
if (total('tests') === 0) console.error('✖ no tests ran')
process.exit(failed.length > 0 || total('tests') === 0 ? 1 : 0)
