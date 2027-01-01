import { addAuditDetail } from '../audit/context'
import { getOwnedMeta } from '../access'
import { egressActive, gatewayOf } from '../egress/gateways'
import { bodyOf, errorResponse } from '../egress/route'
import { EgressError } from '../egress/rules'
import { requirePrincipal, type Principal } from '../principal'
import { repoOf } from './request'
import { certificateProblem, ENTRY_NAME, P9M_TOKEN, serverOf } from './p9m'
import type { GithubView, P9mView } from './store'
import { keys, which } from './web'
import { CERTIFICATE_MAX, GITHUB_TOKEN, REPOS_MAX, type KeysOps, type Repo, type Which } from './wire'

/** What the Keys tab shows: never a token */
export interface KeysView {
  /** gateway: the sandbox has none, so nothing reaches p9m-keys from it; service: p9m-keys does not answer */
  available: 'yes' | 'gateway' | 'service'
  github: GithubView | null
  /** The other p9m servers it may use */
  p9m: P9mView[]
  /** set: its owner alone; remove: an admin too */
  may: { set: boolean; remove: boolean }
}

const SESSION_ONLY = "A sandbox's tokens are given in Purgatorium, signed in: no token can, ADMIN_TOKEN included"
const OWNER_ONLY = "Only the sandbox's owner gives it a token"
const DOWN = "The service that holds the tokens (p9m-keys) does not answer. After an upgrade: is this version's docker-compose.yml in place?"

/** A route of the Keys tab: a browser session only, the owner's or an admin's. Someone else's sandbox is as a missing one */
export async function keysRoute(req: Request, run: (w: Which, p: Principal) => Promise<KeysView>): Promise<Response> {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  if (p.via !== 'session') return Response.json({ error: SESSION_ONLY }, { status: 403 })
  const name = new URL(req.url).pathname.split('/')[2]
  try {
    await getOwnedMeta(p, name)
    const w = which(name)
    if (!w) throw new Error(`Sandbox not found: ${name}`)
    return Response.json(await run(w, p), { headers: { 'cache-control': 'no-store' } })
  } catch (err) {
    return errorResponse(err)
  }
}

/** p9m-keys' answer. Its own words for why not go to the log alone */
async function ask<K extends keyof KeysOps>(op: K, args: KeysOps[K]['in']): Promise<KeysOps[K]['out']> {
  try { return await (keys().call as (op: K, args: KeysOps[K]['in']) => Promise<KeysOps[K]['out']>)(op, args) } catch (err) {
    console.error(`[keys] ${err instanceof Error ? err.message : 'no answer'}`)
    throw new EgressError(503, DOWN)
  }
}

export async function keysView(w: Which, p: Principal): Promise<KeysView> {
  const may = { set: w.owner === p.sub, remove: w.owner === p.sub || p.role === 'admin' }
  if (!egressActive() || !gatewayOf(w.name)) return { available: 'gateway', github: null, p9m: [], may }
  try { return { available: 'yes', github: await ask('github.get', w), p9m: await ask('servers.list', w), may } } catch { return { available: 'service', github: null, p9m: [], may } }
}

/** PUT: {token?, repos}; a repository as owner/name, or {repo, write}: reading unless write is true. Nothing of a token is ever in an answer, the log or the audit log */
export async function setGithub(req: Request, w: Which, p: Principal): Promise<KeysView> {
  if (w.owner !== p.sub) throw new EgressError(403, OWNER_ONLY)
  const { token, repos: given } = await bodyOf(req)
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
  const repos: Repo[] = [...list].map(([repo, write]) => ({ repo, write }))
  if (repos.length > REPOS_MAX) throw new EgressError(400, `At most ${REPOS_MAX} repositories`)
  if (token !== undefined && (typeof token !== 'string' || !GITHUB_TOKEN.test(token))) {
    throw new EgressError(400, typeof token === 'string' && /^gh[a-z]_/.test(token)
      ? 'This is not a fine-grained token. A classic one (ghp_…) opens everything its user can reach: make a fine-grained one at GitHub, for these repositories only'
      : 'This is not a fine-grained GitHub token: it begins with github_pat_')
  }
  addAuditDetail({ repositories: counted(repos), write: counted(repos.filter(r => r.write)), new_token: token !== undefined })
  if (!await ask('github.set', { ...w, token: token ?? null, repos })) throw new EgressError(409, 'No token is kept for this sandbox any more: give it again')
  return keysView(w, p)
}

/** The count first: a detail is cut at 512 characters */
const counted = (repos: Repo[]) => repos.length ? `${repos.length}: ${repos.map(r => r.repo).join(', ')}` : '0'

export async function removeGithub(w: Which, p: Principal): Promise<KeysView> {
  await ask('github.remove', w)
  return keysView(w, p)
}

const entryOf = (req: Request): string => {
  const entry = new URL(req.url).pathname.split('/')[5] ?? ''
  if (!ENTRY_NAME.test(entry)) throw new EgressError(400, 'The name is of a-z, 0-9 and -, at most 32: it is part of an address in the sandbox')
  return entry
}

/** PUT: {address, token, certificate?}: all of it each time, so that no token goes to an address it was not given for */
export async function setServer(req: Request, w: Which, p: Principal): Promise<KeysView> {
  if (w.owner !== p.sub) throw new EgressError(403, OWNER_ONLY)
  const entry = entryOf(req), { address, token, certificate = null } = await bodyOf(req)
  const server = typeof address === 'string' && address.length <= 300 ? serverOf(address) : { error: 'Give the address of the server: https://p9m.example.com' }
  if ('error' in server) throw new EgressError(400, server.error)
  if (typeof token !== 'string' || !P9M_TOKEN.test(token)) throw new EgressError(400, 'This is not an access token of a p9m server: it begins with p9m_. An ADMIN_TOKEN is not taken: it opens everything there')
  if (certificate !== null && (typeof certificate !== 'string' || certificate.length > CERTIFICATE_MAX)) throw new EgressError(400, 'Not a .pem file with a client certificate and its key')
  const problem = certificate === null ? null : certificateProblem(certificate)
  if (problem) throw new EgressError(400, problem)
  const done = await ask('servers.set', { ...w, entry, address: address as string, token, certificate })
  addAuditDetail({ entry, address: `https://${server.host}:${server.port}`, certificate: certificate !== null })
  if ('error' in done) throw new EgressError(422, done.error)
  addAuditDetail({ sandbox: done.sandbox })
  return keysView(w, p)
}

export async function removeServer(req: Request, w: Which, p: Principal): Promise<KeysView> {
  const entry = entryOf(req)
  addAuditDetail({ entry })
  await ask('servers.remove', { ...w, entry })
  return keysView(w, p)
}
