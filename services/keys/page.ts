import { addAuditDetail } from '../audit/context'
import { getOwnedMeta } from '../access'
import { egressActive, gatewayOf } from '../egress/gateways'
import { bodyOf, errorResponse } from '../egress/route'
import { EgressError } from '../egress/rules'
import { requirePrincipal, type Principal } from '../principal'
import { CERTIFICATE_MAX, GITHUB_TOKEN, givenProblem, REPOS_MAX, VALUE_MAX, type Given } from './given'
import { repoOf } from './request'
import { ENTRY_NAME, P9M_TOKEN } from './p9m'
import type { KeyView, Tick, WebAuth } from './store'
import { keys, which } from './web'
import { USES_MAX, type KeysOps, type Repo, type Which } from './wire'

/** A key as the page shows it: never its secret. sandboxes: the names of those that may use it */
export type KeyOut = Omit<KeyView, 'uses'> & { sandboxes: string[] }
/** The user's list. available: service: p9m-keys does not answer; locked: the keys on the disk do not open */
export interface KeysView { available: 'yes' | 'service' | 'locked'; keys: KeyOut[] }
/** A sandbox's Keys tab */
export interface SandboxKeysView {
  /** gateway: the sandbox has none, so nothing reaches p9m-keys from it */
  available: KeysView['available'] | 'gateway'
  /** Its owner sees all their keys, an admin those it may use */
  keys: Array<Omit<KeyOut, 'sandboxes'> & { use: boolean }>
  /** set: its owner alone; remove: an admin too */
  may: { set: boolean; remove: boolean }
}

const SESSION_ONLY = 'Keys are given in Purgatorium, signed in: no token can, ADMIN_TOKEN included'
const OWNER_ONLY = "Only the sandbox's owner lets it use a key"
const DOWN = "The service that holds the keys (p9m-keys) does not answer. After an upgrade: is this version's docker-compose.yml in place?"
const GONE = 'This key is not here any more'

/** A route of the keys: a browser session only. An answer is never kept by a browser */
async function route(req: Request, run: (p: Principal) => Promise<unknown>): Promise<Response> {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  if (p.via !== 'session') return Response.json({ error: SESSION_ONLY }, { status: 403 })
  try { return Response.json(await run(p), { headers: { 'cache-control': 'no-store' } }) } catch (err) { return errorResponse(err) }
}
/** The user's own list */
export const keysRoute = (req: Request, run: (p: Principal) => Promise<KeysView>): Promise<Response> => route(req, run)
/** A sandbox's: its owner's or an admin's. Someone else's is as a missing one */
export const sandboxKeysRoute = (req: Request, run: (w: Which, p: Principal) => Promise<SandboxKeysView>): Promise<Response> => route(req, async p => {
  const name = part(req, 2)
  await getOwnedMeta(p, name)
  const w = which(name)
  if (!w) throw new Error(`Sandbox not found: ${name}`)
  return run(w, p)
})
const part = (req: Request, n: number): string => new URL(req.url).pathname.split('/')[n] ?? ''
const idOf = (req: Request, n: number): string => {
  const id = part(req, n)
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new EgressError(404, GONE)
  return id
}

/** p9m-keys' answer. Its own words for why not go to the log alone */
async function ask<K extends keyof KeysOps>(op: K, args: KeysOps[K]['in']): Promise<KeysOps[K]['out']> {
  try { return await (keys().call as (op: K, args: KeysOps[K]['in']) => Promise<KeysOps[K]['out']>)(op, args) } catch (err) {
    console.error(`[keys] ${err instanceof Error ? err.message : 'no answer'}`)
    throw new EgressError(503, DOWN)
  }
}

/** Ticked for a sandbox that is there now, and is still this user's */
const stands = (owner: string) => (u: Tick): boolean => { const w = which(u.name); return w !== null && w.owner === owner && w.created === u.created }
const outOf = (owner: string) => ({ uses, ...k }: KeyView): KeyOut => ({ ...k, sandboxes: uses.filter(stands(owner)).map(u => u.name) })

export async function keysView(p: Principal): Promise<KeysView> {
  let r: KeysOps['keys.list']['out']
  try { r = await ask('keys.list', { owner: p.sub }) } catch { return { available: 'service', keys: [] } }
  return { available: r.problem ? 'locked' : 'yes', keys: r.keys.map(outOf(p.sub)) }
}

export async function sandboxKeysView(w: Which, p: Principal): Promise<SandboxKeysView> {
  const may = { set: w.owner === p.sub, remove: w.owner === p.sub || p.role === 'admin' }
  let r: KeysOps['keys.list']['out']
  try { r = await ask('keys.list', { owner: w.owner }) } catch { return { available: 'service', keys: [], may } }
  const list = r.keys.map(({ uses, ...k }) => ({ ...k, use: uses.some(u => u.name === w.name && u.created === w.created) }))
  return { available: r.problem ? 'locked' : !egressActive() || !gatewayOf(w.name) ? 'gateway' : 'yes', keys: may.set ? list : list.filter(k => k.use), may }
}

/** The count first: a detail is cut at 512 characters */
const counted = (names: string[]) => names.length ? `${names.length}: ${names.join(', ')}` : '0'

function reposOf(given: unknown): Repo[] {
  if (!Array.isArray(given) || !given.length) throw new EgressError(400, 'Name at least one repository: owner/repository')
  const list = new Map<string, boolean>()
  given.forEach((g: unknown, i) => {
    const r = (typeof g === 'string' ? { repo: g } : g ?? {}) as { repo?: unknown; write?: unknown }
    const repo = typeof r.repo === 'string' ? repoOf(r.repo) : null
    if (!repo) throw new EgressError(400, `Number ${i + 1} is not a repository: write it as owner/repository`)
    if (r.write !== undefined && typeof r.write !== 'boolean') throw new EgressError(400, `Number ${i + 1}: write is true or false`)
    const write = r.write === true
    if ((list.get(repo) ?? write) !== write) throw new EgressError(400, `${repo} is listed twice, for reading only and for writing: leave it in one place`)
    list.set(repo, write)
  })
  if (list.size > REPOS_MAX) throw new EgressError(400, `At most ${REPOS_MAX} repositories`)
  return [...list].map(([repo, write]) => ({ repo, write }))
}

function authOf(a: unknown): WebAuth {
  const { as = 'bearer', user, header } = (a && typeof a === 'object' ? a : {}) as Record<string, unknown>
  if (as === 'bearer') return { as }
  if (as === 'basic' && typeof user === 'string' && user.length <= 320) return { as, user }
  if (as === 'header' && typeof header === 'string' && header.length <= 64) return { as, header }
  throw new EgressError(400, 'auth is {"as": "bearer"}, {"as": "basic", "user": "…"} or {"as": "header", "header": "X-Api-Key"}')
}

/** The secret and what it is for, from a body. Nothing of a secret is ever in an error, the log or the audit log */
function givenOf(b: Record<string, unknown>, fresh: boolean): Given {
  const text = (v: unknown, max: number, error: string): string => { if (typeof v !== 'string' || !v || v.length > max) throw new EgressError(400, error); return v }
  const address = () => text(b.address, 300, 'Give the address: https:// and the name of the server')
  let g: Given
  switch (b.kind) {
    case 'github': {
      const repos = reposOf(b.repos)
      if (b.token === undefined && !fresh) { g = { kind: 'github', token: null, repos }; break }
      if (typeof b.token !== 'string' || !GITHUB_TOKEN.test(b.token)) {
        throw new EgressError(400, typeof b.token === 'string' && /^gh[a-z]_/.test(b.token)
          ? 'This is not a fine-grained token. A classic one (ghp_…) opens everything its user can reach: make a fine-grained one at GitHub, for these repositories only'
          : 'This is not a fine-grained GitHub token: it begins with github_pat_')
      }
      g = { kind: 'github', token: b.token, repos }
      break
    }
    case 'p9m': {
      if (typeof b.token !== 'string' || !P9M_TOKEN.test(b.token)) throw new EgressError(400, 'This is not an access token of a p9m server: it begins with p9m_. An ADMIN_TOKEN is not taken: it opens everything there')
      const certificate = b.certificate === undefined || b.certificate === null ? null : text(b.certificate, CERTIFICATE_MAX, 'Not a .pem file with a client certificate and its key')
      g = { kind: 'p9m', address: address(), token: b.token, certificate }
      break
    }
    case 'web': g = { kind: 'web', address: address(), auth: authOf(b.auth), token: text(b.token, 8192, 'The token is missing, or longer than 8192 characters') }; break
    case 'plain': g = { kind: 'plain', value: text(b.value, VALUE_MAX, `The secret is missing, or longer than ${VALUE_MAX} characters`) }; break
    default: throw new EgressError(400, 'kind is github, p9m, web or plain')
  }
  const problem = givenProblem(g)
  if (problem) throw new EgressError(400, problem)
  return g
}

/**
 * POST (a new one) and PUT /keys/:id: {name, sandboxes, kind, …}. Without kind, PUT leaves the secret and what it is for. With
 * it all of them come again, so that no token goes to an address it was not given for; only GitHub's may stay for another list.
 */
export async function setKey(req: Request, p: Principal): Promise<KeysView> {
  const id = req.method === 'POST' ? null : idOf(req, 2), b = await bodyOf(req)
  if (typeof b.name !== 'string' || !ENTRY_NAME.test(b.name)) throw new EgressError(400, 'The name is of a-z, 0-9 and -, at most 32: it is part of an address in the sandbox')
  if (!Array.isArray(b.sandboxes) || b.sandboxes.length > USES_MAX || b.sandboxes.some(s => typeof s !== 'string')) throw new EgressError(400, `sandboxes is a list of your sandboxes' names, at most ${USES_MAX}`)
  const uses = [...new Set(b.sandboxes as string[])].map((name): Tick => {
    const w = /^[a-z0-9][a-z0-9_-]{0,127}$/.test(name) ? which(name) : null
    if (!w || w.owner !== p.sub) throw new EgressError(400, `You have no sandbox named ${name.slice(0, 128)}`)
    return { name, created: w.created }
  })
  const given = id !== null && b.kind === undefined ? null : givenOf(b, id === null)
  addAuditDetail({
    key: b.name, sandboxes: counted(uses.map(u => u.name)), new_secret: given !== null && (given.kind !== 'github' || given.token !== null), ...(given ? { kind: given.kind } : {}),
    ...(given?.kind === 'github' ? { repositories: counted(given.repos.map(r => r.repo)), write: counted(given.repos.filter(r => r.write).map(r => r.repo)) } : {}),
    ...(given && 'address' in given ? { address: given.address.trim() } : {}),
  })
  const done = await ask('keys.set', { owner: p.sub, id, name: b.name, uses, given })
  if ('error' in done) throw new EgressError(done.error === GONE ? 404 : 422, done.error)
  return keysView(p)
}

const nameOf = async (owner: string, id: string) => (await ask('keys.list', { owner })).keys.find(k => k.id === id)?.name

export async function removeKey(req: Request, p: Principal): Promise<KeysView> {
  const id = idOf(req, 2), name = await nameOf(p.sub, id)
  if (name) addAuditDetail({ key: name })
  if (!await ask('keys.remove', { owner: p.sub, id })) throw new EgressError(404, GONE)
  return keysView(p)
}

/** PUT /sandboxes/:name/keys/:id {use}: its owner ticks and unticks; an admin takes away only, and the key stays its owner's */
export async function useKey(req: Request, w: Which, p: Principal): Promise<SandboxKeysView> {
  const id = idOf(req, 4), { use } = await bodyOf(req)
  if (typeof use !== 'boolean') throw new EgressError(400, 'use is true or false')
  if (use && w.owner !== p.sub) throw new EgressError(403, OWNER_ONLY)
  const name = await nameOf(w.owner, id)
  if (name) addAuditDetail({ key: name })
  addAuditDetail({ use })
  if (!await ask('keys.use', { ...w, id, use })) throw new EgressError(404, GONE)
  return sandboxKeysView(w, p)
}
