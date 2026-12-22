import { beingCreated } from './finishingCreates'
import fs from 'node:fs'
import { appLinksForView, rememberedApps } from './appLinks'
import { allGrants, nameTakenByGrant } from './appNames'
import { appEntriesOffline } from './appUrls'
import { appsDomain } from './domains'
import { executor } from './executor'
import type { Caller, SandboxMeta, SandboxState } from './executor/types'
import { conflictingRawName, existingRawNames, generateSandboxName } from './sandboxNames'
import { readSandboxFileIfAny } from './sandboxFs'
import { sandboxDir, sandboxParent } from './sandboxPaths'
import { loadTemplate } from './templateLoader'
import { ownHostTaken } from './uiHost'

/**
 * The sandboxes as the web shows them: what the executor says of each (its containers, its state) with what the web
 * itself knows: its apps' links (frps), and its certificates and extras, read from its directory.
 */

export interface SandboxInfo extends SandboxMeta {
  ca_cert: string
  client_cert: string
  client_key: string
  /** host → compose service, for a sandbox that is not running (not sent by the API) */
  app_services?: Record<string, string>
  tunnel_urls: string[]
  /** Running, but frps or its inner Docker did not answer just now: tunnel_urls are the ones it last answered with */
  apps_stale?: true
  /** Started less than STARTING_MS ago and its apps have not all answered yet: they are on their way */
  starting?: true
  extras: Record<string, string>
  /** How long its create took (ms), up to its apps answering; none for a sandbox made before 0.18.2 */
  created_in_ms?: number
}

/** The sandbox's directory; for an unknown one a path that does not exist (reads then fail as before). */
const dirOf = (name: string) => sandboxDir(name) ?? `${sandboxParent(name)}/${name}`

/** How long its create took, from its created-in file (see createSandbox); undefined when not kept. */
function createdInMs(dir: string): number | undefined {
  let text: string
  try { text = fs.readFileSync(`${dir}/created-in`, 'utf8') } catch { return undefined }
  const ms = Number(String(text).trim())
  return Number.isSafeInteger(ms) && ms >= 0 ? ms : undefined
}

/**
 * Empty for a sandbox whose directory is gone (a leftover): its panel still opens, so it can be deleted. No link is
 * followed: the sandbox could write its certs folder before 0.12.22.
 */
function readClientCerts(name: string): { ca_cert: string; client_cert: string; client_key: string } {
  const read = (f: string) => readSandboxFileIfAny(dirOf(name), `certs/${f}`, 64 * 1024) ?? ''
  return { ca_cert: read('server/ca.pem'), client_cert: read('client/cert.pem'), client_key: read('client/key.pem') }
}

/**
 * The apps of a sandbox that is not running, for its details and the list: only a running sandbox has a tunnel
 * to ask (a stopped one's frps host does not resolve: seconds of DNS timeout). The apps it had when it last ran,
 * or (never seen running) those of the inner compose file; opening one wakes the sandbox.
 */
function offlineApps(meta: SandboxMeta): Array<{ host: string; service: string }> {
  const innerProject = () => { try { return loadTemplate(meta.template).inner_project_name } catch { return undefined } }
  return rememberedApps(meta.name)?.map(l => ({ host: l.url, service: l.service }))
    ?? appEntriesOffline(meta.name, dirOf(meta.name), appsDomain(), innerProject)
}

/** How long after its container started a sandbox's apps may still be on their way (frpc, the inner stack) */
export const STARTING_MS = 90_000

// A start (the container's StartedAt) whose apps have all answered: it is up, starting no more
const upSince = new Map<string, string>()

/** Its state as the last list showed it: asked afresh only when its status changed since */
export const listedState = (caller: Caller, name: string) => executor().call(caller, 'sandbox.state', { name, listed: true })

/** Running, started less than STARTING_MS ago, and its apps have not all answered yet: an app that does not answer
 * is starting, not broken. */
export function justStarted(state: SandboxState | null | undefined, now = Date.now()): boolean {
  const startedAt = state?.startedAt ?? ''
  return state?.status === 'running' && upSince.get(state.name) !== startedAt && now - Date.parse(startedAt) < STARTING_MS
}

/** Its apps have all answered: for the rest of this start (startedAt), one that stops answering is not "starting". */
export function markStarted(name: string, startedAt: string): void {
  upSince.set(name, startedAt)
}

/** A free name for a new sandbox nobody named (sandboxNames.ts): no sandbox has it or conflicts with it, and it
 *  would not take one of Purgatorium's own addresses. Null when none was found. From the sandbox directories only
 *  (a directory listing): asking Docker about every container took 10-20 s on a busy server; the create checks the
 *  containers again, and a create without a name draws another one on a clash. */
export async function suggestName(): Promise<string | null> {
  const rawNames = existingRawNames([])
  const grants = allGrants().map(g => g.grant)
  return generateSandboxName(raw => !rawNames.has(raw) && !conflictingRawName(raw, rawNames) && !ownHostTaken(raw) && !nameTakenByGrant(raw, grants))
}

/** The sandboxes `only` lets through (all without it), each with its app links: the running ones are asked, so
 * filter here, not afterwards (a user's list asks their own sandboxes, not every one on the server). */
export async function listSandboxes(caller: Caller, only: (meta: SandboxMeta) => boolean = () => true): Promise<Array<SandboxMeta & { tunnel_urls: string[]; apps_stale?: true; starting?: true }>> {
  const found = (await executor().call(caller, 'sandboxes.list', {})).filter(only)
  const all = await Promise.all(
    found.map(async ({ busy: _busy, ...meta }) => {
      if (!fs.existsSync(`${dirOf(meta.name)}/frps.toml`)) return { ...meta, tunnel_urls: [] }
      if (meta.status !== 'running') return { ...meta, tunnel_urls: offlineApps(meta).map(e => e.host) }
      const [{ links, stale }, starting] = await Promise.all([appLinksForView(meta.name), listedState(caller, meta.name).then(s => justStarted(s))])
      return { ...meta, tunnel_urls: links.map(l => l.url), ...(stale ? { apps_stale: true as const } : {}), ...(starting ? { starting: true as const } : {}) }
    })
  )
  // Being created: its directory comes before its containers (deep sleep), its containers before they run (asleep)
  return all.map((s, i) => beingCreated(s.name, found[i].busy) ? { ...s, status: 'creating' } : s)
}

/** Every sandbox with its state and owner, without asking the running ones for their apps (as listSandboxes does):
 * what counting for the quota needs, cheap however many sandboxes run. */
export async function listSandboxStates(caller: Caller): Promise<SandboxMeta[]> {
  return (await executor().call(caller, 'sandboxes.list', {})).map(({ busy, ...s }) => beingCreated(s.name, busy) ? { ...s, status: 'creating' } : s)
}

export async function getSandbox(caller: Caller, name: string): Promise<SandboxInfo> {
  const [found] = await executor().call(caller, 'sandboxes.list', { name })
  if (!found) throw new Error(`Sandbox not found: ${name}`)
  const { busy: _busy, ...meta } = found
  const certs = readClientCerts(name)
  const hasFrps = fs.existsSync(`${dirOf(name)}/frps.toml`)
  const offline = hasFrps && meta.status !== 'running' ? offlineApps(meta) : []
  const view = hasFrps && meta.status === 'running' ? await appLinksForView(name) : null
  const starting = meta.status === 'running' && justStarted(await listedState(caller, name))
  const tunnel_urls = !hasFrps ? []
    : view ? view.links.map(l => l.url)
    : offline.map(e => e.host)
  const extras = fs.existsSync(`${dirOf(name)}/extras.json`)
    ? JSON.parse(fs.readFileSync(`${dirOf(name)}/extras.json`, 'utf8')) as Record<string, string>
    : {}
  const createdIn = createdInMs(dirOf(name))
  return { ...meta, ...certs, tunnel_urls, ...(view?.stale ? { apps_stale: true as const } : {}), ...(starting ? { starting: true as const } : {}), extras, ...(createdIn !== undefined ? { created_in_ms: createdIn } : {}), ...(offline.length ? { app_services: Object.fromEntries(offline.map(e => [e.host, e.service])) } : {}) }
}
