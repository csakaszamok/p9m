import fs from 'node:fs'
import path from 'node:path'
import yaml from 'js-yaml'
import { composeCreate } from './compose'
import { writeFileAtomic } from './atomicWrite'
import { sandboxParent } from './sandboxPaths'
import { splitTimestamp } from './logLines'

/**
 * What the cleaning of a sandbox's inner Docker freed when it last stopped: its container logs one line starting
 * with "[p9m-prune]" as it stops. Deep sleep removes the container and its log, so the line is kept in
 * last-prune.json just before.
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

async function fromContainer(name: string): Promise<LastPrune | null> {
  const lines = await within((async () => (await import('./docker')).containerLogLines(name, 500))(), DOCKER_TIMEOUT_MS)
  for (let i = lines.length - 1; i >= 0; i--) {
    const p = parsePruneLine(lines[i])
    if (p) return p
  }
  return null
}

function fromFile(name: string): LastPrune | null {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dirOf(name), FILE), 'utf8')) as Partial<LastPrune>
    return typeof j.at === 'string' && typeof j.line === 'string' ? { at: j.at, line: j.line } : null
  } catch { return null }
}

/**
 * The last prune line: the container log's, or the one kept in last-prune.json (when the sandbox was woken or put
 * into deep sleep), whichever is later. A log that has since grown past its tail has lost the line; the file has it.
 */
export async function lastPruneOf(name: string): Promise<LastPrune | null> {
  const [log, file] = [await fromContainer(name).catch(() => null), fromFile(name)]
  if (!log || !file) return log ?? file
  return Date.parse(file.at) > Date.parse(log.at) ? file : log
}

/** Writes last-prune.json from the container's log (only when it has a prune line). Never throws. */
export async function keepLastPrune(name: string): Promise<void> {
  try {
    const p = await fromContainer(name)
    if (p) writeFileAtomic(path.join(dirOf(name), FILE), JSON.stringify(p))
  } catch (err) {
    console.warn(`[deep-sleep] ${name}: could not keep the last prune line:`, err instanceof Error ? err.message : String(err))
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
    const have = c.env.find(e => e.startsWith('SLEEP_PRUNE='))?.slice('SLEEP_PRUNE='.length)
    if (have === want) return
    console.log(`[sleep-prune] ${name}: SLEEP_PRUNE ${have ?? '(none)'} -> ${want}, recreating its container before the start`)
    await composeCreate(composePath)
  } catch (err) {
    console.warn(`[sleep-prune] ${name}: could not apply SLEEP_PRUNE before the start:`, err instanceof Error ? err.message : String(err))
  }
}
