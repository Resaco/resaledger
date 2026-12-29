// Switches off one refusal of the guard at a time and expects a test to notice:
//
//   node scripts/mutate.mjs [--count <n>] [--seed <n>] [--list]
//
// A refusal is a call in src/guard/ that reports a problem or stops the command, such as
// problems.push(...), report(...) or fail(...). In a copy of the repository, never in this one,
// the call becomes void (...), so the guard goes on as if nothing were wrong, and the code tests
// run until one fails. A refusal whose loss no test notices is printed with its place, and the run
// fails, unless scripts/mutate-known.json names it with a reason.
//
// A full round takes hours on a small machine, so the nightly job takes --count refusals from the
// place --seed gives, such as the day's number, and gets round to all of them.
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REFUSAL = /(?<![\w.])(?:report|fail|refuse|[a-z]\w*Refuse|(?:\w+\.)?(?:\w*[pP]roblems|refusals?)\.push)\((?!\))/g

/** Every refusal in a module's source: { index, length, line, text }. */
export function refusals(source) {
  const found = []
  for (const match of source.matchAll(REFUSAL)) {
    const start = source.lastIndexOf('\n', match.index) + 1
    const end = source.indexOf('\n', match.index)
    const text = source.slice(start, end === -1 ? undefined : end)
    if (/^\s*(?:\/\/|\/?\*)/.test(text) || /\bfunction\s+$/.test(source.slice(start, match.index))) continue
    found.push({ index: match.index, length: match[0].length, line: source.slice(0, match.index).split('\n').length, text: text.trim() })
  }
  return found
}

/** The source with one refusal switched off. */
export function switchOff(source, { index, length }) {
  return `${source.slice(0, index)}void (${source.slice(index + length)}`
}

function option(name, fallback) {
  const at = process.argv.indexOf(name)
  if (at === -1) return fallback
  const value = Number(process.argv[at + 1])
  if (!Number.isInteger(value) || value < 0) {
    console.error(`✖ ${name} needs a whole number`)
    process.exit(1)
  }
  return value
}

function main() {
  const folder = join(PACKAGE, 'src', 'guard')
  const all = readdirSync(folder)
    .filter((name) => name.endsWith('.mjs'))
    .sort()
    .flatMap((name) => refusals(readFileSync(join(folder, name), 'utf8')).map((each) => ({ name, ...each })))
  if (process.argv.includes('--list')) {
    for (const { name, line, text } of all) console.log(`${name}:${line}  ${text.slice(0, 120)}`)
    console.log(`${all.length} refusals`)
    return
  }
  const known = JSON.parse(readFileSync(join(PACKAGE, 'scripts', 'mutate-known.json'), 'utf8'))
  const count = Math.min(option('--count', all.length), all.length)
  const first = (option('--seed', 0) * count) % all.length
  const chosen = Array.from({ length: count }, (_, index) => all[(first + index) % all.length])

  const copy = mkdtempSync(join(tmpdir(), 'resaledger-mutate-'))
  const survivors = []
  try {
    const tracked = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: PACKAGE, encoding: 'utf8' }).stdout.split('\0').filter((path) => path !== '')
    for (const path of tracked) {
      mkdirSync(dirname(join(copy, path)), { recursive: true })
      cpSync(join(PACKAGE, path), join(copy, path))
    }
    const run = (first = '') => spawnSync(process.execPath, ['scripts/test.mjs', 'code'], { cwd: copy, encoding: 'utf8', env: { ...process.env, TEST_BAIL: '1', TEST_FIRST: first }, maxBuffer: 256 * 1024 * 1024 })
    const whole = run()
    if (whole.status !== 0) {
      console.error(`${whole.stdout}${whole.stderr}`.slice(-4000))
      console.error('✖ the tests fail before anything is switched off')
      process.exit(1)
    }
    for (const { name, line, text, ...place } of chosen) {
      const path = join(copy, 'src', 'guard', name)
      const source = readFileSync(path, 'utf8')
      writeFileSync(path, switchOff(source, place))
      const noticed = run(name.replace('.mjs', '')).status !== 0
      writeFileSync(path, source)
      const reason = known[`${name}: ${text}`]
      console.log(`${noticed ? '✔' : reason ? '·' : '✖'} ${name}:${line}  ${text.slice(0, 120)}${!noticed && reason ? `  (${reason})` : ''}`)
      if (!noticed && !reason) survivors.push(`${name}:${line}`)
    }
  } finally {
    rmSync(copy, { recursive: true, force: true })
  }
  if (survivors.length > 0) {
    console.error(`✖ no test notices when ${survivors.length === 1 ? 'this refusal is' : 'these refusals are'} switched off: ${survivors.join(', ')}`)
    process.exit(1)
  }
  console.log(`✔ a test notices each of the ${chosen.length} refusals`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
