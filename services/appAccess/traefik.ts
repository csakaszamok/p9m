import { allSandboxDirs, listSandboxDirs, ownerOfSandbox } from '../sandboxPaths'
import { rememberedAccess, rememberedAllow, rememberedApps, appLinks, forgetAppLinks, carrierAway, linksUnread, type AppLink, type AccessMap } from '../appLinks'
import { executor, systemCaller } from '../executor'
import { sandboxAccess } from './hosts'
import { rebuildIndex } from './index'
import { readGrants, grantCovers, grantProblem, allGrants, grantContextFor, activeGrants } from '../appNames'
import { appsDomain } from '../domains'
import { rawNameOf } from '../naming'
import { appsAsk, certificatesAsked } from '../consoleTls'
import { OWN_HEADER } from './certificate'

/**
 * What Traefik's HTTP provider reads every 2 s: access-<name> for every sandbox, used by its router before Sablier.
 * All its apps public: a no-op (it only removes a client-sent X-P9m-User), so the apps do not depend on Purgatorium;
 * otherwise a forwardAuth to /auth/app. Every known sandbox has one: a router referencing a missing one is disabled.
 * While the server asks for a certificate, public ones have the forwardAuth too, with the browser's certificate; one
 * with an app that asks by itself (p9m.access: certificate) always.
 * A ready one of the pool has the forwardAuth (which answers 404), or its first app would wait for the next poll.
 */
export interface TraefikDeps {
  sandboxes: () => string[]
  /** One that is nobody's: closed, whatever is remembered of its apps */
  nobodys?: (name: string) => boolean
  access: (name: string) => AccessMap | null
  /** The running sandboxes' links, as the last refresh read them */
  running: () => Map<string, AppLink[]>
  /** A sandbox's granted app names */
  grants: (name: string) => string[]
  /** Why a sandbox's grant may not be routed now (null: it may); checked on every build, not only when granted */
  problem: (sandbox: string, grant: string) => string | null
  /** Whether every visitor needs a client certificate (services/consoleTls.ts) */
  certificates: () => boolean
  env: NodeJS.ProcessEnv
}
let lastLive = new Map<string, AppLink[]>()
/** Built once per answer: every sandbox's raw name and grants */
function problemNow(names: string[], env: NodeJS.ProcessEnv): (sandbox: string, grant: string) => string | null {
  const grants = allGrants()
  return (sandbox, grant) => grantProblem(grant, grantContextFor(sandbox, names, grants, env))
}
const defaults = (): TraefikDeps => {
  const all = allSandboxDirs(), names = all.map(e => e.name), nobodys = new Set(all.filter(e => e.nobodys).map(e => e.name))
  return {
    sandboxes: () => names, nobodys: name => nobodys.has(name), access: rememberedAccess, running: () => lastLive, grants: readGrants,
    problem: problemNow(names, process.env), certificates: certificatesAsked, env: process.env,
  }
}
const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/

const NOOP = { headers: { customRequestHeaders: { 'X-P9m-User': '' } } }
const AUTH = { forwardAuth: { address: 'http://p9m-internal:3001/auth/app', trustForwardHeader: true, authResponseHeaders: ['X-P9m-User', 'Cookie'] } }
/** With a certificate asked for: what the browser showed goes to /auth/app, and no further */
const CERTIFICATE = {
  'visitor-certificate': { passTLSClientCert: { pem: true } },
  'visitor-auth': AUTH,
  'visitor-done': { headers: { customRequestHeaders: { 'X-Forwarded-Tls-Client-Cert': '', [OWN_HEADER]: '' } } },
}
const WITH_CERTIFICATE = { chain: { middlewares: Object.keys(CERTIFICATE).map(m => `${m}@http`) } }

type Section = Record<string, object>
const asksByItself = (access: AccessMap | null): boolean => Object.values(access ?? {}).includes('certificate')

export function traefikAccessConfig(deps: Partial<TraefikDeps> = {}): { http: { middlewares?: Section; routers?: Section } } {
  const d = { ...(deps.problem && deps.running && deps.grants && deps.certificates && deps.env ? {} as TraefikDeps : defaults()), ...deps } as TraefikDeps
  const certificates = d.certificates()
  const middlewares: Record<string, object> = {}
  const routers: Record<string, object> = {}
  // From the labels of every app (not only those frps serves yet); none known (just created): forwardAuth, never open
  for (const name of d.sandboxes()) {
    const access = d.access(name)
    middlewares[`access-${name}`] = certificates || asksByItself(access) ? WITH_CERTIFICATE : !d.nobodys?.(name) && sandboxAccess(access) === 'public' ? NOOP : AUTH
  }
  if (certificates || Object.values(middlewares).includes(WITH_CERTIFICATE)) Object.assign(middlewares, CERTIFICATE)
  // App names the admin granted: a router per covered p9m.subdomain of a running sandbox, through the same access and
  // Sablier, then the Host its frps knows (the app's prefixed address). Asleep: no router, the catch-all wakes it
  const domain = appsDomain(d.env)
  for (const [name, links] of d.running()) {
    const grants = d.grants(name).filter(g => d.problem(name, g) === null)
    if (!grants.length || !middlewares[`access-${name}`]) continue
    for (const l of links) {
      const label = l.subdomain
      if (!label || !LABEL.test(label) || /-(tcp|docker)$/.test(label) || !grants.some(g => grantCovers(g, label))) continue
      // _ is in neither a sandbox name nor a DNS label, so two sandboxes' names never make the same key
      const id = `${name}_${label}`
      routers[`appname_${id}`] = { rule: `Host(\`${label}.${domain}\`)`, entryPoints: ['web', 'websecure'], priority: 2,
        middlewares: [`access-${name}@http`, `sablier-${name}@docker`, `apphost_${id}@http`], service: `frps-${name}@docker` }
      middlewares[`apphost_${id}`] = { headers: { customRequestHeaders: { Host: l.url.toLowerCase() } } }
    }
  }
  // Traefik refuses the whole configuration when a section is an empty map, so an empty one is left out
  const http: { middlewares?: Section; routers?: Section } = {}
  if (Object.keys(middlewares).length) http.middlewares = middlewares
  if (Object.keys(routers).length) http.routers = routers
  return { http }
}

export interface RefreshDeps {
  /** null: it cannot be told now */
  running: () => Promise<string[] | null>
  links: (name: string) => Promise<unknown>
  away: (name: string) => boolean
  /** Its links could not be read */
  unread: (name: string) => boolean
  ownerOf: (name: string) => string | null
}
const refreshDefaults: RefreshDeps = {
  running: async () => (await executor().call(systemCaller('access'), 'sandboxes.list', {}).catch(() => null))?.filter(c => c.status === 'running').map(c => c.name) ?? null,
  // Afresh, past appLinks' 10 s cache: a new label applies within one round, not two
  links: name => { forgetAppLinks(name); return appLinks(name) },
  away: carrierAway,
  unread: linksUnread,
  ownerOf: ownerOfSandbox,
}

/** One that drips its answer for half a minute does not keep the others' new levels waiting, nor do an owner's all together: they have more than two at once only while nobody else waits */
const AT_ONCE = 16, OF_OWNER = 4, WHILE_OTHERS_WAIT = 2

/**
 * Reads the running sandboxes' app links (and so their p9m.access) every 10 s: a new label applies within seconds. One
 * that runs and could not be read keeps what it had before: its Docker or the reader that is away for a moment takes no
 * app's name from it. Who may open the app is asked at each visit all the same.
 */
export async function refreshRunningLinks(deps: Partial<RefreshDeps> = {}, before: Map<string, AppLink[]> = new Map()): Promise<Map<string, AppLink[]>> {
  const d = { ...refreshDefaults, ...deps }
  const running = await d.running()
  if (!running) return before
  const names = new Set(running), live = new Map<string, AppLink[]>()
  for (const name of names) if (before.has(name)) live.set(name, before.get(name)!)
  const busy = new Map<string, number>()
  let away = false
  /** The next one whose owner has not too many under way */
  const next = (): { name: string; owner: string } | null => {
    let first: { name: string; owner: string } | null = null
    for (const name of names) {
      const owner = d.ownerOf(name) ?? `/${name}`, mine = busy.get(owner) ?? 0
      if (mine < WHILE_OTHERS_WAIT) { first = { name, owner }; break }
      if (mine < OF_OWNER) first ??= { name, owner }
    }
    if (first) names.delete(first.name)
    return first
  }
  const read = async (name: string): Promise<void> => {
    const links = await d.links(name).catch(() => null)
    if (Array.isArray(links) && !d.unread(name)) live.set(name, links as AppLink[])
    if (d.away(name)) away = true
  }
  await new Promise<void>(done => {
    let under = 0
    const more = () => {
      // Away: each of the others would wait its 5 s for the same. The next round reads them
      for (let one = !away && under < AT_ONCE ? next() : null; one; one = under < AT_ONCE ? next() : null) {
        const { name, owner } = one
        under++
        busy.set(owner, (busy.get(owner) ?? 0) + 1)
        void read(name).finally(() => { under--; busy.set(owner, busy.get(owner)! - 1); more() })
      }
      if (!under) done()
    }
    more()
  })
  return live
}

/** A sandbox's granted short labels in use: each app whose p9m.subdomain a grant covers → its prefixed link name */
export function shortLabelsOf(name: string, links: AppLink[] | null = rememberedApps(name), grants: string[] = activeGrants(name)): Record<string, string> {
  const out: Record<string, string> = {}
  for (const l of links ?? []) {
    if (l.subdomain && !/-(tcp|docker)$/.test(l.subdomain) && grants.some(g => grantCovers(g, l.subdomain!))) out[l.subdomain] = l.url.toLowerCase().split('.')[0]
  }
  return out
}

/** One round: the running sandboxes' labels, then the in-memory index forwardAuth answers from. */
async function refreshAccess(): Promise<void> {
  // Reading the links also remembers every app's level from the labels (appLinks)
  lastLive = await refreshRunningLinks({}, lastLive)
  rebuildAccessIndex()
}

/** The index forwardAuth answers from, rebuilt from the levels remembered now (a VM's ports just saved), without a round. */
export function rebuildAccessIndex(): void {
  const all = listSandboxDirs()
  appsAsk(all.some(e => asksByItself(rememberedAccess(e.name))))
  rebuildIndex({ sandboxes: all.map(e => ({ name: e.name, owner: e.owner })), accessOf: rememberedAccess, allowOf: rememberedAllow, shortsOf: shortLabelsOf, env: process.env })
}

let timer: NodeJS.Timeout | null = null
export function startAccessRefresher(): void {
  if (timer) return
  // One round at a time: on a busy server a round can take longer than 10 s, and rounds piling up make it busier
  let busy = false
  const round = () => {
    if (busy) return
    busy = true
    refreshAccess().catch(err => console.error('[access]', err)).finally(() => { busy = false })
  }
  round()
  timer = setInterval(round, 10_000)
  timer.unref()
}
