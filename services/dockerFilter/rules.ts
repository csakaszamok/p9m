/**
 * What Traefik and Sablier may ask the Docker API, how Docker is asked, and what an answer to them may hold
 * (docs/security.md).
 * Everything here is an allowlist: a call, a field or an event that is not named does not pass. No answer carries an
 * environment, a command line or a command's output: a container's details hold every secret of the stack otherwise
 * (Purgatorium's ADMIN_TOKEN among them).
 *
 * Only Node's standard library: this runs in the docker-filter container, beside the Docker socket.
 */

export type Client = 'traefik' | 'sablier'
export type Trim = 'none' | 'list' | 'details' | 'events'
export type Verdict = { allow: false } | { allow: true; trim: Trim }

type Rule = { method: string; path: RegExp; name: string; trim: Trim; clients: Client[] }

const BOTH: Client[] = ['traefik', 'sablier']
// A container id or name. "." and ".." are refused in idOk: Docker cleans the path, so they would name another call
const ID = '[A-Za-z0-9_.-]+'

const RULES: Rule[] = [
  { method: 'GET', path: /^\/_ping$/, name: '/_ping', trim: 'none', clients: BOTH },
  { method: 'HEAD', path: /^\/_ping$/, name: '/_ping', trim: 'none', clients: BOTH },
  { method: 'GET', path: /^\/version$/, name: '/version', trim: 'none', clients: BOTH },
  { method: 'GET', path: /^\/events$/, name: '/events', trim: 'events', clients: BOTH },
  { method: 'GET', path: /^\/containers\/json$/, name: '/containers/json', trim: 'list', clients: BOTH },
  { method: 'GET', path: new RegExp(`^/containers/(${ID})/json$`), name: '/containers/{id}/json', trim: 'details', clients: BOTH },
  // These three only for a container of a sandbox (proxy.ts, by actsOn)
  { method: 'POST', path: new RegExp(`^/containers/(${ID})/start$`), name: '/containers/{id}/start', trim: 'none', clients: ['sablier'] },
  { method: 'POST', path: new RegExp(`^/containers/(${ID})/stop$`), name: '/containers/{id}/stop', trim: 'none', clients: ['sablier'] },
  // Sablier waits for a container it stopped (condition=not-running). The answer holds only an exit code
  { method: 'POST', path: new RegExp(`^/containers/(${ID})/wait$`), name: '/containers/{id}/wait', trim: 'none', clients: ['sablier'] },
]

const VERSION_PREFIX = /^\/v\d+\.\d+(?=\/)/

/** The path of a request url: no query, no API version prefix. */
export function pathOf(url: string): string {
  const q = url.indexOf('?')
  return (q < 0 ? url : url.slice(0, q)).replace(VERSION_PREFIX, '')
}

function ruleOf(client: Client, method: string, url: string): Rule | null {
  const path = pathOf(url)
  const m = method.toUpperCase()
  for (const rule of RULES) {
    if (rule.method !== m || !rule.clients.includes(client)) continue
    const match = rule.path.exec(path)
    if (!match) continue
    if (match[1] === '.' || match[1] === '..') return null
    return rule
  }
  return null
}

/** url as received: path and query. The method in any case. */
export function verdict(client: Client, method: string, url: string): Verdict {
  const rule = ruleOf(client, method, url)
  return rule ? { allow: true, trim: rule.trim } : { allow: false }
}

/** The rule a call passes by, for the log: "GET /containers/{id}/json". Null when it does not pass. */
export function ruleName(client: Client, method: string, url: string): string | null {
  const rule = ruleOf(client, method, url)
  return rule ? `${rule.method} ${rule.name}` : null
}

// Traefik asks for every container at each event, inspects them one by one, and then routes to the running ones with this
// label only (exposedByDefault=false in docker-compose.yml; no sandbox has allownonrunning). Docker looks up the image of
// each container it lists, tens of milliseconds for one, and nearly all sandboxes sleep: so it is asked for those only.
// The label with any value: what counts as true is Traefik's to say
const ROUTED = `filters=${encodeURIComponent(JSON.stringify({ label: ['traefik.enable'], status: ['running'] }))}`

/** The url Docker is asked with, for a call that passes: as it came, but for Traefik's list. */
export function sentUrl(client: Client, method: string, url: string): string {
  if (client !== 'traefik' || ruleOf(client, method, url)?.trim !== 'list') return url
  return `${url.split('?', 1)[0]}?${ROUTED}`
}

const ACT = new RegExp(`^/containers/(${ID})/(start|stop|wait)$`)

/** Of a call that passes: the container it does something to, by the id or name it gives; null for one that only reads. */
export function actsOn(client: Client, method: string, url: string): { id: string; start: boolean } | null {
  const m = ruleOf(client, method, url)?.method === 'POST' ? ACT.exec(pathOf(url)) : null
  return m && { id: m[1], start: m[2] === 'start' }
}

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)

/** A new object with only these keys of the source (those it has). */
function pick(source: unknown, keys: string[]): Obj {
  const out: Obj = {}
  if (!isObj(source)) return out
  for (const k of keys) if (k in source) out[k] = source[k]
  return out
}

/** Sets out[key] to the picked part of source[key], when that is an object with any of the keys. */
function pickInto(out: Obj, source: Obj, key: string, keys: string[]): void {
  if (!isObj(source[key])) return
  const part = pick(source[key], keys)
  if (Object.keys(part).length) out[key] = part
}

/** GET /containers/json: an array of entries; anything else: []. */
export function trimList(body: unknown): unknown {
  if (!Array.isArray(body)) return []
  return body.map(entry => {
    const out = pick(entry, ['Id', 'Names', 'Image', 'ImageID', 'Labels', 'State', 'Status', 'Created', 'Ports', 'NetworkSettings'])
    if (isObj(entry)) pickInto(out, entry, 'HostConfig', ['NetworkMode'])
    return out
  })
}

/** GET /containers/{id}/json: an object; anything else: {}. */
export function trimDetails(body: unknown): unknown {
  if (!isObj(body)) return {}
  const out = pick(body, ['Id', 'Name', 'Created', 'Image', 'RestartCount'])
  if (isObj(body.State)) {
    const state = pick(body.State, ['Status', 'Running', 'Paused', 'Restarting', 'OOMKilled', 'Dead', 'ExitCode', 'StartedAt', 'FinishedAt'])
    pickInto(state, body.State, 'Health', ['Status', 'FailingStreak'])
    if (Object.keys(state).length) out.State = state
  }
  pickInto(out, body, 'Config', ['Labels', 'Image', 'Hostname', 'ExposedPorts'])
  pickInto(out, body, 'HostConfig', ['NetworkMode', 'RestartPolicy'])
  if (isObj(body.NetworkSettings)) out.NetworkSettings = body.NetworkSettings
  return out
}

const EVENT_ACTIONS = new Set(['create', 'start', 'restart', 'stop', 'die', 'kill', 'destroy', 'pause', 'unpause', 'rename', 'update', 'oom'])
const HEALTH_ACTION = /^health_status(: (healthy|unhealthy|starting))?$/

/**
 * One event of GET /events. Null: the event is dropped. Docker's exec_create, exec_start and exec_die events hold the
 * command line of every exec (Purgatorium's own, each health check run), so only a container's life events pass,
 * whatever filters the client asked for.
 */
export function trimEvent(event: unknown): unknown | null {
  if (!isObj(event) || event.Type !== 'container' || typeof event.Action !== 'string') return null
  const action = event.Action
  if (!EVENT_ACTIONS.has(action) && !HEALTH_ACTION.test(action)) return null
  const out = pick(event, ['Type', 'Action', 'id', 'from', 'scope', 'time', 'timeNano'])
  // The old-style copy of the action: from the action itself, never passed on as it came
  if ('status' in event) out.status = action
  pickInto(out, event, 'Actor', ['ID', 'Attributes'])
  return out
}
