// The configuration, .resaledger.json: read, validated and completed with its defaults.
// The table of keys is spec 5.2; the presets and the modes are spec 7.
import { likelyTypo } from './util.mjs'

export const CONFIG_FILE = '.resaledger.json'
export const CONFIG_VERSION = 2

const LEGACY_CONFIG_FILE = '.agent-ledger.json'

/** The defaults for every key that does not depend on the preset. */
export const DEFAULTS = Object.freeze({
  dir: 'ledger',
  preset: 'solo',
  mode: null,
  base: 'main',
  branchPattern: '',
  branchPrefix: '',
  wip: 3,
  lease: 30,
  commitStyle: 'free',
  aiAttribution: 'allow',
  codePaths: Object.freeze([]),
  gates: Object.freeze({ commit: Object.freeze([]), verify: Object.freeze([]), land: Object.freeze([]), max: Object.freeze([]) }),
  phases: Object.freeze([]),
  agent: Object.freeze({ deny: Object.freeze([]), pushNeedsHandoff: false })
})

/** The largest change that may go without a task, unless `small` sets other numbers (spec 5.9). */
export const SMALL_LIMIT = Object.freeze({ lines: 40, files: 5 })

/**
 * The modes, from the least recorded and tested to the most; null is a project that names none. small is the default
 * of the key "small": null for no change without a task, and lines and files null for no limit.
 */
export const MODES = Object.freeze([
  Object.freeze({ mode: 'light', small: () => ({ lines: null, files: null, paths: [] }) }),
  Object.freeze({ mode: 'medium', small: () => ({ ...SMALL_LIMIT, paths: [] }) }),
  Object.freeze({ mode: null, small: () => null }),
  Object.freeze({ mode: 'max', small: () => null })
])

/** The default of "small" in a mode. */
export function modeSmall(mode) {
  return MODES.find((each) => each.mode === (mode ?? null)).small()
}

/** The largest change that may go without a task, as { lines, files }; null is no limit. With "Task: maintenance" it holds in every project. */
export function smallLimit(config) {
  if (config.small) return config.small
  return config.mode === 'max' ? { lines: 0, files: 0 } : SMALL_LIMIT
}

/** The keys each preset decides. `protected` is a function of the base branch. */
export const PRESETS = Object.freeze({
  solo: Object.freeze({ protected: () => [], requirePushed: false, claimPush: false }),
  team: Object.freeze({ protected: (base) => [base], requirePushed: true, claimPush: true })
})

const CONFIG_KEYS = [
  'version',
  'dir',
  'preset',
  'mode',
  'base',
  'protected',
  'requirePushed',
  'claimPush',
  'branchPattern',
  'branchPrefix',
  'wip',
  'lease',
  'commitStyle',
  'aiAttribution',
  'codePaths',
  'small',
  'gates',
  'ci',
  'phases',
  'agent'
]
const GATE_KEYS = ['run', 'inputs']
const CONFIG_SECTION_KEYS = { small: ['lines', 'files', 'paths'], gates: ['commit', 'verify', 'land', 'max'], ci: ['runGates'], agent: ['deny', 'pushNeedsHandoff'] }
const DENY_RULE_KEYS = ['pattern', 'reason']
const COMMIT_STYLES = ['free', 'conventional']
const AI_ATTRIBUTIONS = ['allow', 'forbid']
const PHASE_PREFIX = /^[A-Z]{1,4}$/

/** Whether a value is a gate input: a relative path or pattern inside the repository. */
function isGateInput(value) {
  return typeof value === 'string' && value !== '' && !value.startsWith('/') && !value.includes('\\') && !value.split('/').includes('..')
}

/** The 1-based line of a key path such as ['agent', 'deny', 1, 'pattern'] in the text, or 0. */
function configKeyLine(text, path) {
  let from = 0
  let found = -1
  for (let index = 0; index < path.length; index += 1) {
    const segment = path[index]
    if (typeof segment === 'number') {
      // An item in an array of objects: step past segment + 1 opening braces.
      if (index === path.length - 1) break
      for (let count = 0; count <= segment; count += 1) {
        const brace = text.indexOf('{', from)
        if (brace < 0) return found < 0 ? 0 : text.slice(0, found).split('\n').length
        from = brace + 1
      }
      continue
    }
    const literal = JSON.stringify(segment).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const pattern = new RegExp(`${literal}\\s*:`, 'g')
    pattern.lastIndex = from
    const match = pattern.exec(text)
    if (!match) break
    found = match.index
    from = match.index + match[0].length
  }
  return found < 0 ? 0 : text.slice(0, found).split('\n').length
}

/** The line of a JSON syntax error, from the message's position or line, or 0. */
function jsonErrorLine(text, error) {
  const line = error.message.match(/line (\d+)/)
  if (line) return Number(line[1])
  const position = error.message.match(/position (\d+)/)
  if (position) return text.slice(0, Number(position[1])).split('\n').length
  return 0
}

// One folder name: letters, digits, '.', '_' and '-', not starting with '-'. The names are
// pasted into hook scripts, YAML snippets and commands, so nothing in them may need quoting.
const SAFE_SEGMENT = /^[A-Za-z0-9._][A-Za-z0-9._-]*$/

/** True when value is a relative, '/'-separated folder path that is safe in a shell word, a YAML scalar and a path. */
export function isSafeFolderPath(value) {
  if (typeof value !== 'string' || value === '') return false
  return value.split('/').every((segment) => SAFE_SEGMENT.test(segment) && segment !== '.' && segment !== '..')
}

/** The rule isSafeFolderPath checks, in words, for messages. */
export const SAFE_FOLDER_RULE = "'/'-separated names of letters, digits, '.', '_' and '-', none of them empty, '.' or '..', and none starting with '-'"

function isJsonObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function configKeyName(path) {
  return path.map((segment, index) => (typeof segment === 'number' ? `[${segment}]` : index ? `.${segment}` : segment)).join('')
}

/**
 * Parses and validates the text of .resaledger.json. Returns { config, problems };
 * config is null when there is any problem, else every key is filled in.
 */
export function parseConfig(text) {
  const problems = []
  const report = (path, message) => problems.push({ file: CONFIG_FILE, line: path ? configKeyLine(text, path) : 0, message })

  let raw
  try {
    raw = JSON.parse(text)
  } catch (error) {
    problems.push({ file: CONFIG_FILE, line: jsonErrorLine(text, error), message: `not valid JSON (${error.message})` })
    return { config: null, problems }
  }
  if (!isJsonObject(raw)) {
    report(null, 'the configuration must be a JSON object, such as { "version": 2 }')
    return { config: null, problems }
  }

  // A key this guard does not know is kept, because a later 1.x release may have added it
  // (spec 15); one close to a known key is a typo (util's likelyTypo), which would silently drop a rule.
  const unknown = {}
  const unknownKeys = (object, known, parent) => {
    for (const key of Object.keys(object)) {
      if (known.includes(key)) continue
      const path = [...parent, key]
      const guess = likelyTypo(key, known)
      if (guess) report(path, `unknown key "${configKeyName(path)}"; did you mean "${configKeyName([...parent, guess])}"?`)
      else unknown[configKeyName(path)] = object[key]
    }
  }
  // An unknown version stops here: its other keys may mean something this guard does not know.
  if (!('version' in raw)) {
    report(null, `"version" is missing; this guard reads version ${CONFIG_VERSION}: add "version": ${CONFIG_VERSION}`)
    return { config: null, problems }
  }
  if (raw.version !== CONFIG_VERSION) {
    const fix =
      raw.version === 1
        ? 'version 1 is an agent-ledger 0.x configuration; run npx resaledger migrate'
        : 'run npx resaledger update to get a guard that reads it'
    report(['version'], `version ${JSON.stringify(raw.version)} is not supported; this guard reads version ${CONFIG_VERSION}: ${fix}`)
    return { config: null, problems }
  }

  unknownKeys(raw, CONFIG_KEYS, [])

  const string = (key, fallback, { nonEmpty = false } = {}) => {
    if (!(key in raw)) return fallback
    if (typeof raw[key] !== 'string' || (nonEmpty && raw[key] === '')) {
      report([key], `"${key}" must be ${nonEmpty ? 'a non-empty string' : 'a string'}, not ${JSON.stringify(raw[key])}`)
      return fallback
    }
    return raw[key]
  }
  const boolean = (object, key, fallback, path) => {
    if (!(key in object)) return fallback
    if (typeof object[key] !== 'boolean') {
      report(path, `"${configKeyName(path)}" must be true or false`)
      return fallback
    }
    return object[key]
  }
  const oneOf = (key, allowed, fallback) => {
    if (!(key in raw)) return fallback
    if (!allowed.includes(raw[key])) {
      report([key], `"${key}" must be one of ${allowed.map((value) => `"${value}"`).join(', ')}, not ${JSON.stringify(raw[key])}`)
      return fallback
    }
    return raw[key]
  }
  const strings = (object, key, path, check) => {
    if (!(key in object)) return []
    const value = object[key]
    if (!Array.isArray(value)) {
      report(path, `"${configKeyName(path)}" must be an array of strings, such as []`)
      return []
    }
    const result = []
    value.forEach((item, index) => {
      if (typeof item !== 'string' || item === '') {
        report(path, `"${configKeyName([...path, index])}" must be a non-empty string`)
        return
      }
      const checked = check ? check(item, [...path, index]) : item
      if (checked !== null) result.push(checked)
    })
    return result
  }
  const section = (key) => {
    if (!(key in raw)) return {}
    if (!isJsonObject(raw[key])) {
      report([key], `"${key}" must be an object, such as { ${CONFIG_SECTION_KEYS[key].map((name) => `"${name}": …`).join(', ')} }`)
      return {}
    }
    unknownKeys(raw[key], CONFIG_SECTION_KEYS[key], [key])
    return raw[key]
  }

  // dir
  let dir = DEFAULTS.dir
  if ('dir' in raw) {
    if (typeof raw.dir !== 'string') report(['dir'], `"dir" must be a string, such as "${DEFAULTS.dir}"`)
    else {
      if (!isSafeFolderPath(raw.dir))
        report(['dir'], `"dir" must be a relative folder inside the repository, such as "${DEFAULTS.dir}" or "docs/ledger", written as ${SAFE_FOLDER_RULE}; not ${JSON.stringify(raw.dir)}`)
      else dir = raw.dir
    }
  }

  const preset = oneOf('preset', Object.keys(PRESETS), DEFAULTS.preset)
  const mode = oneOf('mode', MODES.map((each) => each.mode).filter((name) => name !== null), DEFAULTS.mode)
  const base = string('base', DEFAULTS.base, { nonEmpty: true })
  const fromPreset = PRESETS[preset]

  const protectedBranches = 'protected' in raw ? strings(raw, 'protected', ['protected']) : fromPreset.protected(base)
  const requirePushed = boolean(raw, 'requirePushed', fromPreset.requirePushed, ['requirePushed'])
  const claimPush = boolean(raw, 'claimPush', fromPreset.claimPush, ['claimPush'])

  const branchPattern = string('branchPattern', DEFAULTS.branchPattern)
  let branchRegex = null
  if (branchPattern !== '') {
    try {
      branchRegex = new RegExp(branchPattern)
    } catch (error) {
      report(['branchPattern'], `"branchPattern" is not a valid regular expression (${error.message})`)
    }
  }
  const branchPrefix = string('branchPrefix', DEFAULTS.branchPrefix)

  let wip = DEFAULTS.wip
  if ('wip' in raw) {
    if (!Number.isInteger(raw.wip) || raw.wip < 1) report(['wip'], `"wip" must be a positive integer, such as ${DEFAULTS.wip}, not ${JSON.stringify(raw.wip)}`)
    else wip = raw.wip
  }
  let lease = DEFAULTS.lease
  if ('lease' in raw) {
    if (!Number.isInteger(raw.lease) || raw.lease < 1) report(['lease'], `"lease" must be a positive integer, the minutes after which a quiet lane's task can be taken, such as ${DEFAULTS.lease}, not ${JSON.stringify(raw.lease)}`)
    else lease = raw.lease
  }

  const commitStyle = oneOf('commitStyle', COMMIT_STYLES, DEFAULTS.commitStyle)
  const aiAttribution = oneOf('aiAttribution', AI_ATTRIBUTIONS, DEFAULTS.aiAttribution)

  const codePaths = strings(raw, 'codePaths', ['codePaths'], (item, path) => {
    if (isSafeFolderPath(item)) return item
    report(path, `"${configKeyName(path)}" must be a relative folder inside the workspace, written as ${SAFE_FOLDER_RULE}; not ${JSON.stringify(item)}`)
    return null
  })

  // Present, even as {}, it lets a small change go without a task; absent, the mode decides, and without a mode only the limit of maintenance holds.
  let small = modeSmall(mode)
  if ('small' in raw) {
    const smallSection = section('small')
    small = { ...SMALL_LIMIT, paths: [] }
    for (const key of ['lines', 'files']) {
      if (!(key in smallSection)) continue
      if (!Number.isInteger(smallSection[key]) || smallSection[key] < 1) report(['small', key], `"small.${key}" must be a positive integer, such as ${SMALL_LIMIT[key]}, not ${JSON.stringify(smallSection[key])}`)
      else small[key] = smallSection[key]
    }
    small.paths = strings(smallSection, 'paths', ['small', 'paths'], (item, path) => {
      if (isGateInput(item)) return item
      report(path, `"${configKeyName(path)}" must be a path or pattern from the repository root, such as "src/generated/**", without a leading "/", a backslash or ".."; not ${JSON.stringify(item)}`)
      return null
    })
  }

  const gatesSection = section('gates')
  // A gate is a command, or { run, inputs } with the paths the command reads; inputs null means everything.
  const gateList = (key) => {
    const path = ['gates', key]
    if (!(key in gatesSection)) return []
    if (!Array.isArray(gatesSection[key])) {
      report(path, `"${configKeyName(path)}" must be an array of commands, such as []`)
      return []
    }
    const list = []
    gatesSection[key].forEach((item, index) => {
      const at = [...path, index]
      const name = configKeyName(at)
      if (typeof item === 'string' && item !== '') {
        list.push({ run: item, inputs: null })
        return
      }
      if (!isJsonObject(item)) {
        report(path, `"${name}" must be a non-empty string, or an object such as { "run": "npm test", "inputs": ["src/**"] }`)
        return
      }
      unknownKeys(item, GATE_KEYS, at)
      if (typeof item.run !== 'string' || item.run === '') {
        report(path, `"${name}.run" must be a non-empty string: the command`)
        return
      }
      if (!('inputs' in item)) {
        list.push({ run: item.run, inputs: null })
        return
      }
      if (!Array.isArray(item.inputs) || item.inputs.length === 0 || !item.inputs.every(isGateInput)) {
        report(path, `"${name}.inputs" must be a non-empty array of paths from the repository root, such as ["src/**", "README.md"], without a leading "/", a backslash or ".."; leave it out for a command that reads everything`)
        return
      }
      list.push({ run: item.run, inputs: [...item.inputs] })
    })
    return list
  }
  const gates = { commit: gateList('commit'), verify: gateList('verify'), land: gateList('land'), max: gateList('max') }

  // ci.runGates was a choice until 1.0.0-rc.4. true is what always happens now, so it is read past.
  const ciSection = section('ci')
  if (boolean(ciSection, 'runGates', true, ['ci', 'runGates']) === false) {
    report(
      ['ci', 'runGates'],
      '"ci.runGates": false is gone, because it let CI accept a file anyone can write instead of a run. Choose how to go on: remove the key, so that CI runs the gates, and give a heavy gate "inputs" so that it runs only when they change; or take out of "gates" a command that CI cannot run'
    )
  }

  const phases = strings(raw, 'phases', ['phases'], (item, path) => {
    if (PHASE_PREFIX.test(item)) return item
    report(path, `"${configKeyName(path)}" must be an id prefix of one to four capital letters, such as "S", not ${JSON.stringify(item)}`)
    return null
  })

  const agentSection = section('agent')
  const deny = []
  if ('deny' in agentSection) {
    if (!Array.isArray(agentSection.deny)) report(['agent', 'deny'], '"agent.deny" must be an array of { "pattern": "…", "reason": "…" }')
    else {
      agentSection.deny.forEach((rule, index) => {
        const path = ['agent', 'deny', index]
        if (!isJsonObject(rule)) {
          report(['agent', 'deny'], `"${configKeyName(path)}" must be an object: { "pattern": "…", "reason": "…" }`)
          return
        }
        unknownKeys(rule, DENY_RULE_KEYS, path)
        if (typeof rule.pattern !== 'string' || rule.pattern === '') {
          report([...path, 'pattern'], `"${configKeyName(path)}.pattern" must be a non-empty string holding a regular expression`)
          return
        }
        if ('reason' in rule && typeof rule.reason !== 'string') {
          report([...path, 'reason'], `"${configKeyName(path)}.reason" must be a string`)
          return
        }
        try {
          deny.push({ pattern: rule.pattern, reason: rule.reason ?? '', regex: new RegExp(rule.pattern) })
        } catch (error) {
          report([...path, 'pattern'], `"${configKeyName(path)}.pattern" is not a valid regular expression (${error.message})`)
        }
      })
    }
  }

  const pushNeedsHandoff = boolean(agentSection, 'pushNeedsHandoff', DEFAULTS.agent.pushNeedsHandoff, ['agent', 'pushNeedsHandoff'])

  if (problems.length > 0) {
    problems.sort((a, b) => a.line - b.line)
    return { config: null, problems }
  }
  const config = {
    version: CONFIG_VERSION,
    dir,
    preset,
    mode,
    base,
    protected: protectedBranches,
    requirePushed,
    claimPush,
    branchPattern,
    branchRegex,
    branchPrefix,
    wip,
    lease,
    commitStyle,
    aiAttribution,
    codePaths,
    small,
    gates,
    phases,
    agent: { deny, pushNeedsHandoff },
    unknown
  }
  return { config, problems }
}

/** The notices for the keys a configuration keeps without knowing them, as { file, line, message }. */
export function unknownKeyNotices(config) {
  return Object.keys(config.unknown ?? {}).map((key) => ({
    file: CONFIG_FILE,
    line: 0,
    message: `"${key}" is not a key this guard knows; it is kept, since a newer ResaLedger may use it. Run npx resaledger update if the project uses a newer version`
  }))
}

/**
 * Reads and parses the configuration. `read(path)` returns a file's text or null;
 * a reader object with a read method works too.
 */
export function loadConfig(read) {
  const readFile = typeof read === 'function' ? read : (path) => read.read(path)
  const text = readFile(CONFIG_FILE)
  if (text !== null && text !== undefined) return parseConfig(text)
  const legacy = readFile(LEGACY_CONFIG_FILE)
  const message =
    legacy !== null && legacy !== undefined
      ? `${CONFIG_FILE} is missing, and ${LEGACY_CONFIG_FILE} says this is an agent-ledger 0.x workspace; run npx resaledger migrate`
      : `${CONFIG_FILE} is missing; run npx resaledger init to set up ResaLedger`
  return { config: null, problems: [{ file: CONFIG_FILE, line: 0, message }] }
}

/** The effective configuration as JSON text, without the compiled regular expressions. */
export function effectiveConfigJson(config) {
  const { branchRegex, agent, gates, phases, unknown, ...rest } = config
  const written = (list) => list.map(({ run, inputs }) => (inputs === null ? run : { run, inputs }))
  const plain = { ...rest, gates: { commit: written(gates.commit), verify: written(gates.verify), land: written(gates.land), max: written(gates.max) }, phases, agent: { deny: agent.deny.map(({ pattern, reason }) => ({ pattern, reason })), pushNeedsHandoff: agent.pushNeedsHandoff } }
  return JSON.stringify(plain, null, 2)
}
