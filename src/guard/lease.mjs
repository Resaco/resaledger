// Signs of life (spec 6.5): whether a lane is still at work, so that nobody takes its task while
// it is. A lane shows life with its commits, with the agent hooks' heartbeat and with a gate run,
// which says how long it expects to take. The last two are kept in the clone's common git folder,
// so only this machine sees them; another machine's lane shows its pushed commits.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { sharedFolder, writeWhole } from './results.mjs'
import { plural } from './util.mjs'

const LEASE_VERSION = 1
const LEASE_MINUTE = 60 * 1000
const LEASE_HOUR = 60 * LEASE_MINUTE
const LEASE_DAY = 24 * LEASE_HOUR
// A clock may be this far ahead; a time later than that is no sign of life.
const LEASE_SKEW = 5 * LEASE_MINUTE
const LEASE_KEPT = 30 * LEASE_DAY

function leaseFile(folder, lane) {
  return join(folder, `${createHash('sha256').update(lane).digest('hex').slice(0, 24)}.json`)
}

/** A lane's last heartbeat, { at, until } in milliseconds with until null outside a gate run, or null. */
function leaseRead(folder, lane) {
  try {
    const beat = JSON.parse(readFileSync(leaseFile(folder, lane), 'utf8'))
    const at = Date.parse(beat.at)
    if (beat.version !== LEASE_VERSION || beat.lane !== lane || Number.isNaN(at)) return null
    const until = Date.parse(beat.until)
    return { at, until: Number.isNaN(until) ? null : until }
  } catch {
    return null
  }
}

/** Drops the heartbeats of lanes long gone. */
function leasePrune(folder) {
  for (const name of readdirSync(folder)) {
    const path = join(folder, name)
    if (Date.now() - statSync(path).mtimeMs > LEASE_KEPT) rmSync(path, { force: true })
  }
}

/** The folder of a clone's heartbeats. */
export function leaseFolder(root) {
  return sharedFolder(root, 'lanes')
}

/**
 * Notes that a lane is at work, at most once a minute. until, in milliseconds, is when a gate run
 * expects to end, and null says that it has ended; with either, it is written at once. A
 * heartbeat never stops the work it reports, so a folder that cannot be written is passed over.
 */
export function beatLane(folder, lane, until) {
  if (!lane) return
  const now = Date.now()
  const last = leaseRead(folder, lane)
  if (until === undefined && last !== null && now >= last.at && now - last.at < LEASE_MINUTE) return
  const end = until === undefined ? (last?.until ?? null) : until
  try {
    mkdirSync(folder, { recursive: true })
    writeWhole(leaseFile(folder, lane), `${JSON.stringify({ version: LEASE_VERSION, lane, at: new Date(now).toISOString(), until: end !== null && end > now ? new Date(end).toISOString() : null })}\n`)
    if (last === null) leasePrune(folder)
  } catch {
    // The lane then shows only its commits.
  }
}

/**
 * A lane's signs of life, in milliseconds: { exists, at, commit, until }. exists is whether it has a
 * branch, local or fetched; commit the time of its newest commit; at the last sign of any kind; until
 * when its gate run is expected to end, or null. at is null for a lane with no sign.
 */
export function laneLife(root, lane, now = Date.now()) {
  const listed = spawnSync('git', ['for-each-ref', '--format=%(committerdate:unix)', `refs/heads/${lane}`, `refs/remotes/*/${lane}`], { cwd: root, encoding: 'utf8' })
  const times = listed.status === 0 ? listed.stdout.split('\n').filter((line) => line !== '').map((line) => Number(line) * 1000) : []
  const real = (time) => time <= now + LEASE_SKEW
  const commit = times.filter(real).reduce((best, time) => Math.max(best, time), 0) || null
  if (times.length === 0) return { exists: false, at: null, commit: null, until: null }
  const beat = leaseRead(leaseFolder(root), lane)
  const at = Math.max(commit ?? 0, beat !== null && real(beat.at) ? beat.at : 0) || null
  const until = beat !== null && real(beat.at) && beat.until !== null && beat.until > now && beat.until - beat.at <= LEASE_DAY ? beat.until : null
  return { exists: true, at, commit, until }
}

/** Whether a lane is at work: a sign of life within the lease, or a gate run that is not overdue by it. */
export function laneAtWork(life, minutes, now = Date.now()) {
  if (life.until !== null) return true
  return life.at !== null && now - life.at < minutes * LEASE_MINUTE
}

/** A length of time in words, rounded down: "4 minutes", "3 hours", "2 days". */
export function leaseSpan(ms) {
  if (ms < LEASE_MINUTE) return 'less than a minute'
  if (ms < 2 * LEASE_HOUR) return plural(Math.floor(ms / LEASE_MINUTE), 'minute')
  if (ms < 2 * LEASE_DAY) return plural(Math.floor(ms / LEASE_HOUR), 'hour')
  return plural(Math.floor(ms / LEASE_DAY), 'day')
}

/** A lane's signs of life in words, the last commit named next to a later heartbeat. */
export function lifeText(life, now = Date.now()) {
  if (life.at === null) return 'no sign of life'
  const ago = (time) => `${leaseSpan(Math.max(0, now - time))} ago`
  const run = life.until === null ? '' : `running its gates, for about ${leaseSpan(life.until - now)} more, `
  if (life.commit !== null && life.at - life.commit < LEASE_MINUTE) return `${run}last commit ${ago(life.commit)}`
  return `${run}last seen ${ago(life.at)}, ${life.commit === null ? 'no commit' : `last commit ${ago(life.commit)}`}`
}
