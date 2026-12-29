// Turns for heavy gate runs (spec 5.7): by default one run at a time on a machine, across its
// repositories. A turn is a file in the user's cache folder that names the process holding it.
import { spawnSync } from 'node:child_process'
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, uptime } from 'node:os'
import { join } from 'node:path'

const TURNS_WAIT_MS = 500
// Set for the gates, so that a gate that runs verify itself does not wait for its own run.
export const TURN_VARIABLE = 'RESALEDGER_TURN'

/** A personal git setting, resaledger.<name>, or null. It never comes from a committed file. */
function turnsSetting(root, name) {
  const result = spawnSync('git', ['config', '--get', `resaledger.${name}`], { cwd: root, encoding: 'utf8' })
  return result.status === 0 && result.stdout.trim() !== '' ? result.stdout.trim() : null
}

/** How many gate runs may go at once on this machine: resaledger.gateRuns, 1 by default, 0 for no limit. */
function turnsLimit(root) {
  const value = turnsSetting(root, 'gateRuns')
  if (value === null) return 1
  if (!/^\d+$/.test(value)) throw new Error(`the git setting resaledger.gateRuns must be a whole number, not ${JSON.stringify(value)}`)
  return Number(value)
}

/** What goes in front of a gate's command, such as a memory limit: resaledger.gatePrefix. */
export function gatePrefix(root) {
  return turnsSetting(root, 'gatePrefix')
}

function turnsFolder() {
  const cache = process.env.XDG_CACHE_HOME || (process.platform === 'win32' && process.env.LOCALAPPDATA) || join(homedir(), '.cache')
  return join(cache, 'resaledger', 'turns')
}

/** Whether the process that wrote a turn is gone, or wrote it before the machine started. */
function turnsStale(text) {
  let turn
  try {
    turn = JSON.parse(text)
  } catch {
    return true
  }
  if (Date.parse(turn.since) < Date.now() - uptime() * 1000) return true
  try {
    process.kill(turn.pid, 0)
    return false
  } catch (error) {
    return error.code === 'ESRCH'
  }
}

/** Takes one slot: the function that gives it back, or the text of the turn that holds it. */
function turnsTake(path, text) {
  // The whole text appears at once: a link to a finished file, never a file being written.
  const draft = `${path}.${process.pid}.tmp`
  writeFileSync(draft, text)
  try {
    linkSync(draft, path)
    return { release: () => rmSync(path, { force: true }) }
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    let held
    try {
      held = readFileSync(path, 'utf8')
    } catch {
      return { held: null }
    }
    if (!turnsStale(held)) return { held }
    // Another waiter may do the same: move the file away and look at what was moved.
    const moved = `${path}.${process.pid}.old`
    try {
      renameSync(path, moved)
      if (readFileSync(moved, 'utf8') !== held) linkSync(moved, path)
    } catch {
      // Someone else took it away or a new turn stands there; the next round sees it.
    }
    rmSync(moved, { force: true })
    return { held: null }
  } finally {
    rmSync(draft, { force: true })
  }
}

/**
 * Waits until one of a folder's slots, 1 to limit, is free, takes it and returns the function that
 * gives it back. onWait is called once, with the turn that is in the way as { root, pid, since },
 * when the wait begins, and onPoll at every look while it lasts.
 */
export function takeSlot(folder, limit, root, onWait, onPoll = () => {}) {
  const text = JSON.stringify({ pid: process.pid, root, since: new Date().toISOString() })
  const pause = new Int32Array(new SharedArrayBuffer(4))
  let told = false
  mkdirSync(folder, { recursive: true })
  for (;;) {
    let holder = null
    for (let slot = 1; slot <= limit; slot += 1) {
      const taken = turnsTake(join(folder, `${slot}.json`), text)
      if (taken.release) return taken.release
      holder ??= taken.held
    }
    if (!told && holder !== null) {
      told = true
      onWait(JSON.parse(holder))
    }
    onPoll()
    Atomics.wait(pause, 0, 0, TURNS_WAIT_MS)
  }
}

/**
 * Waits for a turn to run gates on this machine and returns the function that gives it back.
 * Returns at once when the limit is off, inside another gate run, and when the cache folder
 * cannot be used: turns spare the machine, and losing them must not stop the work.
 */
export function takeTurn(root, onWait = () => {}, onPoll = () => {}) {
  const limit = turnsLimit(root)
  if (limit === 0 || process.env[TURN_VARIABLE]) return () => {}
  try {
    return takeSlot(turnsFolder(), limit, root, onWait, onPoll)
  } catch {
    return () => {}
  }
}

/** A turn as words for a message: where it runs, since when, and its process. */
export function turnText(turn) {
  return `${turn.root} since ${turn.since.slice(11, 16)} UTC (process ${turn.pid})`
}
