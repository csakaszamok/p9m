import { findSandboxDirByHost } from '../wake'
import { listSandboxDirs } from '../sandboxPaths'
import { rememberedAccess, rememberedAllow, freshAccess, type AccessMap, type AllowMap } from '../appLinks'
import { executor, systemCaller } from '../executor'
import { mostRestrictive, type Access } from './level'
import { indexed } from './index'
import { rawNameOf } from '../naming'

/** allow: p9m.allow of an invited app (none when absent) */
export interface HostAccess { sandbox: string; owner: string; access: Access; allow?: string[] }
export interface HostDeps {
  sandboxOf: (host: string) => string | null
  /** null: there is no such sandbox, or it is nobody's */
  ownerOf: (name: string) => string | null
  /** Every app's level by its link name, as last read from the labels (null if never) */
  accessMap: (name: string) => AccessMap | null
  /** The same, read now from the inner Docker (null when it is not running or cannot be asked) */
  fresh: (name: string) => Promise<AccessMap | null>
  /** Every invited app's p9m.allow by its link name, as last read from the labels */
  allowMap: (name: string) => AllowMap | null
  env: NodeJS.ProcessEnv
  now: () => number
}

/** A fresh read of a sandbox's labels at most every 2 s: random addresses under a sandbox must not hammer its Docker */
const FRESH_MS = 2_000
const freshAt = new Map<string, number>()

const defaults: HostDeps = {
  sandboxOf: findSandboxDirByHost,
  ownerOf: name => listSandboxDirs().find(e => e.name === name)?.owner ?? null,
  accessMap: rememberedAccess,
  allowMap: rememberedAllow,
  fresh: async name => {
    const now = Date.now()
    if (now - (freshAt.get(name) ?? 0) < FRESH_MS) return null
    freshAt.set(name, now)
    return (await executor().call(systemCaller('access'), 'sandbox.state', { name }).catch(() => null))?.status === 'running' ? freshAccess(name) : null
  },
  env: process.env,
  now: Date.now,
}

/** Every request of a non-public app asks (forwardAuth). Not in the in-memory index (a sandbox just created): looked
 * up from the sandbox's files, then kept a few seconds. */
const CACHE_MS = 3_000
const cache = new Map<string, { at: number; value: HostAccess | null }>()
/** Also when a sandbox is removed: a new one of its name may be another's */
export function forgetHosts(): void { cache.clear(); freshAt.clear() }

/** The strictest level of a sandbox's apps; null when none is known (so: not public). */
export function sandboxAccess(map: AccessMap | null): Access | null {
  const levels = Object.values(map ?? {})
  return levels.length ? mostRestrictive(levels) : null
}

/** Who may open this address: its app's level, from the labels; an app not known even after reading them afresh is
 * closed (owner), never given the level of the sandbox's other apps; null for a host that is not a sandbox's. */
export async function accessOfHost(host: string, deps: Partial<HostDeps> = {}): Promise<HostAccess | null> {
  const d = { ...defaults, ...deps }
  const h = host.replace(/:\d+$/, '').toLowerCase()
  // Cached only with the real sources (tests that pass their own get fresh answers)
  const cacheable = !deps.sandboxOf && !deps.accessMap && !deps.fresh && !deps.ownerOf && !deps.allowMap
  if (cacheable) {
    const known = indexed(h)
    if (known !== undefined) return known
  }
  const hit = cacheable ? cache.get(h) : undefined
  if (hit && d.now() - hit.at < CACHE_MS) return hit.value
  const value = await lookUp(h, d)
  if (cacheable) {
    if (cache.size > 5000) cache.clear()
    cache.set(h, { at: d.now(), value })
  }
  return value
}

async function lookUp(h: string, d: HostDeps): Promise<HostAccess | null> {
  const sandbox = d.sandboxOf(h)
  if (!sandbox) return null
  const owner = d.ownerOf(sandbox)
  if (owner === null) return null
  // A granted short host (no prefix): its app's prefixed link name
  const first = h.split('.')[0]
  const raw = rawNameOf(sandbox) ?? sandbox
  const label = first.startsWith(`${raw}-`) ? first : `${raw}-${first}`
  let access = d.accessMap(sandbox)?.[label]
  if (access === undefined) access = (await d.fresh(sandbox))?.[label]
  // p9m's own Sablier session probe (wake.ts primeSablierSession): it must reach Sablier, else a sandbox with a
  // non-public app never gets a session and never sleeps. Nothing answers there but frps's 404
  if (access === undefined && label === `${rawNameOf(sandbox) ?? sandbox}-p9m-wake`) access = 'public'
  const allow = access === 'invited' ? d.allowMap(sandbox)?.[label] : undefined
  return { sandbox, owner, access: access ?? 'owner', ...(Array.isArray(allow) && allow.length ? { allow } : {}) }
}
