import fs from 'node:fs'
import path from 'node:path'
import yaml from 'js-yaml'
import { composeCreate } from './compose'
import { writeFileAtomic } from './atomicWrite'
import { sandboxParent } from './sandboxPaths'
import { splitTimestamp, timeKey } from './logLines'

/**
 * What the cleaning of a sandbox's inner Docker freed when it last stopped: its container logs one line starting
 * with "[p9m-prune]" as it stops. Deep sleep removes the container and its log, so the line is kept in
 * last-prune.json just before, with the total of what all of them freed.
 */

export interface LastPrune { at: string; line: string }

const FILE = 'last-prune.json'
const TAG = '[p9m-prune]'

/** A Docker log line with its timestamp (docker logs -t), when its text starts with [p9m-prune]. */
export function parsePruneLine(logLine: string): LastPrune | null {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z) (.*)$/.exec(logLine.replace(/\r$/, ''))
  if (!m) return null
  const { text } = splitTimestamp(logLine)
  return text.startsWith(TAG) ? { at: m[1], line: text } : null
}

const dirOf = (name: string) => `${sandboxParent(name)}/${name}`

const DOCKER_TIMEOUT_MS = 3000

/** Gives up on a stuck engine after `ms`. */
function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: NodeJS.Timeout
  const timeout = new Promise<never>((_, reject) => { t = setTimeout(() => reject(new Error('timed out')), ms) })
  return Promise.race([p, timeout]).finally(() => clearTimeout(t))
}

/** What the cleanings freed together; since: the first one counted. */
export interface PruneTotal { bytes: number; since: string }
export interface Prune { last: LastPrune | null; total: PruneTotal | null }

const UNITS: Record<string, number> = { B: 1, kB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12, PB: 1e15 }

/** The bytes of a "[p9m-prune] freed 1.2GB (…" line (rounded there, to four digits); null for any other line. */
export function freedBytes(line: string): number | null {
  const m = /^\[p9m-prune\] freed (\d+(?:\.\d+)?)([A-Za-z]+) \(/.exec(line)
  const n = m ? Math.round(Number(m[1]) * (UNITS[m[2]] ?? NaN)) : NaN
  return Number.isSafeInteger(n) ? n : null
}

function add(total: PruneTotal | null, p: LastPrune): PruneTotal | null {
  const bytes = freedBytes(p.line)
  return bytes === null ? total : { bytes: (total?.bytes ?? 0) + bytes, since: total?.since ?? p.at }
}

/** The prune lines of the container's log later than `after` (a timestamp), in order. */
async function fromContainer(name: string, after: string | null): Promise<LastPrune[]> {
  const since = after === null ? undefined : Math.floor(Date.parse(after) / 1000)
  const lines = await within((async () => (await import('./docker')).containerLogLines(name, 2000, since))(), DOCKER_TIMEOUT_MS)
  return lines.map(parsePruneLine).filter((p): p is LastPrune => p !== null && (after === null || timeKey(p.at) > timeKey(after)))
}

/** What last-prune.json says: the last line counted, and the total up to it (an older version kept only the line). */
function fromFile(name: string): Prune {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dirOf(name), FILE), 'utf8')) as Partial<LastPrune> & { total?: Partial<PruneTotal> | null }
    if (typeof j.at !== 'string' || Number.isNaN(Date.parse(j.at)) || typeof j.line !== 'string') return { last: null, total: null }
    const last = { at: j.at, line: j.line }
    const t = j.total
    if (t === null) return { last, total: null }
    return { last, total: t && Number.isFinite(t.bytes) && typeof t.since === 'string' ? { bytes: t.bytes!, since: t.since } : add(null, last) }
  } catch { return { last: null, total: null } }
}

/** The kept state with the log's later lines added, each once; fresh: whether there were any. */
async function read(name: string): Promise<Prune & { fresh: boolean }> {
  const kept = fromFile(name)
  const lines = await fromContainer(name, kept.last?.at ?? null)
  return { last: lines.at(-1) ?? kept.last, total: lines.reduce(add, kept.total), fresh: lines.length > 0 }
}

/** The last prune line and the total of them all: what last-prune.json keeps, and what the container logged since. */
export async function pruneOf(name: string): Promise<Prune> {
  const { last, total } = await read(name).catch(() => fromFile(name))
  return { last, total }
}

export const lastPruneOf = async (name: string): Promise<LastPrune | null> => (await pruneOf(name)).last

/**
 * Adds the container log's new prune lines to last-prune.json (nothing is written without one): before the container
 * and its log go, and after every start (sessionWatch), so a line is counted before it leaves the log's tail. Never throws.
 */
export async function keepLastPrune(name: string): Promise<void> {
  try {
    const { last, total, fresh } = await read(name)
    if (fresh) writeFileAtomic(path.join(dirOf(name), FILE), JSON.stringify({ ...last, total }))
  } catch (err) {
    console.warn(`[sleep-prune] ${name}: could not keep the last prune line:`, err instanceof Error ? err.message : String(err))
  }
}

/** SLEEP_PRUNE in a compose file's sandbox service (map- or list-style environment); undefined when it has none. */
export function sleepPruneOf(text: string): string | undefined {
  const doc = yaml.load(text) as { services?: Record<string, { environment?: unknown } | undefined> } | null
  const env = doc?.services?.sandbox?.environment
  if (Array.isArray(env)) {
    const e = env.find(x => typeof x === 'string' && x.startsWith('SLEEP_PRUNE='))
    return typeof e === 'string' ? e.slice('SLEEP_PRUNE='.length) : undefined
  }
  const v = env && typeof env === 'object' ? (env as Record<string, unknown>).SLEEP_PRUNE : undefined
  return v === undefined || v === null ? undefined : String(v)
}

/**
 * Before a stopped sandbox starts again: when its container was made with another SLEEP_PRUNE than its compose file
 * now has (Purgatorium's setting changed while it ran, see reconcileSleepPrune), the container is recreated from the
 * file, still stopped, and the start that follows starts the new one. Its data is in volumes and stays. Call after
 * keepLastPrune: the old container's log goes with it. A running container is never touched. Never throws: on a
 * failure the sandbox starts with the setting it had.
 */
export async function recreateIfSleepPruneChanged(name: string, composePath: string): Promise<void> {
  try {
    const want = sleepPruneOf(fs.readFileSync(composePath, 'utf8'))
    if (want === undefined) return
    const c = await within((async () => (await import('./docker')).containerEnv(name))(), DOCKER_TIMEOUT_MS)
    if (!c || c.running) return
    if ((await import('./executor/moveState')).notMovedWhy(name)) return // it only has the container it has
    const have = c.env.find(e => e.startsWith('SLEEP_PRUNE='))?.slice('SLEEP_PRUNE='.length)
    if (have === want) return
    console.log(`[sleep-prune] ${name}: SLEEP_PRUNE ${have ?? '(none)'} -> ${want}, recreating its container before the start`)
    await composeCreate(composePath)
  } catch (err) {
    console.warn(`[sleep-prune] ${name}: could not apply SLEEP_PRUNE before the start:`, err instanceof Error ? err.message : String(err))
  }
}
