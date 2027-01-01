import fs from 'node:fs'
import path from 'node:path'
import { writeFileAtomic } from './atomicWrite'
import { allSandboxDirs, listSandboxDirs, sandboxDir } from './sandboxPaths'
import { appsDomain } from './domains'
import { linkDomain, linkHost } from './link'
import { ownHosts } from './uiHost'
import { rawNameOf } from './naming'

/**
 * App names the admin grants a sandbox, without its prefix: a name (`aaa`) or a pattern (`aaa-*`). An app whose
 * p9m.subdomain a grant covers also answers at <label>.<apps domain>. Kept in app-names.json in the sandbox's
 * directory, written only by the admin (PUT /sandboxes/:name/app-names). Strict: a grant never overlaps another
 * sandbox's addresses or grants, nor Purgatorium's own names.
 */
const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/
const MAX = 20
const FILE = 'app-names.json'
const RESERVED = ['p9m', 'hub', 'sbx', 'www', 'api', 'admin', 'login', 'auth', 'mail', 'registry', 'traefik', 'portainer']

export function parseGrant(s: string): { kind: 'name' | 'pattern'; stem: string } | null {
  if (s.endsWith('-*')) {
    const stem = s.slice(0, -2)
    return LABEL.test(stem) && stem.length <= 61 ? { kind: 'pattern', stem } : null
  }
  return LABEL.test(s) ? { kind: 'name', stem: s } : null
}

/** Is this label (one DNS label) one of the grant's? */
export function grantCovers(grant: string, label: string): boolean {
  const g = parseGrant(grant)
  if (!g || !LABEL.test(label)) return false
  return g.kind === 'name' ? label === g.stem : label.startsWith(`${g.stem}-`) && label.length > g.stem.length + 1
}

/** Do two grants share any label? */
function overlap(a: string, b: string): boolean {
  const x = parseGrant(a), y = parseGrant(b)
  if (!x || !y) return false
  if (x.kind === 'name' && y.kind === 'name') return x.stem === y.stem
  if (x.kind === 'name') return grantCovers(b, x.stem)
  if (y.kind === 'name') return grantCovers(a, y.stem)
  return x.stem === y.stem || x.stem.startsWith(`${y.stem}-`) || y.stem.startsWith(`${x.stem}-`)
}

/** Does a grant reach a sandbox's addresses (<raw>-…), strictly (a pattern's stem against the raw name both ways)? */
function reachesSandbox(grant: string, raw: string): boolean {
  const g = parseGrant(grant)
  if (!g) return false
  if (g.stem.startsWith(`${raw}-`)) return true
  return g.kind === 'pattern' && (g.stem === raw || raw.startsWith(`${g.stem}-`))
}

/** Purgatorium's own labels under the apps domain, and the fixed reserved ones */
function ownLabels(env: NodeJS.ProcessEnv): string[] {
  const suffix = `.${appsDomain(env)}`
  // And where a linked server connects
  return [...RESERVED, ...[...ownHosts(env), ...(linkDomain(env) ? [linkHost(env)] : [])].filter(h => h.endsWith(suffix)).map(h => h.slice(0, -suffix.length)).filter(l => LABEL.test(l))]
}

export interface GrantContext { rawNames: string[]; others: string[]; env: NodeJS.ProcessEnv }

/** Why this grant may not be given (null: it may) */
export function grantProblem(grant: string, ctx: GrantContext): string | null {
  const g = parseGrant(grant)
  if (!g) return 'not a name (letters, digits, -) or a pattern ending in -*'
  if (g.kind === 'name' && /-(tcp|docker)$/.test(g.stem)) return 'a name ending in -tcp or -docker is a TCP address'
  const own = ownLabels(ctx.env).find(l => l === g.stem && g.kind === 'name' || grantCovers(grant, l))
  if (own) return `it is Purgatorium's own name (${own})`
  const raw = ctx.rawNames.find(r => reachesSandbox(grant, r))
  if (raw) return `it overlaps the addresses of sandbox ${raw}`
  const other = ctx.others.find(o => overlap(grant, o))
  if (other) return `it overlaps ${other}, granted to another sandbox`
  return null
}

export function validateGrants(grants: string[], ctx: GrantContext): { ok: string[] } | { error: string } {
  const list = [...new Set(grants.map(g => String(g).trim().toLowerCase()).filter(Boolean))]
  if (list.length > MAX) return { error: `at most ${MAX} app names` }
  for (const g of list) {
    const problem = grantProblem(g, ctx)
    if (problem) return { error: `${g}: ${problem}` }
  }
  return { ok: list }
}

/** The grant that keeps a sandbox of this raw name from being created (its addresses would overlap it) */
export function nameTakenByGrant(rawName: string, grants: string[]): string | null {
  return grants.find(g => reachesSandbox(g, rawName)) ?? null
}

/** Each file's grants as last read, by its size and change time: Traefik's provider asks every 2 s for every sandbox */
const readCache = new Map<string, { stamp: string; grants: string[] }>()

export function readGrantsFrom(dir: string): string[] {
  const file = path.join(dir, FILE)
  let stamp: string
  try { const st = fs.statSync(file); stamp = `${st.size}:${st.mtimeMs}:${st.ino}` } catch { readCache.delete(file); return [] }
  const hit = readCache.get(file)
  if (hit && hit.stamp === stamp) return [...hit.grants]
  let grants: string[]
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8')) as { names?: unknown }
    grants = Array.isArray(data?.names) ? data.names.filter((n): n is string => typeof n === 'string' && parseGrant(n) !== null) : []
  } catch { grants = [] }
  readCache.set(file, { stamp, grants })
  return [...grants]
}

export function writeGrantsTo(dir: string, grants: string[]): void {
  const file = path.join(dir, FILE)
  writeFileAtomic(file, JSON.stringify({ names: grants }))
  // Written here: never served from the cache, even with the same size in the same millisecond
  readCache.delete(file)
}

/** A sandbox's grants (none when it has no directory or no valid file) */
export function readGrants(name: string): string[] {
  const dir = sandboxDir(name)
  return dir ? readGrantsFrom(dir) : []
}

export function writeGrants(name: string, grants: string[]): void {
  const dir = sandboxDir(name)
  if (!dir) throw new Error(`Sandbox not found: ${name}`)
  writeGrantsTo(dir, grants)
}

/** Every sandbox's grants */
export function allGrants(): Array<{ sandbox: string; grant: string }> {
  return listSandboxDirs().flatMap(e => readGrantsFrom(e.dir).map(grant => ({ sandbox: e.name, grant })))
}

/** The sandbox a short host (<label>.<apps domain>) belongs to by its grants, and the label; null when no grant
 * covers it, or more than one sandbox's does (a hand-edited file: closed) */
export function shortHostTarget(host: string, grants: Array<{ sandbox: string; grant: string }> = allGrants(), env: NodeJS.ProcessEnv = process.env): { sandbox: string; label: string } | null {
  const h = host.replace(/:\d+$/, '').toLowerCase()
  const suffix = `.${appsDomain(env)}`
  if (!h.endsWith(suffix)) return null
  const label = h.slice(0, -suffix.length)
  if (!LABEL.test(label)) return null
  const owners = [...new Set(grants.filter(g => grantCovers(g.grant, label)).map(g => g.sandbox))]
  return owners.length === 1 ? { sandbox: owners[0], label } : null
}

/** The short addresses an app answers at: its p9m.subdomain, when one of the sandbox's grants covers it */
export function alsoHosts(link: { subdomain?: string }, grants: string[], env: NodeJS.ProcessEnv = process.env): string[] {
  const l = link.subdomain
  return l && !/-(tcp|docker)$/.test(l) && grants.some(g => grantCovers(g, l)) ? [`${l}.${appsDomain(env)}`] : []
}

/** The context a sandbox's grant is checked in: every sandbox's raw name, its own included (a grant inside its own
 * prefix would be its own router's address), and the other sandboxes' grants */
export function grantContextFor(sandbox: string, sandboxes: string[], grants: Array<{ sandbox: string; grant: string }>, env: NodeJS.ProcessEnv = process.env): GrantContext {
  return { rawNames: sandboxes.map(n => rawNameOf(n)).filter((r): r is string => !!r), others: grants.filter(g => g.sandbox !== sandbox).map(g => g.grant), env }
}

/** The same as things are now. The sandboxes of the pool count too: their names are taken */
export const grantContextOf = (sandbox: string, env: NodeJS.ProcessEnv = process.env): GrantContext =>
  grantContextFor(sandbox, allSandboxDirs().map(e => e.name), allGrants(), env)

/** The sandbox's grants that may not be routed now, and why (a later clash: a new sandbox, a host setting, a hand edit) */
export function inactiveGrants(name: string, env: NodeJS.ProcessEnv = process.env): Array<{ name: string; reason: string }> {
  const c = grantContextOf(name, env)
  return readGrants(name).flatMap(g => { const reason = grantProblem(g, c); return reason ? [{ name: g, reason }] : [] })
}

/** Every sandbox's grants that may be used now (the others are shown as not active, and resolve nothing) */
export function allActiveGrants(env: NodeJS.ProcessEnv = process.env): Array<{ sandbox: string; grant: string }> {
  const names = allSandboxDirs().map(e => e.name)
  const all = allGrants()
  return all.filter(g => grantProblem(g.grant, grantContextFor(g.sandbox, names, all, env)) === null)
}

/** One sandbox's grants that may be used now */
export function activeGrants(name: string, env: NodeJS.ProcessEnv = process.env): string[] {
  return allActiveGrants(env).filter(g => g.sandbox === name).map(g => g.grant)
}
