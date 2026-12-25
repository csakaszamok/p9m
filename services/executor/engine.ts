import { execFile } from 'node:child_process'
import fs from 'node:fs'
import { promisify } from 'node:util'
import { dockerode } from '../dockerClient'
import { firewallOn } from '../egress/gateways'
import { REPO } from '../version'

/**
 * The sandboxes' folders are mounted as subpaths of a volume, which needs Docker Engine 26.0 (API 1.45) and Compose
 * 2.26.0; 26.0.0 and 26.0.1 are refused too (FAULTY). An older Compose leaves the subpath out without a word and mounts
 * everybody's folders, so the versions are asked, not tried out: by the one-shot p9m-engine before the upgrade moves
 * anything (askEngine.ts), and by the executor at each of its starts, which after a reboot come without the one-shot.
 * check-host.sh has the same rule.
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

/** When these refuse to restart a container, a docker exec open in it hangs. Their API is 1.45 too, so the engine's own version tells */
const FAULTY = /^v?26\.0\.[01](?!\d)/

/** It may be one of them, and its version does not say: the API is that of 26.0 and 26.1, or unknown */
function maybeFaulty(v: EngineVersions): boolean {
  const api = numbers(v.api), engine = numbers(v.engine)
  if (api && !(api[0] === 1 && api[1] === 45)) return false
  return engine ? engine[0] === 26 && engine[1] === 0 && !/^v?26\.0\.\d/.test(v.engine.trim()) : api !== null
}

const NEEDED = 'Purgatorium needs Docker Engine 26.0.2 (API 1.45) and Docker Compose 2.26.0, or newer'

/** Why Purgatorium does not start with these; null: it does. A version that cannot be read is not an old one */
export function engineProblem(v: EngineVersions): string | null {
  const compose = numbers(v.compose), faulty = FAULTY.test(v.engine.trim())
  if (!faulty && engineOld(v) !== true && !(compose && older(compose, [2, 26]))) return null
  const back = faulty ? '0.26' : '0.25' // the newest that starts with it
  const why = faulty ? ' (with 26.0.0 and 26.0.1 an open docker exec can hang when Docker refuses to restart its container)' : ''
  return `this is Docker Engine ${v.engine || '?'} (API ${v.api || '?'}) with Docker Compose ${v.compose.replace(/^v/, '') || '?'} in Purgatorium's image. ${NEEDED}${why}: nothing was changed; update Docker, or go back to the newest ${back} (https://github.com/${REPO}/releases?q=${back}), then docker compose up -d`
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

/**
 * Docker Engine 26.0.2 to 26.1 puts a container's interfaces in before it writes its settings, and knows none for one
 * interface: frps and socat keep there what a new container starts with, and 2 is loose (services/egress/compose.ts).
 * check-host.sh has the same rule.
 */
export function looseSourcesWarning(engine: string, rpFilter: string): string | null {
  if (!/^v?26\.(0\.[1-9]|1(?!\d))/.test(engine.trim()) || rpFilter.trim() !== '2') return null
  return `${WARNING}with Docker Engine ${engine.trim()} and this host's loose reverse path filtering (net.ipv4.conf.default.rp_filter=2) root in a sandbox can have packets sent around their gateway. Update Docker to 27.0 or newer, or set net.core.devconf_inherit_init_net=2 on the host (docs/security.md), then stop and start the sandboxes`
}

type LooseOptions = { ask?: () => Promise<EngineVersions>; read?: () => string }
const WARNING = '[egress] WARNING: '

/**
 * looseSourcesWarning of this host, without its beginning; also when it filters loosely and Docker does not say its
 * version. Its own setting is what Docker gave its container from the host, as it gives any new one.
 */
export async function looseSources(o: LooseOptions = {}): Promise<string | null> {
  let value: string
  try { value = (o.read ?? (() => fs.readFileSync('/proc/sys/net/ipv4/conf/default/rp_filter', 'utf8')))() } catch { return null } // not Linux
  if (value.trim() !== '2') return null
  try { return looseSourcesWarning((await (o.ask ?? askEngine)()).engine, value)?.slice(WARNING.length) ?? null } catch (err) {
    return `Docker did not say its version (${err instanceof Error ? err.message : err}), and with 26.0.2 to 26.1 this host's loose reverse path filtering would matter: run check-host.sh`
  }
}

/** At the executor's start; Docker that does not answer yet is asked again at the end of the migrations (sayStillOld) */
export async function sayLooseSources(o: LooseOptions = {}): Promise<void> {
  if (!firewallOn()) return
  let answered = true
  const ask = async () => { try { return await (o.ask ?? askEngine)() } catch (err) { answered = false; throw err } }
  const said = await looseSources({ ...o, ask })
  if (said && answered) console.warn(WARNING + said)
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
    else if (maybeFaulty(v)) log(`[executor] WARNING: Docker Engine 26.0.0 and 26.0.1 are not supported, and this one (${JSON.stringify(v.engine)}, API ${JSON.stringify(v.api)}) does not say which it is: going on. ${NEEDED}`)
    if (!numbers(v.compose)) log(`[executor] WARNING: the version of Purgatorium's own Docker Compose cannot be read (${JSON.stringify(v.compose)}): going on. ${NEEDED}`)
    return
  }
}
