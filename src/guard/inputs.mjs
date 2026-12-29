// What a gate reads (spec 5.7): the patterns of its inputs, the files that belong to every
// gate, and the key of a gate's result, a hash over exactly the content the gate reads.
import { createHash } from 'node:crypto'
import { isCode, treeEntries } from './workspace.mjs'

const INPUTS_KEY_VERSION = 1
// Files that say which tools a command runs and what it means. They belong to every gate.
const INPUTS_SHARED =
  /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|pnpm-workspace\.yaml|bun\.lockb?|deno\.jsonc?|deno\.lock|\.npmrc|\.nvmrc|\.node-version|\.tool-versions|mise\.toml|pyproject\.toml|uv\.lock|poetry\.lock|Pipfile(\.lock)?|requirements[^/]*\.txt|setup\.(py|cfg)|tox\.ini|pytest\.ini|\.python-version|Cargo\.(toml|lock)|rust-toolchain(\.toml)?|go\.(mod|sum|work)|Gemfile(\.lock)?|composer\.(json|lock)|Makefile|justfile)$/

const inputsPatterns = new Map()

/**
 * A pattern as a regular expression over a whole path: "**" matches any number of folders, "*"
 * anything within one name, "?" one character. A pattern that ends in "/" means the whole folder.
 */
function inputsRegex(pattern) {
  const known = inputsPatterns.get(pattern)
  if (known) return known
  const text = pattern.replace(/^\.\//, '').replace(/\/$/, '/**')
  let source = ''
  for (let index = 0; index < text.length; index += 1) {
    if (text.startsWith('**/', index) && (index === 0 || text[index - 1] === '/')) {
      source += '(?:[^/]+/)*'
      index += 2
    } else if (text.startsWith('**', index)) {
      source += '.*'
      index += 1
    } else if (text[index] === '*') source += '[^/]*'
    else if (text[index] === '?') source += '[^/]'
    else source += text[index].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  const regex = new RegExp(`^${source}$`)
  inputsPatterns.set(pattern, regex)
  return regex
}

/** Whether a path matches one of a gate's patterns. */
export function matchesInputs(path, patterns) {
  return patterns.some((pattern) => inputsRegex(pattern).test(path))
}

/** Whether a path defines what the gates run, so that it belongs to every gate's inputs. */
export function isSharedInput(path) {
  return INPUTS_SHARED.test(path)
}

/** Every gate of a configuration: the commit gates, the verify gates and the land gates, and in the mode max the max gates. */
export function allGates(config) {
  return [...config.gates.commit, ...config.gates.verify, ...config.gates.land, ...(config.mode === 'max' ? config.gates.max : [])]
}

/**
 * Which gates of a configuration read a path, as a function (path, gate) → boolean. A gate
 * without inputs reads all code. A gate with inputs reads what they match, the shared files and
 * every code file that no gate of the configuration declares: nobody said who reads it, so all do.
 * In the mode max every gate reads all code, besides what its inputs match.
 */
export function gateReaders(config) {
  const declared = allGates(config).flatMap(({ inputs }) => inputs ?? [])
  return (path, gate) => {
    if (gate.inputs === null) return isCode(path, config)
    if (matchesInputs(path, gate.inputs)) return true
    if (!isCode(path, config)) return false
    return config.mode === 'max' || isSharedInput(path) || !matchesInputs(path, declared)
  }
}

/**
 * Each of the given gates with the key of its result on a tree, as [{ gate, key }]. The key is a SHA-256 over
 * the command, the platform, the Node version and the mode, object id and path of every file the
 * gate reads. Equal keys mean the same command on the same content, in any lane.
 */
export function gateKeys(root, source, gates, config) {
  const reads = gateReaders(config)
  const entries = treeEntries(root, source)
  return gates.map((gate) => {
    const hash = createHash('sha256')
    hash.update(JSON.stringify([INPUTS_KEY_VERSION, gate.run, process.platform, process.arch, process.version]))
    const lines = entries.filter(({ path }) => reads(path, gate)).map(({ mode, oid, path }) => `${mode} ${oid} ${path}`)
    for (const line of lines.sort()) hash.update(`\n${line}`)
    return { gate, key: hash.digest('hex') }
  })
}
