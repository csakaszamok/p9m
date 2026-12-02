import http from 'http'
import type { AppLink } from './appLinks'
import { hubEnabled } from './hub/config'
import { activeGrants, alsoHosts } from './appNames'
import type { Access } from './appAccess/level'

/** Whether something answers HTTP on host:port (any status, a 404 too); refused, silent or not HTTP: false. */
export function probeHttp(host: string, port: number, timeoutMs = 2000): Promise<boolean> {
  return new Promise(resolve => {
    const req = http.request({ host, port, path: '/', method: 'GET', headers: { 'User-Agent': 'p9m-probe' } }, res => {
      clearTimeout(timer)
      res.resume()
      resolve(true)
      req.destroy()
    })
    // A deadline for the whole answer: the request's own timeout is per idle period, and an app
    // trickling its headers a byte at a time would never trip it
    const timer = setTimeout(() => { resolve(false); req.destroy() }, timeoutMs)
    req.on('error', () => { clearTimeout(timer); resolve(false) })
    req.end()
  })
}

/** allow…: p9m.allow of an invited app and its marks; invited_needs_hub: invited while the Hub is off (so: owner) */
export interface AllowFields { allow?: string[]; allow_invalid?: true; allow_ignored?: true; invited_needs_hub?: true }
export interface AppStatus extends AllowFields { also?: string[]; url: string; port: number | null; service: string | null; answers: boolean | null; project?: string; access?: Access; access_invalid?: true }

/** A link's p9m.allow fields for the API (the sandbox record is the owner's and the admin's only) */
export function allowFields(l: Pick<AppLink, 'access' | 'allow' | 'allow_invalid' | 'allow_ignored'>, env: NodeJS.ProcessEnv = process.env): AllowFields {
  return { ...(l.allow?.length ? { allow: l.allow } : {}), ...(l.allow_invalid ? { allow_invalid: true as const } : {}),
    ...(l.allow_ignored ? { allow_ignored: true as const } : {}), ...(l.access === 'invited' && !hubEnabled(env) ? { invited_needs_hub: true as const } : {}) }
}
const TTL_MS = 10_000
const cache = new Map<string, { at: number; key: string; apps: AppStatus[] }>()

/** Each link's port probed straight on the sandbox container (the internal network, not Traefik/Sablier:
 * it neither wakes the sandbox nor keeps it awake). Remembered 10 s: the panel asks every 5 s. */
export async function appStatuses(
  name: string, links: AppLink[],
  deps: { probe?: (host: string, port: number) => Promise<boolean>; now?: () => number; grants?: () => string[] } = {},
): Promise<AppStatus[]> {
  const probe = deps.probe ?? ((h: string, p: number) => probeHttp(h, p))
  const now = deps.now ?? Date.now
  // The app names in the key too: a grant just saved shows its short address at once
  const grants = (deps.grants ?? (() => activeGrants(name)))()
  const key = `${links.map(l => `${l.url}:${l.port}`).join(',')}|${grants.join(',')}`
  const hit = cache.get(name)
  if (hit && hit.key === key && now() - hit.at < TTL_MS) return hit.apps
  const apps = await Promise.all(links.map(async l => ({ url: l.url, port: l.port, service: l.service, answers: await probe(name, l.port), ...(l.project ? { project: l.project } : {}),
    ...(l.access ? { access: l.access } : {}), ...(l.access_invalid ? { access_invalid: true as const } : {}), ...allowFields(l), ...(alsoHosts(l, grants).length ? { also: alsoHosts(l, grants) } : {}) })))
  cache.set(name, { at: now(), key, apps })
  return apps
}

export function forgetAppStatuses(): void { cache.clear() }
