// `resaledger migrate`: converts an agent-ledger 0.x workspace to the 1.0 format in place
// (spec section 14). planMigration() only reads: it builds every new file in memory, checks
// that no line of the old records is lost, rewrites links into the removed files and
// validates the result with the guard's own modules. applyMigration() writes the plan.
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { agentConfigFile, isLedgerHookCommand } from '../guard/agentfiles.mjs'
import { AGENT_NAMES, detectAgents } from '../guard/agents.mjs'
import { CONFIG_FILE, isSafeFolderPath, parseConfig, SAFE_FOLDER_RULE } from '../guard/config.mjs'
import { readCommits, taskTrailers } from '../guard/range.mjs'
import { slugify, taskFileName } from '../guard/tasks.mjs'
import { checkWorkspace, loadWorkspace } from '../guard/workspace.mjs'
import { GIT_LFS_HOOKS, HOOK_NAMES, isGitLfsHook, renderHook } from './hooks.mjs'
import {
  editedLegacyTemplateSection,
  INVALID_UTF8,
  LEGACY_CONFIG_FILE,
  LEGACY_FILES,
  legacyManualGates,
  legacyProjectRules,
  legacyTableCells,
  lostLegacyLines,
  readLegacyWorkspace,
  readSourceText
} from './legacy.mjs'
import { agentsBlock, BUILT_GUARD, claudeFile, currentBranch, detectBase, GITATTRIBUTES_FILE, hasAgentsImport, hasHooksEolRule, HOOKS_FOLDER, MANAGED_END, MANAGED_START, realRelative, withHooksEolRule } from './setup.mjs'

const POINTER_START = '<!-- agent-ledger:start -->'
const POINTER_END = '<!-- agent-ledger:end -->'
const UNION_COMMENT = '# agent-ledger: records that only grow at the end merge without conflicts'
const LEGACY_MARKER = 'TODO(agent-ledger)'
const MARKER = 'TODO(resaledger)'
// The version line every released 0.x guard has near its top.
const LEGACY_GUARD_VERSION = /^\/\/ agent-ledger 0\.\d+\.\d+$/m
const EMPTY_VALUES = new Set(['', '—', '–', '-'])
const MARKDOWN = /\.(md|markdown)$/i
const DATE = /^\d{4}-\d{2}-\d{2}$/
// "Blocked on the owner: …", "Waits for the owner." and the like, at the start of a 0.x note or of
// a sentence in it: what a blocked task waits for, which 1.0 records in its own field.
// A full stop between digits belongs to a task id such as S4.1, so it does not end the value.
const WAITING_PHRASE = /(?:^|[.;]\s+)(?:waits? (?:for|on)|waiting (?:for|on)|blocked (?:on|by))\s*:?\s+(?:the\s+)?((?:[^.:;,()\n]|\.(?=\d)){1,60}?)\s*(?=\.(?!\d)|[:;,(]|$)/i

// The hooks are staged as executable, so a migration committed on Windows still runs on Linux and macOS.
export const COMMIT_COMMAND =
  'git add -A && git add --chmod=+x .githooks/pre-commit .githooks/pre-merge-commit .githooks/commit-msg .githooks/pre-push .githooks/reference-transaction && git commit -m "chore: migrate to ResaLedger 1.0" -m "Task: maintenance"'

/** The commit command, leaving out the untracked files in left, such as Git LFS's other hooks. */
export function commitCommand(left = []) {
  if (left.length === 0) return COMMIT_COMMAND
  return COMMIT_COMMAND.replace('git add -A', `git add -A -- :/ ${left.map((path) => `':(exclude)${path}'`).join(' ')}`)
}
// Root pathspecs, so that the undo is whole when it is run from a subfolder.
export const UNDO_COMMAND = 'git restore -- :/ && git clean -fd -- :/'

// The sections of the 0.x workspace templates (identical in 0.1, 0.2 and 0.3). A section with
// another name, or one whose text the project edited (legacy.mjs compares it with the released
// templates), is the project's own and moves; the template's own are kept in the log entry.
const STANDARDS_TEMPLATE_SECTIONS = ['Who owns what', 'STATUS.md', 'The task ledger', 'Plans', 'Commits', 'Quality gates']
// The anchors in standards.md that a link to the README's Manual checks still answers.
const MANUAL_CHECK_ANCHORS = ['quality-gates', 'manual-checks']
const AGENTS_TEMPLATE_SECTIONS = ['Start here, every session', 'Session protocol', 'Non-negotiables', 'Project rules', 'Orchestrated work', 'Working agreements']

// The git hooks that agent-ledger 0.1, 0.2 and 0.3 wrote, with {{dir}} for the workspace folder.
function legacyHook(comment, fix, call, what) {
  return `#!/bin/sh
# agent-ledger: ${comment}
# Do not bypass with --no-verify; ${fix}
for runtime in node bun "$HOME/.bun/bin/bun" /opt/homebrew/bin/node /usr/local/bin/node; do
  if command -v "$runtime" >/dev/null 2>&1; then
    exec "$runtime" {{dir}}/scripts/records.mjs ${call}
  fi
done
echo "agent-ledger: neither node nor bun was found, so this ${what} cannot be checked" >&2
exit 1
`
}

const LEGACY_HOOKS = {
  'pre-commit': [
    legacyHook('Shape of the records, and the commit gates when code changes ({{dir}}/standards.md).', 'fix the records or the code instead.', 'pre-commit', 'commit'),
    legacyHook('Shape of the project records on every commit ({{dir}}/standards.md#who-owns-what).', 'fix the records instead.', 'check', 'commit')
  ],
  'commit-msg': [legacyHook('Commit header and task trailer ({{dir}}/standards.md#commits).', 'fix the message or the ledger instead.', 'commit-msg "$1"', 'commit')],
  'pre-push': [legacyHook('No pushes straight to a protected branch (.agent-ledger.json).', 'push your branch and open a pull request.', 'pre-push "$@"', 'push')]
}

// The pointer blocks that 0.x added to the root AGENTS.md and CLAUDE.md.
const LEGACY_POINTERS = [
  `${POINTER_START}
## Build workspace

The build in this repository is run from [\`{{dir}}/\`]({{dir}}/README.md). Before any work, read [\`{{dir}}/AGENTS.md\`]({{dir}}/AGENTS.md) and [\`{{dir}}/STATUS.md\`]({{dir}}/STATUS.md), then run \`{{guard}} work\`. Before you stop, run \`{{guard}} handoff\`.
${POINTER_END}`,
  `${POINTER_START}
## Repository guard

Git hooks check every commit and push in this repository. Turn them on once per clone: \`git config core.hooksPath .githooks\`. \`{{guard}} work\` shows where the clone stands and which rules apply. Before you stop, run \`{{guard}} handoff\`. Never bypass a hook with \`--no-verify\`.
${POINTER_END}`
]

// ── Small helpers ─────────────────────────────────────────────────────────────────────

/** Runs git in the repository, with input on stdin when given; returns { status, stdout, stderr }. */
function runGit(root, args, input) {
  const result = spawnSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    input,
    maxBuffer: 1024 * 1024 * 1024,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe']
  })
  if (result.error) throw result.error
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

function gitOut(root, args) {
  const result = runGit(root, args)
  if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`)
  return result.stdout
}

/** The lines of a text as legacy.mjs reads them: BOM dropped, CRLF as LF, no line after a final newline. */
function sourceLines(text) {
  const lines = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

/** Lines without the blank lines at either end. */
function trimBlankLines(lines) {
  let start = 0
  let end = lines.length
  while (start < end && !lines[start].trim()) start += 1
  while (end > start && !lines[end - 1].trim()) end -= 1
  return lines.slice(start, end)
}

function isEmptyLegacyValue(value) {
  return EMPTY_VALUES.has(String(value ?? '').trim())
}

/** What a 0.x blocked task waits for, from the first "Waits for …" or "Blocked on …" phrase in its notes, or null. */
function waitingFromNotes(lines) {
  for (const line of lines) {
    const match = WAITING_PHRASE.exec(line)
    if (match) return match[1].trim()
  }
  return null
}

/** Today's date in the local time zone, as YYYY-MM-DD. */
export function localDate(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** Text in a fenced block that no line of it can close: the fence is longer than any backtick run inside. */
function fenced(text) {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length))
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return `${fence}\n${text}\n${fence}`
}

/** A minimal line diff: unchanged lines with two spaces, removed with "- ", added with "+ ". */
export function lineDiff(before, after) {
  const a = sourceLines(before)
  const b = sourceLines(after)
  const table = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0))
  for (let i = a.length - 1; i >= 0; i -= 1)
    for (let j = b.length - 1; j >= 0; j -= 1) table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1])
  const out = []
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      out.push(`  ${a[i]}`)
      i += 1
      j += 1
    } else if (i < a.length && (j === b.length || table[i + 1][j] >= table[i][j + 1])) {
      out.push(`- ${a[i]}`)
      i += 1
    } else {
      out.push(`+ ${b[j]}`)
      j += 1
    }
  }
  return out.join('\n')
}

/**
 * A path no file has, tracked, planned or on disk: the candidate, or it with -2, -3 … before .md.
 * taken holds lower-case paths, so two names that differ only in case cannot overwrite each other
 * on a file system that ignores case.
 */
function uniquePath(root, taken, candidate) {
  let path = candidate
  for (let count = 2; taken.has(path.toLowerCase()) || existsSync(join(root, path)); count += 1) path = candidate.replace(/\.md$/, `-${count}.md`)
  taken.add(path.toLowerCase())
  return path
}

/** The first sentence of a decision as its title: at most 100 characters, cut at a word. */
function decisionTitle(text) {
  const sentence = (text.match(/^(.+?[.!?])(?:\s|$)/)?.[1] ?? text).replace(/[.]$/, '').trim()
  if ([...sentence].length <= 100) return sentence || 'Decision'
  const cut = sentence.slice(0, 99)
  const space = cut.lastIndexOf(' ')
  return `${(space > 40 ? cut.slice(0, space) : cut).replace(/[\s,;:]+$/, '')}…`
}

// ── Links ─────────────────────────────────────────────────────────────────────────────

const INLINE_LINK =
  /!?\[((?:[^[\]\\]|\\.|\[[^\]]*\])*)\]\(\s*(<[^<>\n]*>|[^\s()<>]*(?:\([^\s()]*\)[^\s()]*)*)(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?\s*\)/dg
const REFERENCE_DEFINITION = /^ {0,3}\[[^\]]+\]:[ \t]*(<[^<>\n]*>|\S+)/d
const LINK_SCHEME = /^[a-z][a-z0-9+.-]*:/i

/** For each line, whether it is inside a fenced code block, fence lines included. */
function fencedLines(lines) {
  const result = []
  let open = null
  for (const line of lines) {
    if (open) {
      result.push(true)
      const close = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/)
      if (close && close[1][0] === open[0] && close[1].length >= open.length) open = null
      continue
    }
    const fence = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/)
    if (fence && !(fence[1][0] === '`' && fence[2].includes('`'))) {
      open = fence[1]
      result.push(true)
    } else result.push(false)
  }
  return result
}

/**
 * For each line, whether it is code: in a fenced block, fence lines included, or in an
 * indented code block (four spaces after a blank line, outside a list).
 */
function codeLines(lines) {
  const fenced = fencedLines(lines)
  const result = []
  let previousBlank = true
  let inCode = false
  let inList = false
  lines.forEach((line, index) => {
    if (fenced[index]) {
      result.push(true)
      previousBlank = false
      inCode = false
      return
    }
    if (!line.trim()) {
      result.push(inCode)
      previousBlank = true
      return
    }
    const indent = line.match(/^[ \t]*/)[0].replace(/\t/g, '    ').length
    if (indent >= 4 && (inCode || (previousBlank && !inList))) {
      result.push(true)
      inCode = true
      previousBlank = false
      return
    }
    inCode = false
    if (/^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/.test(line)) inList = true
    else if (indent === 0 && previousBlank) inList = false
    result.push(false)
    previousBlank = false
  })
  return result
}

/** A line with its inline code spans blanked out, at the same length. */
function maskCodeSpans(line) {
  let result = ''
  let rest = line
  for (;;) {
    const open = rest.match(/`+/)
    if (!open) return result + rest
    const after = rest.slice(open.index + open[0].length)
    const close = after.match(new RegExp(`(?<!\`)${open[0]}(?!\`)`))
    if (!close) return result + rest
    const end = open.index + open[0].length + close.index + open[0].length
    result += rest.slice(0, open.index) + ' '.repeat(end - open.index)
    rest = rest.slice(end)
  }
}

/** The link targets of a text outside code, as { line, start, end, raw } with 0-based lines. */
function linkTargets(text) {
  const lines = text.split('\n')
  const isCode = codeLines(lines.map((line) => line.replace(/\r$/, '')))
  const targets = []
  lines.forEach((line, index) => {
    if (isCode[index]) return
    const masked = maskCodeSpans(line.replace(/\r$/, ''))
    for (const match of masked.matchAll(INLINE_LINK)) {
      const [start, end] = match.indices[2]
      if (end > start) targets.push({ line: index, start, end, raw: line.slice(start, end) })
    }
    const definition = masked.match(REFERENCE_DEFINITION)
    if (definition) {
      const [start, end] = definition.indices[1]
      targets.push({ line: index, start, end, raw: line.slice(start, end) })
    }
  })
  return targets
}

const HTML_LINK = /<[a-z][a-z0-9-]*\s[^<>]*?(?<=\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+))/dgi

/** The href values of the HTML tags of a text outside code, as { line, raw } with 0-based lines. */
function htmlLinks(text) {
  const lines = text.split('\n').map((line) => line.replace(/\r$/, ''))
  const isCode = codeLines(lines)
  const links = []
  lines.forEach((line, index) => {
    if (isCode[index]) return
    for (const match of maskCodeSpans(line).matchAll(HTML_LINK)) {
      const [start, end] = match.indices[1] ?? match.indices[2] ?? match.indices[3]
      links.push({ line: index, raw: line.slice(start, end) })
    }
  })
  return links
}

/** The text with every link target replaced by a placeholder: what a link rewrite may not change. */
function maskLinkTargets(text) {
  const lines = text.split('\n')
  for (const target of linkTargets(text).reverse()) {
    const line = lines[target.line]
    lines[target.line] = `${line.slice(0, target.start)}\u0000${line.slice(target.end)}`
  }
  return lines.join('\n')
}

function decodePath(value) {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/** The repository path a link in fromFile points to, or null when it leaves the repository. */
function resolveTarget(fromFile, path) {
  const joined = path.startsWith('/') ? path.slice(1) : posix.join(posix.dirname(fromFile), path)
  const resolved = posix.normalize(joined || '.').replace(/(.)\/+$/, '$1')
  if (resolved === '..' || resolved.startsWith('../') || resolved.startsWith('/')) return null
  return resolved
}

/**
 * Rewrites the links of one piece of text. frame is the file the text was written in (its
 * links are relative to it), dest the file it is written to now. mapTarget(path, anchor)
 * returns null for a target that stays, { path, anchor, folder, note } for a new one, or
 * { unresolved } when there is none. Returns { text, links } with every changed or listed link.
 */
function rewriteLinks(text, frame, dest, mapTarget) {
  const lines = text.split('\n')
  const links = []
  // The target value as it reads from dest, or null when it stays; { unresolved } when there is none.
  const retarget = (value, angle) => {
    if (!value || value.startsWith('//') || LINK_SCHEME.test(value)) return null
    const hash = value.indexOf('#')
    const rawPath = hash === -1 ? value : value.slice(0, hash)
    const anchor = hash === -1 ? '' : decodePath(value.slice(hash + 1))
    if (rawPath === '' && frame === dest) return null
    const resolved = rawPath === '' ? frame : resolveTarget(frame, decodePath(rawPath))
    if (resolved === null) return null
    const mapped = mapTarget(resolved, anchor)
    if (mapped && mapped.unresolved) return { unresolved: mapped.unresolved }
    if (!mapped && frame === dest) return null
    const path = mapped ? mapped.path : resolved
    const newAnchor = mapped ? mapped.anchor : anchor
    let relativePath
    if (rawPath.startsWith('/')) relativePath = `/${path}`
    else {
      relativePath = posix.relative(posix.dirname(dest), path) || '.'
      if (mapped?.folder || relativePath === '.' || (!mapped && rawPath.endsWith('/'))) relativePath = `${relativePath.replace(/\/$/, '')}/`
    }
    if (!angle) relativePath = relativePath.replace(/ /g, '%20')
    return { rewritten: `${relativePath}${newAnchor ? `#${newAnchor}` : ''}`, mapped }
  }
  for (const target of linkTargets(text).reverse()) {
    const angle = target.raw.startsWith('<')
    const value = angle ? target.raw.slice(1, -1) : target.raw
    const result = retarget(value, angle)
    if (!result) continue
    if (result.unresolved) {
      links.push({ file: dest, line: target.line + 1, target: value, unresolved: result.unresolved })
      continue
    }
    const { rewritten, mapped } = result
    const replacement = angle ? `<${rewritten}>` : rewritten
    if (replacement === target.raw) continue
    const line = lines[target.line]
    lines[target.line] = `${line.slice(0, target.start)}${replacement}${line.slice(target.end)}`
    if (mapped) links.push({ file: dest, line: target.line + 1, target: value, rewritten, note: mapped.note ?? null })
  }
  links.reverse()
  // HTML links are listed, not rewritten.
  for (const link of htmlLinks(text)) {
    const result = retarget(link.raw.trim(), false)
    if (!result || (!result.unresolved && result.rewritten === link.raw.trim())) continue
    const unresolved = result.unresolved
      ? `an HTML link, which migrate does not rewrite: ${result.unresolved}`
      : `an HTML link, which migrate does not rewrite; change it to ${result.rewritten}`
    links.push({ file: dest, line: link.line + 1, target: link.raw, unresolved })
  }
  return { text: lines.join('\n'), links: links.sort((a, b) => a.line - b.line) }
}

// ── The plan ──────────────────────────────────────────────────────────────────────────

/** A reader over the planned tree, in the shape of treeReader(): the files that stay plus the planned ones. */
function plannedReader(root, files, contents) {
  const folders = new Set([''])
  for (const path of files) for (let slash = path.indexOf('/'); slash !== -1; slash = path.indexOf('/', slash + 1)) folders.add(path.slice(0, slash))
  const sorted = [...files].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const key = (path) => String(path).replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '')
  return {
    list(prefix = '') {
      const folder = key(prefix)
      const start = folder === '' ? '' : `${folder}/`
      return sorted.filter((path) => path.startsWith(start))
    },
    read(path) {
      const name = key(path)
      if (!files.has(name)) return null
      if (contents.has(name)) return contents.get(name)
      try {
        return readFileSync(join(root, name), 'utf8')
      } catch {
        return null
      }
    },
    exists(path) {
      const name = key(path)
      return files.has(name) || folders.has(name)
    }
  }
}

/**
 * Removes count lines at start, and at the join the blank lines the removal doubled, so that
 * the text around it keeps one blank line between its parts. No other line is touched.
 */
function cutLines(lines, start, count) {
  lines.splice(start, count)
  if (start === 0) while (lines.length > 0 && !lines[0].trim()) lines.shift()
  else while (start < lines.length && !lines[start].trim() && !lines[start - 1].trim()) lines.splice(start, 1)
}

/** Lines without the blank lines at the end. */
function trimEndBlankLines(lines) {
  const out = [...lines]
  while (out.length > 0 && !out[out.length - 1].trim()) out.pop()
  return out
}

/** Removes every block from a line that starts with startMark to one that starts with endMark; returns the blocks, with their line. */
function cutBlocks(lines, startMark, endMark) {
  const blocks = []
  for (;;) {
    const start = lines.findIndex((line) => line.trim().startsWith(startMark))
    if (start === -1) break
    let end = lines.findIndex((line, index) => index > start && line.trim().startsWith(endMark))
    if (end === -1) end = start
    blocks.push({ text: lines.slice(start, end + 1).join('\n'), at: start })
    cutLines(lines, start, end - start + 1)
  }
  return blocks
}

/** Removes every 0.x pointer block; returns the lines without them and the blocks removed, with their line. */
function removePointers(text) {
  const lines = sourceLines(text)
  const blocks = cutBlocks(lines, POINTER_START, POINTER_END)
  return { lines, blocks }
}

/** A file's newline style: whether it starts with a byte order mark and whether its lines end in CRLF. */
function lineStyle(text) {
  const crlf = text.match(/\r\n/g)?.length ?? 0
  const lf = text.match(/(?<!\r)\n/g)?.length ?? 0
  return { bom: text.startsWith('\uFEFF'), crlf: crlf > lf }
}

/** Text written in a file's newline style. */
function withLineStyle(text, style) {
  const lines = style.crlf ? text.replace(/\r?\n/g, '\r\n') : text
  return style.bom && !lines.startsWith('\uFEFF') ? `\uFEFF${lines}` : lines
}

/** The 1.0 configuration for a 0.x one, and the keys that have no 1.0 meaning. */
export function convertConfig(legacy) {
  const config = { version: 2, dir: legacy.dir }
  const unmapped = {}
  const known = new Set(['version', 'mode', 'dir', 'aiAttribution', 'codePaths', 'gates', 'commitStyle', 'branches', 'requirePushed', 'agent'])
  if ('aiAttribution' in legacy) config.aiAttribution = legacy.aiAttribution
  if ('commitStyle' in legacy) config.commitStyle = legacy.commitStyle
  if ('codePaths' in legacy) config.codePaths = legacy.codePaths
  const section = (name, keys, convert) => {
    if (!(name in legacy)) return
    const value = legacy[name]
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      unmapped[name] = value
      return
    }
    for (const [key, item] of Object.entries(value)) {
      if (keys.includes(key)) convert(key, item)
      else unmapped[`${name}.${key}`] = item
    }
  }
  section('branches', ['protected', 'pattern'], (key, value) => {
    config[key === 'protected' ? 'protected' : 'branchPattern'] = value
  })
  if ('requirePushed' in legacy) config.requirePushed = legacy.requirePushed
  section('gates', ['commit', 'verify'], (key, value) => {
    config.gates ??= {}
    config.gates[key] = value
  })
  section('agent', ['deny'], (key, value) => {
    config.agent = { deny: value }
  })
  for (const [key, value] of Object.entries(legacy)) if (!known.has(key)) unmapped[key] = value
  return { config, unmapped }
}

/**
 * Plans the migration of the 0.x workspace in the repository at root. Reads only.
 * options: { force, today, lane, guardPath, testDropLine } (testDropLine drops one line from
 * the planned files before the content check, for the test that proves a loss is caught).
 * Returns { writes, deletes, renames, executable, logEntry, report, problems, refusals }:
 * writes is a Map of path → text, problems the 1.0 problems of the result, refusals the
 * reasons it cannot run at all. Paths are POSIX and relative to root.
 */
export function planMigration(root, options = {}) {
  const plan = {
    writes: new Map(),
    deletes: [],
    renames: [],
    executable: new Set(),
    logEntry: null,
    report: { created: [], changed: [], deleted: [], renamed: [], warnings: [], links: [], waiting: [], laneGiven: [], laneFromBranch: [], lane: null, unmappedKeys: [], attributes: [], agentHooks: null, gitLfs: [], commitCommand: COMMIT_COMMAND, counts: {} },
    problems: [],
    refusals: []
  }
  const refuse = (message, detail = '') => plan.refusals.push({ message, detail })

  // 1. What stops it before anything is read.
  if (existsSync(join(root, CONFIG_FILE))) {
    refuse(`${CONFIG_FILE} exists: this repository is already migrated to ResaLedger 1.0`)
    return plan
  }
  // Untracked files count even when status.showUntrackedFiles hides them: the undo command would delete them.
  const status = runGit(root, ['status', '--porcelain', '--untracked-files=all'])
  if (status.status !== 0) {
    refuse(`git status failed: ${status.stderr.trim()}`)
    return plan
  }
  // Git LFS's own hooks may lie untracked in .githooks/: its pre-push is replaced, the others are left out of the commit.
  const untrackedLfsName = (line) => {
    const name = line.startsWith(`?? ${HOOKS_FOLDER}/`) ? line.slice(`?? ${HOOKS_FOLDER}/`.length) : null
    return GIT_LFS_HOOKS.includes(name) ? name : null
  }
  // A link to nothing in place of one of Git LFS's hooks cannot be read, so it is refused by name.
  const isDangling = (line) => {
    const name = untrackedLfsName(line)
    return name !== null && lstatSync(join(root, HOOKS_FOLDER, name)).isSymbolicLink() && !existsSync(join(root, HOOKS_FOLDER, name))
  }
  const isUntrackedLfs = (line) => {
    const name = untrackedLfsName(line)
    if (name === null || isDangling(line) || !statSync(join(root, HOOKS_FOLDER, name)).isFile()) return false
    return isGitLfsHook(name, readFileSync(join(root, HOOKS_FOLDER, name), 'utf8'))
  }
  const statusLines = status.stdout.split('\n').filter(Boolean)
  for (const line of statusLines.filter(isDangling)) {
    refuse(`${line.slice(3)} is a symbolic link to a file that does not exist, so migrate cannot tell whether it is Git LFS's hook; remove the link or replace it with the hook itself`)
  }
  const untrackedLfs = statusLines.filter(isUntrackedLfs).map((line) => line.slice(3))
  const left = untrackedLfs.filter((path) => !HOOK_NAMES.includes(path.slice(HOOKS_FOLDER.length + 1)))
  plan.report.commitCommand = commitCommand(left)
  const others = statusLines.filter((line) => !isUntrackedLfs(line) && !isDangling(line))
  if (others.length > 0) {
    refuse('the working tree has uncommitted changes; commit or stash them first, so the migration is one reviewable change', others.slice(0, 20).join('\n') + (others.length > 20 ? `\n… and ${others.length - 20} more` : ''))
  }
  const legacy = readLegacyWorkspace(root)
  for (const item of legacy.problems) {
    if (item.file === LEGACY_CONFIG_FILE || item.message === INVALID_UTF8) refuse(`${item.file}${item.line ? `:${item.line}` : ''}: ${item.message}`)
    else if (/^(is missing|the workspace folder is missing)$/.test(item.message)) refuse(`${item.file}: ${item.message}; every 0.x workspace has it, so migrate cannot convert this one`)
    else plan.report.warnings.push(`${item.file}${item.line ? `:${item.line}` : ''}: ${item.message}`)
  }
  const dir = legacy.dir
  if (dir && !isSafeFolderPath(dir)) {
    refuse(`${LEGACY_CONFIG_FILE}: "dir" is ${JSON.stringify(dir)}; ResaLedger 1.0 pastes it into the git hooks, so it must be ${SAFE_FOLDER_RULE}. Rename the folder and "dir" in a commit of their own, then migrate`)
    return plan
  }
  if (dir) {
    for (const name of HOOK_NAMES) {
      const path = `${HOOKS_FOLDER}/${name}`
      if (!existsSync(join(root, path))) continue
      const text = readFileSync(join(root, path), 'utf8').replace(/\r\n?/g, '\n')
      // The guard runs Git LFS's pre-push (spec 9), so the 1.0 hook replaces it.
      if (isGitLfsHook(name, text)) {
        plan.report.gitLfs.push(path)
        continue
      }
      const known = (LEGACY_HOOKS[name] ?? []).map((template) => template.replaceAll('{{dir}}', dir))
      if (known.some((template) => template.trimEnd() === text.trimEnd()) || renderHook(name, dir).trimEnd() === text.trimEnd()) continue
      if (options.force) plan.report.warnings.push(`${path} was changed by hand; --force replaces it with the 1.0 hook`)
      else refuse(`${path} differs from the hook agent-ledger 0.x wrote, so it was changed by hand; move the change elsewhere, or run again with --force to replace it`, lineDiff(known[0], text))
    }
  }
  const guardPath = options.guardPath ?? BUILT_GUARD
  if (!existsSync(guardPath)) refuse(`the built guard ${guardPath} is missing; build it with "node scripts/bundle.mjs"`)
  if (plan.refusals.length > 0) return plan

  // 2. The new files, as pieces of text with the file their links are relative to.
  const today = options.today ?? localDate()
  const lane = options.lane === undefined ? currentBranch(root) : options.lane
  plan.report.lane = lane
  const unmerged = unmergedBranches(root)
  const namedBy = branchesNamingTasks(root, unmerged)
  const tracked = new Set(gitOut(root, ['ls-files', '-z']).split('\0').filter(Boolean))
  const sources = legacy.sources
  const files = Object.fromEntries(Object.entries(LEGACY_FILES).map(([name, path]) => [name, `${dir}/${path}`]))
  const planned = new Map() // path → [{ text, frame }]
  const taken = new Set([...tracked].map((path) => path.toLowerCase()))
  // Every other file read as text that a write may come from, with the line of its first byte that is not UTF-8.
  const invalidText = new Map()
  const readSource = (path) => {
    const { text, invalidLine } = readSourceText(join(root, path))
    if (invalidLine !== null) invalidText.set(path, invalidLine)
    return text
  }
  const put = (path, segments, executable = false) => {
    planned.set(path, segments)
    if (executable) plan.executable.add(path)
  }
  const logLines = [] // the migration log entry's sections
  const styles = new Map() // path → the newline style of a file rebuilt from its own text

  // Tasks.
  const taskFiles = new Map() // ledger anchor → task file
  for (const task of legacy.ledger.tasks) {
    const attached = task.attached.map(({ name, index }) => ({ name, line: task.extra[index] }))
    const attachedAt = new Set(task.attached.map(({ index }) => index))
    const extra = task.extra.filter((_, index) => !attachedAt.has(index))
    const doing = task.fields.Status === 'doing'
    const notes = [
      ...(isEmptyLegacyValue(task.fields.Notes) ? [] : [task.fields.Notes]),
      ...attached.filter((item) => item.name === 'Notes').map((item) => item.line.trim())
    ]
    const out = [`# ${task.id} ${task.title}`.trimEnd(), '']
    for (const [name, value] of Object.entries(task.fields)) {
      if (name === 'Notes') continue
      out.push(value ? `- ${name}: ${value}` : `- ${name}:`)
      for (const item of attached) if (item.name === name) out.push(item.line)
      if (name === 'Status' && doing && !('Lane' in task.fields)) {
        const branches = [...(namedBy.get(task.id) ?? [])].sort()
        if (branches.length === 1) {
          out.push(`- Lane: ${branches[0]}`)
          plan.report.laneFromBranch.push({ id: task.id, lane: branches[0] })
        } else {
          if (lane) {
            out.push(`- Lane: ${lane}`)
            plan.report.laneGiven.push(task.id)
          } else plan.report.warnings.push(`${task.id} is doing, and HEAD is detached, so it has no lane; add "- Lane: <branch>" to its task file`)
          if (branches.length > 1) plan.report.warnings.push(sharedTaskWarning(task.id, branches, lane))
        }
      }
      // 1.0 asks a blocked task what it waits for; 0.x said it in the notes, which stay as they are.
      if (name === 'Status' && value === 'blocked' && !('Waiting for' in task.fields)) {
        const waiting = waitingFromNotes(notes)
        if (waiting) {
          out.push(`- Waiting for: ${waiting}`)
          plan.report.waiting.push({ id: task.id, value: waiting })
        }
      }
    }
    const rest = trimBlankLines(extra)
    if (doing) {
      if (notes.length > 0) out.push('', '## Handoff', '', ...notes)
      if (rest.length > 0) out.push('', '## Notes', '', ...rest)
    } else {
      const all = [...notes, ...(notes.length > 0 && rest.length > 0 ? [''] : []), ...rest]
      if (all.length > 0) out.push('', '## Notes', '', ...all)
    }
    const id = /^[A-Za-z0-9._-]+$/.test(task.id) ? task.id : task.id.replace(/[^A-Za-z0-9._-]+/g, '-') || 'task'
    const path = uniquePath(root, taken, taskFileName(dir, id, task.title))
    put(path, [{ text: `${out.join('\n')}\n`, frame: files.ledger }])
    taskFiles.set(task.anchor, path)
  }
  const ledgerKept = [legacy.ledger.preamble]
  for (const phase of legacy.ledger.phases) ledgerKept.push(`${'#'.repeat(phase.level)} ${phase.heading}${phase.text ? `\n\n${phase.text}` : ''}`)
  if (ledgerKept.some(Boolean)) logLines.push(`## The ledger's preamble and phases\n\nFrom \`${files.ledger}\`:\n\n${fenced(ledgerKept.filter(Boolean).join('\n\n'))}`)

  // Log entries.
  const logFiles = new Map() // log anchor → log file
  for (const entry of legacy.log.entries) {
    const slug = slugify(entry.title.replace(/\s*\([^()]*\)\s*$/, '')) || 'entry'
    const path = uniquePath(root, taken, `${dir}/log/${entry.date}-${slug}.md`)
    put(path, [{ text: `# ${entry.heading}\n${entry.body ? `\n${entry.body}\n` : ''}`, frame: files.log }])
    logFiles.set(entry.anchor, path)
  }
  if (legacy.log.preamble) logLines.push(`## The log's preamble\n\nFrom \`${files.log}\`:\n\n${fenced(legacy.log.preamble)}`)

  // Decisions.
  const decisions = legacy.decisions
  const decisionFiles = []
  const columns = decisionColumns(decisions.header?.cells ?? [])
  for (const row of decisions.rows) {
    const text = row.decision
    const date = DATE.test(row.date) ? row.date : 'undated'
    const path = uniquePath(root, taken, `${dir}/decisions/${date}-${slugify(text) || 'decision'}.md`)
    const out = [`# ${decisionTitle(text)}`, '', `- Date: ${row.date || '—'}`, `- Decided by: ${row.decidedBy || '—'}`, '- Status: accepted']
    if (text) out.push('', text)
    const extra = decisionExtraCells(row.cells, decisions.header?.cells ?? [], columns)
    if (extra.length > 0) out.push('', ...extra)
    put(path, [{ text: `${out.join('\n')}\n`, frame: files.decisions }])
    decisionFiles.push({ date: row.date, path })
  }
  const around = [decisions.preamble, decisions.trailing].filter(Boolean)
  if (around.length > 0) logLines.push(`## The decision table's surrounding text\n\nFrom \`${files.decisions}\`, before and after the table:\n\n${fenced(around.join('\n\n'))}`)

  // The status file, word for word.
  logLines.push(`## The 0.x status file\n\n\`${files.status}\` as it was:\n\n${fenced(sourceLines(sources.get(files.status)).join('\n'))}`)

  // standards.md and the workspace AGENTS.md: template sections to the log, the project's own move.
  // A template section the project edited counts as its own, so its rules stay where agents read them.
  const edited = { agents: new Set(), standards: new Set() }
  for (const [name, destination] of [
    ['agents', 'AGENTS.md'],
    ['standards', files.readme]
  ])
    for (const [key, section] of legacy[name].sections) {
      if (!editedLegacyTemplateSection(name, key, section.text, dir)) continue
      edited[name].add(key)
      plan.report.warnings.push(
        `${files[name]}: the section "${key}" came from the 0.x template and has project edits, so it moves to ${destination}; review it, since it may describe 0.x commands`
      )
    }
  const isTemplate = (name, templateSections) => (key) => templateSections.includes(key) && !edited[name].has(key)
  const agentsTemplate = isTemplate('agents', AGENTS_TEMPLATE_SECTIONS)
  const standardsTemplate = isTemplate('standards', STANDARDS_TEMPLATE_SECTIONS)
  const templateText = (parsed, isTemplateSection, keep) => {
    const parts = []
    if (parsed.title) parts.push(`# ${parsed.title.text}`)
    if (parsed.preamble) parts.push(parsed.preamble)
    for (const [key, section] of parsed.sections) {
      if (!isTemplateSection(key) || (keep && keep(key))) continue
      parts.push(`${'#'.repeat(section.level)} ${section.heading}${section.text ? `\n\n${section.text}` : ''}`)
    }
    return parts.join('\n\n')
  }
  const ownSections = (parsed, isTemplateSection) => [...parsed.sections].filter(([key]) => !isTemplateSection(key)).map(([, section]) => section)
  const sectionText = (section) => `${'#'.repeat(section.level)} ${section.heading}${section.text ? `\n\n${section.text}` : ''}`

  const projectRules = legacyProjectRules(legacy.agents)
  const rulesArePlaceholder = projectRules === null || projectRules.split('\n').filter((line) => line.trim()).every((line) => line.includes(LEGACY_MARKER))
  const movedAgents = [...(rulesArePlaceholder ? [] : [legacy.agents.sections.get('Project rules')]), ...ownSections(legacy.agents, agentsTemplate)]
  const standardsKept = templateText(legacy.standards, standardsTemplate)
  const agentsKept = templateText(legacy.agents, agentsTemplate, (key) => key === 'Project rules' && !rulesArePlaceholder)
  const templateLog = []
  if (standardsKept) templateLog.push(`### \`${files.standards}\`\n\n${fenced(standardsKept)}`)
  if (agentsKept) templateLog.push(`### \`${files.agents}\`\n\n${fenced(agentsKept)}`)
  if (templateLog.length > 0)
    logLines.push(`## The 0.x template sections\n\nThe sections that agent-ledger's templates wrote, which ResaLedger replaces: the format reference ships with the package, and the protocol is the managed block in the root \`AGENTS.md\`.\n\n${templateLog.join('\n\n')}`)

  // The README.
  const readmeLines = sourceLines(sources.get(files.readme))
  const goal = legacy.readme.sections.get('What is being built')
  if (goal) readmeLines[goal.line - 1] = `${'#'.repeat(goal.level)} Goal`
  const readmeText = readmeLines.map((line) => line.replaceAll(LEGACY_MARKER, MARKER))
  const readmeSegments = [{ text: trimEndBlankLines(readmeText).join('\n'), frame: files.readme }]
  styles.set(files.readme, lineStyle(sources.get(files.readme)))
  if (!legacy.readme.sections.has('Manual checks')) {
    const gates = legacyManualGates(legacy.standards)
    let manual
    if (gates && gates.items.length > 0) manual = gates.text
    else if (!gates || gates.other.includes(LEGACY_MARKER)) manual = null
    else manual = trimBlankLines(gates.other.split('\n').filter((line) => !/^The last gate is always the same/.test(line))).join('\n') || null
    manual ??= `${MARKER}: the checks that need eyes or judgement, each with what is compared and what passes, or "None".`
    readmeSegments.push({ text: `\n\n## Manual checks\n\n${manual}`, frame: files.standards })
  }
  for (const section of ownSections(legacy.standards, standardsTemplate)) readmeSegments.push({ text: `\n\n${sectionText(section)}`, frame: files.standards })
  const atMigration = ['Phase', 'Waiting for the owner']
    .map((name) => ({ name, text: legacy.status.sections.get(name)?.text ?? '' }))
    .filter((part) => part.text)
  if (atMigration.length > 0) {
    const parts = atMigration.map((part) => `### ${part.name}\n\n${part.text}`)
    readmeSegments.push({
      text: `\n\n## At migration\n\nThe state on ${today}, when this workspace moved from agent-ledger 0.x to ResaLedger 1.0, from its status file.\n\n${parts.join('\n\n')}`,
      frame: files.status
    })
  }
  readmeSegments.push({ text: '\n', frame: null })
  put(files.readme, readmeSegments)

  // The root AGENTS.md and CLAUDE.md.
  const pointerTemplates = LEGACY_POINTERS.map((template) => template.replaceAll('{{dir}}', dir).replaceAll('{{guard}}', `node ${dir}/scripts/records.mjs`))
  const editedPointers = []
  const checkPointers = (file, blocks) => {
    for (const block of blocks) if (!pointerTemplates.includes(block.text)) editedPointers.push({ file, text: block.text })
  }
  const block = agentsBlock(dir)
  const agentsPath = realRelative(root, 'AGENTS.md')
  if (agentsPath === null) refuse('AGENTS.md is a link to a file outside the repository; migrate does not write there')
  else {
    const existing = existsSync(join(root, agentsPath)) ? readSource(agentsPath) : ''
    const { lines, blocks } = removePointers(existing)
    checkPointers('AGENTS.md', blocks)
    cutBlocks(lines, MANAGED_START, MANAGED_END)
    const kept = trimEndBlankLines(lines).join('\n')
    styles.set(agentsPath, lineStyle(existing))
    const segments = []
    if (kept) segments.push({ text: kept, frame: agentsPath })
    for (const section of movedAgents) segments.push({ text: `${segments.length > 0 ? '\n\n' : ''}${sectionText(section)}`, frame: files.agents })
    segments.push({ text: `${segments.length > 0 ? '\n\n' : ''}${block}\n`, frame: null })
    put(agentsPath, segments)
  }
  const claude = claudeFile(root, agentsPath)
  if (claude?.warning) plan.report.warnings.push(claude.warning)
  else if (claude) {
    const claudePath = claude.path
    const claudeText = readSource(claudePath)
    const { lines, blocks } = removePointers(claudeText)
    checkPointers('CLAUDE.md', blocks)
    let out = lines
    if (!hasAgentsImport(lines)) {
      const at = blocks.length > 0 ? blocks[0].at : lines.length
      const before = trimEndBlankLines(lines.slice(0, at))
      const after = lines.slice(at)
      while (after.length > 0 && !after[0].trim()) after.shift()
      out = [...before, ...(before.length > 0 ? [''] : []), '@AGENTS.md', ...(after.length > 0 ? ['', ...after] : [])]
    }
    const text = `${trimEndBlankLines(out).join('\n')}\n`
    const style = lineStyle(claudeText)
    styles.set(claudePath, style)
    if (blocks.length > 0 || withLineStyle(text, style) !== claudeText) put(claudePath, [{ text, frame: claudePath }])
  }
  if (editedPointers.length > 0) {
    plan.report.warnings.push(`the 0.x pointer block in ${[...new Set(editedPointers.map((item) => item.file))].join(' and ')} was changed by hand; it is removed and kept word for word in the migration's log entry`)
    logLines.push(`## Pointer blocks changed by hand\n\n${editedPointers.map((item) => `In \`${item.file}\`:\n\n${fenced(item.text)}`).join('\n\n')}`)
  }

  // .claude/settings.json: the hook commands name the agent in 1.0.
  const settingsPath = '.claude/settings.json'
  if (existsSync(join(root, settingsPath))) {
    const text = readSource(settingsPath)
    let valid = true
    try {
      JSON.parse(text)
    } catch {
      valid = false
      plan.report.warnings.push(`${settingsPath} is not valid JSON, so its hook commands were not changed; change "records.mjs\\" hook <event>" to "records.mjs\\" hook claude <event>" by hand`)
    }
    if (valid) {
      const updated = text.replace(/(records\.mjs(?:\\")?) hook (?!claude\b)(session-start|pre-tool|stop)\b/g, '$1 hook claude $2')
      if (updated !== text) put(settingsPath, [{ text: updated, frame: null }])
    }
  }

  // The git hooks, the guard and .gitattributes.
  for (const name of HOOK_NAMES) put(`${HOOKS_FOLDER}/${name}`, [{ text: renderHook(name, dir), frame: null }], true)
  const oldGuard = `${dir}/scripts/records.mjs`
  if (existsSync(join(root, oldGuard)) && !LEGACY_GUARD_VERSION.test(sourceLines(readFileSync(join(root, oldGuard), 'utf8')).slice(0, 5).join('\n')))
    plan.report.warnings.push(
      `${oldGuard} has no "// agent-ledger 0.x.y" version line near its top, which every released 0.x guard has, so it was changed by hand or is not agent-ledger's guard; it is replaced with the 1.0 guard, and the old one stays in git history`
    )
  put(oldGuard, [{ text: readFileSync(guardPath, 'utf8'), frame: null }], true)
  // The union rules go, and the hooks get LF line ends, also under Git for Windows.
  const attributesText = existsSync(join(root, GITATTRIBUTES_FILE)) ? readSource(GITATTRIBUTES_FILE) : null
  const attributeLines = attributesText === null ? [] : sourceLines(attributesText)
  const union = new Set([`${dir}/work/log.md merge=union`, `${dir}/DECISIONS.md merge=union`, UNION_COMMENT])
  // A rule for the old configuration file names the new one, so export-ignore and the like still hold.
  let cut = false
  attributeLines.forEach((line, index) => {
    const rule = line.match(/^(\s*)(\/?)(\S+)(.*)$/)
    if (!rule || rule[3].startsWith('#')) return
    if (rule[3] === LEGACY_CONFIG_FILE) {
      attributeLines[index] = `${rule[1]}${rule[2]}${CONFIG_FILE}${rule[4]}`
      plan.report.attributes.push({ line: index + 1, from: line, to: attributeLines[index] })
      cut = true
    } else if (rule[3].includes(LEGACY_CONFIG_FILE))
      plan.report.warnings.push(
        `${GITATTRIBUTES_FILE}:${index + 1}: the pattern "${rule[2]}${rule[3]}" contains ${LEGACY_CONFIG_FILE}, so migrate left the line as it is; change it by hand if it should name ${CONFIG_FILE}`
      )
  })
  for (let at = attributeLines.findIndex((line) => union.has(line.trim())); at !== -1; at = attributeLines.findIndex((line) => union.has(line.trim()))) {
    cutLines(attributeLines, at, 1)
    cut = true
  }
  const kept = trimEndBlankLines(attributeLines)
  const attributes = withHooksEolRule(kept.length === 0 ? null : `${kept.join('\n')}\n`)
  if (attributesText === null || cut || !hasHooksEolRule(attributesText)) {
    put(GITATTRIBUTES_FILE, [{ text: attributes, frame: null }])
    if (attributesText !== null) styles.set(GITATTRIBUTES_FILE, lineStyle(attributesText))
  }

  // The configuration.
  const { config: newConfig, unmapped } = convertConfig(legacy.config)
  // 1.0's base defaults to main; a repository without main gets the remote's default branch, or master.
  const base = detectBase(root)
  if (base) {
    newConfig.base = base
    plan.report.warnings.push(`there is no branch main, so "base" is set to "${base}" in ${CONFIG_FILE}`)
  }
  const configText = `${JSON.stringify(newConfig, null, 2)}\n`
  put(CONFIG_FILE, [{ text: configText, frame: null }])
  plan.renames.push({ from: LEGACY_CONFIG_FILE, to: CONFIG_FILE })
  plan.report.unmappedKeys = Object.keys(unmapped)
  if (plan.report.unmappedKeys.length > 0) {
    plan.report.warnings.push(`${LEGACY_CONFIG_FILE} has keys with no 1.0 meaning, kept in the migration's log entry: ${plan.report.unmappedKeys.join(', ')}`)
    logLines.push(`## Configuration keys with no 1.0 meaning\n\nFrom \`${LEGACY_CONFIG_FILE}\`:\n\n${fenced(JSON.stringify(unmapped, null, 2))}`)
  }

  // The migration's log entry.
  const logPath = uniquePath(root, taken, `${dir}/log/${today}-migrated-to-resaledger-1-0.md`)
  const logText = `# ${today} · Migrated to ResaLedger 1.0

This workspace moved from agent-ledger 0.x to ResaLedger 1.0 with \`npx resaledger migrate\`: one file per task, decision and log entry, the status file's lasting facts in the README, and the protocol in the root \`AGENTS.md\`. The 0.x files are in git history before this change. Below, word for word, is the 0.x text that has no other place in 1.0.

${logLines.join('\n\n')}
`
  put(logPath, [{ text: logText, frame: null }])
  plan.logEntry = { path: logPath, text: logText }

  // What goes.
  for (const name of ['ledger', 'log', 'decisions', 'status', 'standards', 'agents']) plan.deletes.push(files[name])
  // Only a tracked stamp is removed: the undo command cannot bring back a file git does not have.
  const verified = `${dir}/work/verified.json`
  if (tracked.has(verified)) plan.deletes.push(verified)
  else if (existsSync(join(root, verified))) plan.report.warnings.push(`${verified} is not tracked, so migrate leaves it; 1.0 does not read it, and you can delete it`)

  // 3. The content check, before any link changes: every non-empty old line is in a new file.
  if (options.testDropLine !== undefined) dropLine(planned, options.testDropLine)
  // Only the new Markdown files count: a line found in the guard's code would prove nothing.
  const output = [...planned].filter(([path]) => MARKDOWN.test(path)).flatMap(([, segments]) => segments.map((segment) => segment.text))
  const checked = checkedLines(legacy, files)
  const lost = lostLegacyLines(checked.lines.join('\n'), output)
  for (const item of lost) {
    const origin = checked.origins[item.line - 1]
    refuse(`${origin.file}:${origin.line}: this line of the 0.x records is not in any new file: ${origin.text.trim()}`)
  }
  if (plan.refusals.length > 0) return plan

  // 4. Links into the removed files, in every Markdown file that stays or is new.
  const removed = new Set([...plan.deletes, LEGACY_CONFIG_FILE])
  const finalFiles = new Set([...tracked].filter((path) => !removed.has(path)))
  for (const path of planned.keys()) finalFiles.add(path)
  const before = plannedReader(root, tracked, new Map())
  const after = plannedReader(root, finalFiles, new Map())
  const folder = (path) => (after.exists(path) ? { path, anchor: '', folder: true } : null)
  const movedStandards = ownSections(legacy.standards, standardsTemplate).map((section) => headingAnchor(section.heading))
  const mapTarget = (path, anchor) => {
    if (path === files.ledger) {
      if (anchor && taskFiles.has(anchor)) return { path: taskFiles.get(anchor), anchor: '' }
      if (!folder(`${dir}/tasks`)) return { unresolved: 'there are no task files' }
      return { ...folder(`${dir}/tasks`), note: anchor ? `#${anchor} is not a task; the link goes to the tasks folder` : null }
    }
    if (path === files.log) {
      if (anchor && logFiles.has(anchor)) return { path: logFiles.get(anchor), anchor: '' }
      return { ...folder(`${dir}/log`), note: anchor ? `#${anchor} is not a log entry; the link goes to the log folder` : null }
    }
    if (path === files.decisions) {
      const match = anchor ? decisionFiles.filter((item) => anchor.startsWith(item.date)) : []
      if (match.length === 1) return { path: match[0].path, anchor: '', note: `#${anchor} matched the decision of ${match[0].date}` }
      if (!folder(`${dir}/decisions`)) return { unresolved: 'there are no decision files' }
      return { ...folder(`${dir}/decisions`), note: anchor ? `#${anchor} names no single decision; the link goes to the decisions folder` : null }
    }
    if (path === files.status) return { path: files.readme, anchor: '', note: anchor ? `#${anchor} is dropped: the status file's facts are in the README` : null }
    if (path === files.standards) {
      if (movedStandards.includes(anchor)) return { path: files.readme, anchor }
      const precise = !anchor || MANUAL_CHECK_ANCHORS.includes(anchor)
      return { path: files.readme, anchor: 'manual-checks', note: precise ? null : `#${anchor} is not a manual check; the link goes to the README's Manual checks` }
    }
    if (path === files.agents) {
      const moved = movedAgents.map((section) => headingAnchor(section.heading))
      return { path: agentsPath ?? 'AGENTS.md', anchor: moved.includes(anchor) ? anchor : '', note: anchor && !moved.includes(anchor) ? `#${anchor} is dropped: the workspace rules are in the root AGENTS.md` : null }
    }
    if (path === LEGACY_CONFIG_FILE) return { path: CONFIG_FILE, anchor: '' }
    if (before.exists(path) && !after.exists(path)) return { unresolved: `${path} is removed by the migration` }
    return null
  }
  const final = new Map()
  for (const path of [...finalFiles].sort()) {
    if (!MARKDOWN.test(path)) continue
    if (!planned.has(path)) {
      const full = join(root, path)
      if (!existsSync(full) || lstatSync(full).isSymbolicLink() || !statSync(full).isFile()) continue
    }
    const segments = planned.get(path) ?? [{ text: readSource(path), frame: path }]
    let changed = false
    const texts = segments.map((segment) => {
      if (segment.frame === null) return segment.text
      const result = rewriteLinks(segment.text, segment.frame, path, mapTarget)
      if (maskLinkTargets(result.text) !== maskLinkTargets(segment.text)) {
        refuse(`rewriting the links of ${path} would change more than link targets; this is a bug in resaledger, please report it`)
        return segment.text
      }
      plan.report.links.push(...result.links)
      if (result.text !== segment.text) changed = true
      return result.text
    })
    if (planned.has(path) || changed) final.set(path, texts.join(''))
  }
  for (const [path, segments] of planned) if (!final.has(path)) final.set(path, segments.map((segment) => segment.text).join(''))
  for (const [path, style] of styles) if (final.has(path)) final.set(path, withLineStyle(final.get(path), style))
  if (plan.refusals.length > 0) return plan

  // 5. The result.
  for (const [path, text] of [...final].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (existsSync(join(root, path))) {
      if (readFileSync(join(root, path), 'utf8') === text) continue
      plan.report.changed.push(path)
    } else if (!plan.renames.some(({ to }) => to === path)) plan.report.created.push(path)
    plan.writes.set(path, text)
  }
  for (const path of plan.executable) if (!plan.writes.has(path)) plan.executable.delete(path)
  plan.deletes = [...new Set(plan.deletes)].filter((path) => existsSync(join(root, path))).sort()
  plan.report.deleted = plan.deletes
  plan.report.renamed = plan.renames.map(({ from, to }) => `${from} → ${to}`)
  plan.report.counts = { tasks: legacy.ledger.tasks.length, logEntries: legacy.log.entries.length, decisions: decisions.rows.length }
  plan.report.warnings.push(...unmergedBranchWarnings(unmerged, dir))
  // The agents whose hook configuration holds ResaLedger's hooks afterwards, against those init would set up.
  const configured = AGENT_NAMES.filter((agent) => {
    const path = agentConfigFile(agent)
    const text = final.get(path) ?? (existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : '')
    return isLedgerHookCommand(text)
  })
  const missing = detectAgents(root).filter((agent) => !configured.includes(agent))
  if (missing.length > 0) plan.report.agentHooks = { agents: missing, example: false }
  else if (configured.length === 0) plan.report.agentHooks = { agents: ['claude'], example: true }

  // 6. Every write and deletion must stay inside what git tracks, so that the commit holds it
  // and the undo command brings back what was there.
  for (const [path, line] of invalidText)
    if (plan.writes.has(path) || plan.deletes.includes(path)) refuse(`${path}:${line}: ${INVALID_UTF8}`)
  plan.refusals.push(...unsafePaths(root, plan, tracked))
  if (plan.refusals.length > 0) return plan

  // 7. Validation with the 1.0 rules, in memory.
  const { config, problems: configProblems } = parseConfig(configText)
  plan.problems.push(...configProblems)
  if (config) {
    const reader = plannedReader(root, finalFiles, final)
    const workspace = loadWorkspace(reader, config)
    plan.problems.push(...checkWorkspace(workspace, reader, config))
    // What check must count on disk afterwards; a difference means a file did not land where git sees it.
    plan.report.expected = { tasks: workspace.tasks.length, decisions: workspace.decisions.length, logEntries: workspace.logs.length }
  }
  return plan
}

/**
 * The refusals for the paths a plan writes, overwrites or deletes that git would not hold:
 * a path under a folder that is a symbolic link, an existing file that is a link, not a
 * regular file or not tracked, and a path that an ignore rule matches (.gitignore, the
 * repository's info/exclude or the user's global excludes file), tracked or not.
 */
function unsafePaths(root, plan, tracked) {
  const refusals = []
  const refuse = (message) => refusals.push({ message, detail: '' })
  const removed = new Set([...plan.deletes, ...plan.renames.map(({ from }) => from)])
  const paths = [...new Set([...plan.writes.keys(), ...removed])].sort()
  const entry = (path) => lstatSync(join(root, path), { throwIfNoEntry: false })
  const linkedFolders = new Map() // folder → the first path under it
  for (const path of paths) {
    const parts = path.split('/')
    let linked = null
    for (let end = 1; end < parts.length && linked === null; end += 1) {
      const folder = parts.slice(0, end).join('/')
      if (entry(folder)?.isSymbolicLink()) linked = folder
    }
    if (linked !== null) {
      if (!linkedFolders.has(linked)) linkedFolders.set(linked, path)
      continue
    }
    const stat = entry(path)
    if (!stat) continue
    const verb = removed.has(path) ? 'delete' : 'overwrite'
    if (stat.isSymbolicLink())
      refuse(`${path} is a symbolic link, so migrate would ${verb} the file it points to, which git does not track at this path; replace the link with the file itself and commit`)
    else if (!stat.isFile()) refuse(`${path} is not a regular file, so migrate cannot ${verb} it`)
    else if (!tracked.has(path) && !plan.report.gitLfs.includes(path)) refuse(`${path} is not tracked by git, so the undo command could not bring it back after migrate would ${verb} it; commit it or move it away`)
  }
  for (const [folder, path] of linkedFolders)
    refuse(`${folder} is a symbolic link, so ${path} and the other files migrate writes there would land wherever it points, outside what git tracks; replace the link with the folder itself and commit`)

  // --no-index judges tracked paths too: a tracked file under an ignored folder takes no new files.
  const result = runGit(root, ['check-ignore', '--verbose', '--no-index', '--stdin', '-z'], `${paths.join('\0')}\0`)
  if (result.status !== 0 && result.status !== 1) {
    refuse(`git check-ignore failed: ${result.stderr.trim()}`)
    return refusals
  }
  const fields = result.stdout.split('\0')
  const rules = new Map() // "<source>:<line>: <pattern>" → paths
  for (let index = 0; index + 3 < fields.length; index += 4) {
    const [source, line, pattern, path] = fields.slice(index, index + 4)
    if (!pattern || pattern.startsWith('!')) continue
    const rule = `${source}:${line}: ${pattern}`
    if (!rules.has(rule)) rules.set(rule, [])
    rules.get(rule).push(path)
  }
  for (const [rule, matched] of rules) {
    const more = matched.length > 1 ? ` and ${matched.length - 1} more` : ''
    const removes = matched.some((path) => removed.has(path))
    refuse(`${rule} ignores ${matched[0]}${more}, so the files migrate ${removes ? 'writes or deletes' : 'writes'} there would never be committed; remove or change the rule`)
  }
  return refusals
}

/** The heading anchor GitHub gives a heading's text. */
function headingAnchor(text) {
  return text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\p{Pc}\- ]/gu, '')
    .replaceAll(' ', '-')
}

/** The column of each named cell in the decision table's header: by name, else by position. */
function decisionColumns(header) {
  const names = header.map((cell) => cell.toLowerCase())
  const column = (name, fallback) => (names.includes(name) ? names.indexOf(name) : fallback)
  return [column('date', 0), column('decision', 1), column('decided by', 2)]
}

/** The cells of a decision row that are not its date, text or decider, as "<header>: <cell>" lines. */
function decisionExtraCells(cells, header, columns) {
  return cells.flatMap((cell, index) => (columns.includes(index) || cell === '' ? [] : [`${header[index] || `Column ${index + 1}`}: ${cell}`]))
}

/**
 * Every line of the old records in the form the new files hold it, with where it came from.
 * The known reshaping: a task heading becomes "# <id> <title>", a task's Notes field its
 * value, a log heading "# <date> · <title>", a decision row its fields and text, the README's
 * "What is being built" "Goal", and its setup markers ResaLedger's. Every other line is as it was.
 */
function checkedLines(legacy, files) {
  const lines = []
  const origins = []
  const add = (file, line, text, forms) => {
    for (const form of forms) {
      lines.push(form)
      origins.push({ file, line, text })
    }
  }
  const verbatim = (file, transform = () => null) => {
    sourceLines(legacy.sources.get(file)).forEach((text, index) => {
      const forms = transform(index + 1, text)
      add(file, index + 1, text, forms ?? [text])
    })
  }

  const notesLines = new Map()
  const ledgerLines = sourceLines(legacy.sources.get(files.ledger))
  const starts = [...legacy.ledger.tasks.map((task) => task.line), ...legacy.ledger.phases.map((phase) => phase.line)].sort((a, b) => a - b)
  for (const task of legacy.ledger.tasks) {
    const next = starts.find((line) => line > task.line) ?? ledgerLines.length + 1
    for (let line = next - 1; line > task.line; line -= 1) {
      const match = ledgerLines[line - 1].match(/^- Notes:(?:[ \t]+(.*))?$/)
      if (match) {
        notesLines.set(line, isEmptyLegacyValue(match[1]) ? [] : [match[1].trim()])
        break
      }
    }
  }
  const taskHeadings = new Set(legacy.ledger.tasks.map((task) => task.line))
  verbatim(files.ledger, (line, text) => {
    if (taskHeadings.has(line)) return [text.replace(/^ {0,3}###[ \t]+/, '# ')]
    return notesLines.get(line) ?? null
  })

  const logHeadings = new Set(legacy.log.entries.map((entry) => entry.line))
  verbatim(files.log, (line, text) => (logHeadings.has(line) ? [text.replace(/^## /, '# ')] : null))

  const decisions = legacy.decisions
  const header = decisions.header
  const rows = new Set(decisions.rows.map((row) => row.line))
  const columns = decisionColumns(header?.cells ?? [])
  verbatim(files.decisions, (line, text) => {
    if (header && (line === header.line || (header.separator && line === header.line + 1))) return []
    if (!rows.has(line)) return null
    const cells = legacyTableCells(text)
    const [date, decision, decidedBy] = columns.map((index) => cells[index] ?? '')
    return [
      ...(date ? [`- Date: ${date}`] : []),
      ...(decidedBy ? [`- Decided by: ${decidedBy}`] : []),
      ...(decision ? [decision] : []),
      ...decisionExtraCells(cells, header.cells, columns)
    ]
  })

  verbatim(files.status)
  verbatim(files.standards)
  verbatim(files.agents)
  const goal = legacy.readme.sections.get('What is being built')
  verbatim(files.readme, (line, text) => {
    if (goal && line === goal.line) return [`${'#'.repeat(goal.level)} Goal`]
    return text.includes(LEGACY_MARKER) ? [text.replaceAll(LEGACY_MARKER, MARKER)] : null
  })
  return { lines, origins }
}

/** Drops the first occurrence of a line from the planned files: the test that proves a loss is caught. */
function dropLine(planned, wanted) {
  for (const segments of planned.values()) {
    for (const segment of segments) {
      const lines = segment.text.split('\n')
      const at = lines.indexOf(wanted)
      if (at !== -1) {
        lines.splice(at, 1)
        segment.text = lines.join('\n')
        return
      }
    }
  }
}

/**
 * The branches with commits that HEAD does not have, as [{ ref, name, count }]: ref is the full
 * ref, name the branch name (a remote branch without its remote) and count its commits not in HEAD.
 */
function unmergedBranches(root) {
  const branches = []
  const refs = gitOut(root, ['for-each-ref', '--format=%(refname)%00%(symref)', 'refs/heads', 'refs/remotes'])
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split('\0'))
    .filter(([, symref]) => !symref)
    .map(([ref]) => ref)
  for (const ref of refs) {
    if (runGit(root, ['merge-base', '--is-ancestor', ref, 'HEAD']).status === 0) continue
    const counted = runGit(root, ['rev-list', '--count', `HEAD..${ref}`])
    const count = counted.status === 0 ? Number(counted.stdout.trim()) : 0
    if (!count) continue
    const name = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref.replace(/^refs\/remotes\/[^/]+\//, '')
    branches.push({ ref, name, count })
  }
  return branches
}

/** For each task id that a Task: trailer names in the commits of unmerged branches, the names of those branches. */
function branchesNamingTasks(root, branches) {
  const named = new Map()
  for (const { ref, name } of branches) {
    let commits
    try {
      commits = readCommits(root, [`HEAD..${ref}`])
    } catch {
      continue
    }
    for (const commit of commits) {
      for (const id of taskTrailers(commit.message).ids) {
        if (!named.has(id)) named.set(id, new Set())
        named.get(id).add(name)
      }
    }
  }
  return named
}

/** The warning for a doing task that the commits of more than one unmerged branch name. */
function sharedTaskWarning(id, branches, lane) {
  const kept = lane ? `so it gets Lane: ${lane}` : 'so migrate cannot tell which lane holds it'
  return (
    `${id} is doing, and commits on more than one unmerged branch name it (${branches.join(', ')}), ${kept}. ` +
    `To give it to one of them, add "- Lane: <branch>" under its "- Status: doing" in the 0.x ledger, commit, and migrate again`
  )
}

/**
 * The unmerged branches as warnings. Their commits stay in the 0.x format, and the 1.0 range
 * check judges each commit by its own tree, where no task file is.
 */
function unmergedBranchWarnings(branches, dir) {
  return branches.map(({ ref, count }) => {
    const name = ref.replace(/^refs\/(heads|remotes)\//, '')
    const its = count === 1 ? 'Its commit stays' : `Its ${count} commits stay`
    return (
      `the branch ${name} is not merged. ${its} in the 0.x format, and the 1.0 range check judges each commit by its own tree, where no task file is, so merged as it is it fails handoff and CI. ` +
      `Merge or close it before migrating, or rebase it onto this branch afterwards and make again, in the 1.0 files, any change it made in ${dir}/`
    )
  })
}

/** The advice for a plan's report.agentHooks: why the agent hooks matter and the command that adds them. */
export function agentHooksAdvice({ agents, example }) {
  return (
    'Without agent hooks, agent.deny and the refusal of --no-verify before the command runs are not in use; git hooks and CI still hold. ' +
    `Add them with${example ? ', for example' : ''}:\n  npx resaledger update --agents ${agents.join(',')}`
  )
}

/** Writes a plan: the files, their modes, the renames and the deletions. */
export function applyMigration(root, plan) {
  for (const [path, text] of plan.writes) {
    const full = join(root, path)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, text)
    if (plan.executable.has(path)) chmodSync(full, 0o755)
  }
  for (const { from } of plan.renames) rmSync(join(root, from), { force: true })
  for (const path of plan.deletes) {
    rmSync(join(root, path), { force: true })
    // Folders the deletions emptied, up to the root.
    let folder = posix.dirname(path)
    while (folder !== '.' && folder !== '') {
      const full = join(root, folder)
      if (!existsSync(full) || readdirSync(full).length > 0) break
      rmdirSync(full)
      folder = posix.dirname(folder)
    }
  }
}
