import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { dockerode } from '../dockerClient'
import { REPO } from '../version'

/**
 * The sandboxes' folders are mounted as subpaths of a volume: Docker Engine 26.0 (API 1.45) and Compose 2.26.0. An older
 * Compose leaves the subpath out without a word and mounts everybody's folders, so the versions are asked, not tried out:
 * by the one-shot p9m-engine before the upgrade moves anything (askEngine.ts), and by the executor at each of its starts,
 * which after a reboot come without the one-shot. check-host.sh has the same rule.
 */

export interface EngineVersions { engine: string; api: string; compose: string }

/** Docker did answer, and cannot do it */
export class EngineTooOld extends Error {}

/** Major and minor of a version as a distribution may write it; null for what is none (dev, a commit, 0.0.0-…) */
function numbers(v: string): [number, number] | null {
  const m = /^v?([1-9]\d*)(?:\.(\d+))?(?=[.+~-]|$)/.exec(v.trim())
  return m && [Number(m[1]), Number(m[2] ?? 0)]
}
const older = (v: [number, number], than: [number, number]) => v[0] < than[0] || (v[0] === than[0] && v[1] < than[1])

/** true, false, or null: cannot be told. The API version decides: what the engine can do, whatever its builder calls it */
function engineOld(v: EngineVersions): boolean | null {
  const api = /^\d+\.\d+$/.test(v.api.trim()) ? numbers(v.api) : null
  if (api) return older(api, [1, 45])
  const engine = numbers(v.engine)
  return engine && older(engine, [26, 0])
}

const NEEDED = 'Purgatorium needs Docker Engine 26.0 (API 1.45) and Docker Compose 2.26.0, or newer'

/** Why Purgatorium does not start with these; null: it does. A version that cannot be read is not an old one */
export function engineProblem(v: EngineVersions): string | null {
  const compose = numbers(v.compose)
  if (engineOld(v) !== true && !(compose && older(compose, [2, 26]))) return null
  return `this is Docker Engine ${v.engine || '?'} (API ${v.api || '?'}) with Docker Compose ${v.compose.replace(/^v/, '') || '?'} in Purgatorium's image. ${NEEDED}: nothing was changed; update Docker, or go back to the newest 0.25 (https://github.com/${REPO}/releases?q=0.25), then docker compose up -d`
}

const ownCompose = async () => (await promisify(execFile)('docker', ['compose', 'version', '--short'], { timeout: 30_000 })).stdout

function inTime<T>(answer: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error(`no answer in ${ms / 1000} s`)), ms) })
  return Promise.race([answer, late]).finally(() => clearTimeout(timer))
}

/** Throws when Docker does not answer; '' for what it does not say */
export async function askEngine(o: { docker?: () => Promise<{ Version?: string; ApiVersion?: string }>; compose?: () => Promise<string>; timeoutMs?: number } = {}): Promise<EngineVersions> {
  const timeoutMs = o.timeoutMs ?? 30_000
  const said = await inTime((o.docker ?? (() => dockerode().version()))(), timeoutMs)
  const compose = await (o.compose ?? ownCompose)().catch(() => '')
  return { engine: said.Version ?? '', api: said.ApiVersion ?? '', compose: compose.trim().replace(/^v/, '') }
}

export const RETRY_MS = 2_000

/** Goes on once Docker has said that it is new enough; EngineTooOld when it is not. `forMs`: how long to ask in all, a Docker that hangs included; without it, until there is an answer */
export async function requireEngine(ask: () => Promise<EngineVersions> = askEngine, o: { forMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void>; log?: (s: string) => void } = {}): Promise<void> {
  const sleep = o.sleep ?? (ms => new Promise<void>(r => setTimeout(r, ms)))
  const log = o.log ?? (s => console.warn(s))
  const now = o.now ?? Date.now
  const until = o.forMs === undefined ? Infinity : now() + o.forMs
  for (let n = 1; ; n++) {
    let v: EngineVersions
    try { v = await (until === Infinity ? ask() : inTime(ask(), until - now())) } catch (err) {
      const why = `Docker does not answer (${err instanceof Error ? err.message : err})`
      if (now() + RETRY_MS >= until) throw new Error(`${why}. Nothing was changed: docker compose up -d once it does`)
      if (n % 30 === 1) log(`[executor] ${why}: waiting for it`)
      await sleep(RETRY_MS)
      continue
    }
    const problem = engineProblem(v)
    if (problem) throw new EngineTooOld(problem)
    if (engineOld(v) === null) log(`[executor] WARNING: Docker's version cannot be read (${JSON.stringify(v.engine)}, API ${JSON.stringify(v.api)}): going on. ${NEEDED}`)
    if (!numbers(v.compose)) log(`[executor] WARNING: the version of Purgatorium's own Docker Compose cannot be read (${JSON.stringify(v.compose)}): going on. ${NEEDED}`)
    return
  }
}
