// The agents' hook configurations (spec 11): the files, the entries in them that are ResaLedger's
// and how those are merged into a project's own settings.

export function agentsIsObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// The configurations that call the hook. The command lines never change between versions,
// because Codex asks the user to trust a hook again when its command changes. Claude Code,
// Codex and Gemini CLI group handlers under a matcher; Cursor and Copilot list the handlers
// themselves (flat) and take a "version" next to "hooks".

const AGENTS_TIMEOUTS = { 'session-start': 30, 'pre-tool': 20, stop: 60 }

export const AGENT_CONFIGS = {
  claude: {
    file: '.claude/settings.json',
    handler: (dir, event) => ({ type: 'command', command: `node "$CLAUDE_PROJECT_DIR/${dir}/scripts/records.mjs" hook claude ${event}`, timeout: AGENTS_TIMEOUTS[event] }),
    events: [
      { name: 'SessionStart', event: 'session-start' },
      { name: 'PreToolUse', event: 'pre-tool', matcher: 'Bash|Edit|Write|MultiEdit|NotebookEdit' },
      { name: 'Stop', event: 'stop' }
    ]
  },
  codex: {
    file: '.codex/hooks.json',
    // Codex runs hooks in the session's folder, so the command finds the repository's top first.
    handler: (dir, event) => ({ type: 'command', command: `node "$(git rev-parse --show-toplevel)/${dir}/scripts/records.mjs" hook codex ${event}`, timeout: AGENTS_TIMEOUTS[event] }),
    events: [
      { name: 'SessionStart', event: 'session-start' },
      { name: 'PreToolUse', event: 'pre-tool', matcher: 'Bash|apply_patch' },
      { name: 'Stop', event: 'stop' }
    ]
  },
  cursor: {
    file: '.cursor/hooks.json',
    flat: true,
    version: 1,
    // Cursor runs project hooks from the project's root. A hook that crashes or times out lets
    // the tool run unless failClosed is set; loop_limit 1 lets the reminder continue the agent once.
    handler: (dir, event) => ({ command: `node ${dir}/scripts/records.mjs hook cursor ${event}` }),
    events: [
      { name: 'sessionStart', event: 'session-start' },
      { name: 'beforeShellExecution', event: 'pre-tool', extra: { failClosed: true } },
      { name: 'preToolUse', event: 'pre-tool', extra: { failClosed: true } },
      { name: 'stop', event: 'stop', extra: { loop_limit: 1 } }
    ]
  },
  gemini: {
    file: '.gemini/settings.json',
    // Gemini CLI's timeouts are in milliseconds.
    handler: (dir, event) => ({ name: `resaledger-${event}`, type: 'command', command: `node "$GEMINI_PROJECT_DIR/${dir}/scripts/records.mjs" hook gemini ${event}`, timeout: AGENTS_TIMEOUTS[event] * 1000 }),
    events: [
      { name: 'SessionStart', event: 'session-start' },
      { name: 'BeforeTool', event: 'pre-tool', matcher: 'run_shell_command|write_file|replace' },
      { name: 'AfterAgent', event: 'stop' }
    ]
  },
  copilot: {
    file: '.github/hooks/resaledger.json',
    flat: true,
    version: 1,
    // The cloud agent runs only "bash"; the CLI may run hooks in a subfolder.
    handler: (dir, event) => ({ type: 'command', bash: `node "$(git rev-parse --show-toplevel)/${dir}/scripts/records.mjs" hook copilot ${event}`, timeoutSec: AGENTS_TIMEOUTS[event] }),
    events: [
      { name: 'sessionStart', event: 'session-start' },
      { name: 'preToolUse', event: 'pre-tool' },
      { name: 'agentStop', event: 'stop' }
    ]
  }
}

/** The configuration file an agent's hooks live in, relative to the repository root. */
export function agentConfigFile(agent) {
  return AGENT_CONFIGS[agent].file
}

/** True when a hook command is ResaLedger's: it runs records.mjs hook, in 1.0's form or 0.3's. */
export function isLedgerHookCommand(command) {
  return typeof command === 'string' && /scripts\/records\.mjs\\?"?\s+hook\b/.test(command)
}

/** True when a handler, grouped or flat, runs ResaLedger's hook command. */
function agentsOwnHandler(handler) {
  return agentsIsObject(handler) && (isLedgerHookCommand(handler.command) || isLedgerHookCommand(handler.bash))
}

/** ResaLedger's entries for an agent: { EventName: matcher group }, or { EventName: handler } for a flat one. */
export function agentHookEntries(agent, dir) {
  const { handler, events, flat } = AGENT_CONFIGS[agent]
  const entries = {}
  for (const { name, event, matcher, extra } of events) {
    entries[name] = flat ? { ...handler(dir, event), ...extra } : { ...(matcher ? { matcher } : {}), hooks: [handler(dir, event)] }
  }
  return entries
}

// Gemini CLI reads GEMINI.md unless context.fileName names other files, so the list keeps
// GEMINI.md and adds AGENTS.md.
const GEMINI_CONTEXT_FILES = ['AGENTS.md', 'GEMINI.md']

/** The JSON to add by hand, for a file the merge cannot read. */
export function agentConfigSnippet(agent, dir) {
  const { version } = AGENT_CONFIGS[agent]
  const entries = agentHookEntries(agent, dir)
  const context = agent === 'gemini' ? { context: { fileName: GEMINI_CONTEXT_FILES } } : {}
  return JSON.stringify({ ...(version ? { version } : {}), ...context, hooks: Object.fromEntries(Object.entries(entries).map(([name, entry]) => [name, [entry]])) }, null, 2)
}

/**
 * Makes Gemini CLI's context.fileName include AGENTS.md, keeping the other keys and the file
 * names already listed. Changes settings in place; returns an error text, or null.
 */
function geminiWithAgentsFile(settings) {
  if ('context' in settings && !agentsIsObject(settings.context)) return 'has a "context" value that is not an object'
  const context = settings.context ?? {}
  const names = context.fileName
  if (names === undefined) context.fileName = [...GEMINI_CONTEXT_FILES]
  else if (typeof names === 'string') context.fileName = names === 'AGENTS.md' ? names : [names, 'AGENTS.md']
  else if (Array.isArray(names) && names.every((name) => typeof name === 'string')) {
    if (!names.includes('AGENTS.md')) names.push('AGENTS.md')
  } else return 'has a "context.fileName" value that is neither a file name nor a list of them'
  settings.context = context
  return null
}

/** An entry under an event without ResaLedger's handlers: { own, rest }, rest null when nothing is left. */
function agentsWithoutOwn(entry, flat) {
  if (flat) return agentsOwnHandler(entry) ? { own: true, rest: null } : { own: false, rest: entry }
  const handlers = agentsIsObject(entry) && Array.isArray(entry.hooks) ? entry.hooks : []
  const others = handlers.filter((handler) => !agentsOwnHandler(handler))
  if (others.length === handlers.length) return { own: false, rest: entry }
  return { own: true, rest: others.length > 0 ? { ...entry, hooks: others } : null }
}

/**
 * Merges ResaLedger's entries into an agent's configuration text (null when the file is
 * missing). Only handlers whose command is ResaLedger's are added, replaced or removed;
 * everything else keeps its meaning and its order. Gemini CLI's context.fileName also gets
 * AGENTS.md. Returns { text, changed } or { error }.
 */
export function mergeAgentConfig(agent, text, dir) {
  const { flat, version } = AGENT_CONFIGS[agent]
  let settings = {}
  if (text !== null && text !== undefined && text.trim() !== '') {
    try {
      settings = JSON.parse(text)
    } catch (error) {
      return { error: `is not valid JSON (${error.message})` }
    }
  }
  if (!agentsIsObject(settings)) return { error: 'is not a JSON object' }
  const before = JSON.stringify(settings, null, 2)
  if ('hooks' in settings && !agentsIsObject(settings.hooks)) return { error: 'has a "hooks" value that is not an object' }
  if (agent === 'gemini') {
    const problem = geminiWithAgentsFile(settings)
    if (problem) return { error: problem }
  }
  const hooks = settings.hooks ?? {}
  const entries = agentHookEntries(agent, dir)
  for (const name of Object.keys(entries)) {
    if (name in hooks && !Array.isArray(hooks[name])) return { error: `has a "hooks.${name}" value that is not an array` }
  }
  const positions = {}
  for (const name of Object.keys(hooks)) {
    if (!Array.isArray(hooks[name])) continue
    const kept = []
    let removed = false
    for (const entry of hooks[name]) {
      const { own, rest } = agentsWithoutOwn(entry, flat)
      if (!own) {
        kept.push(entry)
        continue
      }
      removed = true
      positions[name] ??= kept.length
      if (rest !== null) kept.push(rest)
    }
    if (removed && kept.length === 0 && !(name in entries)) delete hooks[name]
    else hooks[name] = kept
  }
  for (const [name, entry] of Object.entries(entries)) {
    const list = hooks[name] ?? []
    list.splice(positions[name] ?? list.length, 0, entry)
    hooks[name] = list
  }
  // A new file starts with the format's version; an existing one keeps its own.
  if (version && !('version' in settings)) settings = { version, ...settings }
  settings.hooks = hooks
  const after = JSON.stringify(settings, null, 2)
  return { text: `${after}\n`, changed: after !== before || text === null || text === undefined }
}
