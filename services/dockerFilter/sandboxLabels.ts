/**
 * What Traefik, Sablier and Docker's DNS take from a sandbox's containers: the labels of its one router, and its names
 * on traefik-net, where Purgatorium's own services are. Both exactly the runtimes' own (runtimes/*.yaml), or a
 * container could answer in place of Purgatorium's address, or of its registry caches.
 *
 * Only Node's standard library: this runs in the docker-filter container, beside the Docker socket.
 */
import { isEmpty, isObj, PROJECT, Refused, SERVICE, type Labels, type Obj } from './refused'

// Each is read by whoever finds its sandbox refused: a plain sentence, with why
export const LABEL_RULE = "a sandbox has only the Traefik and Sablier labels of the runtimes Purgatorium ships, or it could take another address than its own"
const COPY = 'copy it to a new sandbox with another name (clone-sandbox.mjs pack, then unpack: docs, Copy a sandbox), its data is still there; then delete it'
export const OWN_HOST_RULE = `this sandbox's addresses would take one of Purgatorium's own: ${COPY}`
export const JOIN_RULE = 'of a sandbox only frps and socat are on traefik-net, where other sandboxes are'
export const ALIAS_RULE = "on traefik-net a sandbox has only its own names, or it could stand in for one of Purgatorium's services"
export const STACK_NAME_RULE = `this sandbox has the name of one of Purgatorium's own services on traefik-net: ${COPY}`

/**
 * The names by which Purgatorium's web, Traefik and the sandboxes find its services, beside <stack>-<service>-1: the
 * services of docker-compose.yml on traefik-net or on a network of one that is there, and their aliases (a test holds
 * the two together). Not the others: a sandbox "login" (p9m-login) takes nothing, nobody asks for that name.
 */
export const STACK_SERVICES: readonly string[] = [
  'p9m', 'registry', 'traefik', 'sablier', 'registry-cache', 'registry-cache-ghcr',
  'p9m-internal', 'p9m-registry-cache', 'p9m-registry-cache-ghcr', 'p9m-invite', 'p9m-gateway', 'server-link', 'server-link-to',
]
/** ownProject '': not known (the executor's create, which asks for the others) */
export const isStackName = (name: string, ownProject = ''): boolean =>
  STACK_SERVICES.includes(name) || (!!ownProject && STACK_SERVICES.some(s => name === `${ownProject}-${s}-1`))

/** The names a container of a sandbox may have on traefik-net; null: it may not be there */
export function traefikAliases(labels: Labels): string[] | null {
  const project = labels[PROJECT], service = labels[SERVICE]
  if (service !== 'frps' && service !== 'socat') return null
  // Compose gives each its container's name and its service's; frps answers for the sandbox (runtimes/*.yaml)
  return [`${project}-${service}`, `${project}-${service}-1`, service, ...(service === 'frps' ? [project] : [])]
}

/** A container's place on traefik-net (an EndpointConfig), at a create or a connect: its names and nothing else */
export function checkTraefikEndpoint(endpoint: unknown, labels: Labels, ownProject: string, at: string): Obj {
  const names = traefikAliases(labels)
  if (!names) throw new Refused(JOIN_RULE, at)
  if (!isEmpty(endpoint) && !isObj(endpoint)) throw new Refused('shape', at)
  const out: Obj = {}
  for (const [key, v] of Object.entries(isObj(endpoint) ? endpoint : {})) {
    // An address of its choosing could be the one Traefik has when it is back up
    if (key !== 'Aliases') {
      if (!isEmpty(v) && !(key === 'IPAMConfig' && isObj(v) && Object.values(v).every(isEmpty))) throw new Refused('not allowed', `${at}.${key}`)
      continue
    }
    if (isEmpty(v)) continue
    if (!Array.isArray(v) || v.some(a => !names.includes(a as string))) throw new Refused(ALIAS_RULE, `${at}.Aliases`)
    if (v.some(a => a === labels[PROJECT] && isStackName(a, ownProject))) throw new Refused(STACK_NAME_RULE, `${at}.Aliases`)
    out.Aliases = v
  }
  return out
}

const DOMAIN = '[a-z0-9_-]+(?:\\.[a-z0-9_-]+)*'
const DURATION = /^(?:\d+(?:\.\d+)?(?:ms|s|m|h))+$/
const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The labels of socat's router, each with what its value may be; all of them or none */
function routerLabels(name: string, raw: string, ownHosts: string[]): Record<string, (v: string) => boolean> {
  const is = (want: string) => (v: string) => v === want
  const middleware = `traefik.http.middlewares.sablier-${name}.plugin.sablier`
  const rule = new RegExp(`^HostRegexp\\(\`\\^${literal(raw)}-\\[a-z0-9-\\]\\+\\[\\.\\](${DOMAIN})\\$\`\\)$`)
  return {
    'traefik.enable': is('true'),
    // Any domain: a sandbox that was held while APPS_DOMAIN changed has the former one until the next start
    [`traefik.http.routers.frps-${name}.rule`]: v => {
      const domain = rule.exec(v)?.[1]
      if (domain === undefined) return false
      const takes = new RegExp(`^${literal(raw)}-[a-z0-9-]+[.]${domain}$`, 'i')
      if (ownHosts.some(h => takes.test(h))) throw new Refused(OWN_HOST_RULE, `Labels.traefik.http.routers.frps-${name}.rule`)
      return true
    },
    [`traefik.http.routers.frps-${name}.middlewares`]: is(`access-${name}@http,sablier-${name}`),
    [`traefik.http.routers.frps-${name}.entrypoints`]: is('web,websecure'),
    [`${middleware}.sablierUrl`]: is('http://sablier:10000'),
    [`${middleware}.group`]: is(name),
    [`${middleware}.sessionDuration`]: v => DURATION.test(v),
    // Shown on the page while it wakes. YAML may have read the name as a number (1e3) or a date
    [`${middleware}.dynamic.displayName`]: v => /^[\w.:+-]*$/.test(v),
    [`${middleware}.dynamic.theme`]: is('p9m'),
    [`${middleware}.dynamic.refreshFrequency`]: is('3s'),
    [`traefik.http.services.frps-${name}.loadbalancer.server.url`]: is(`http://${name}-socat:8080`),
    'traefik.docker.network': is('traefik-net'),
  }
}

/**
 * Every label Traefik or Sablier reads, on a sandbox's container (its egress gateway too) or a helper, which has none.
 * Their keys in any case: Traefik does not look at it. The rest (p9m.*, compose's own) is Purgatorium's.
 */
export function checkRoutingLabels(labels: Labels, sandboxPrefix: string, ownHosts: string[]): void {
  const name = labels[PROJECT]
  const keys = Object.keys(labels)
  const traefik = keys.filter(k => /^\s*traefik/i.test(k))
  for (const key of keys.filter(k => /^\s*sablier/i.test(k))) {
    const want = name === undefined ? undefined : key === 'sablier.enable' ? 'true' : key === 'sablier.group' ? name : undefined
    if (want === undefined || labels[key] !== want) throw new Refused(LABEL_RULE, `Labels.${printable(key)}`)
  }
  if (!traefik.length) return
  const allowed = name !== undefined && labels[SERVICE] === 'socat' ? routerLabels(name, name.slice(sandboxPrefix.length), ownHosts) : {}
  for (const key of traefik) if (!Object.prototype.hasOwnProperty.call(allowed, key) || !allowed[key](labels[key])) throw new Refused(LABEL_RULE, `Labels.${printable(key)}`)
  // Without its middlewares the router would let anyone in, past app access
  for (const key of Object.keys(allowed)) if (labels[key] === undefined) throw new Refused(LABEL_RULE, `Labels.${key}`)
}
/** A key goes into the log and the answer: one short line */
const printable = (key: string) => key.replace(/[^\x21-\x7e]/g, '?').slice(0, 120)
