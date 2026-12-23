import type { InnerContainer } from '../../tcpNames'
import { NO_DOCKER } from '../../noDocker'
import { InnerError } from './carry'
import { innerDocker } from './docker'

/**
 * A sandbox's running containers, as its apps are read from them. No user need stand behind the question (the web's
 * rounds), and a sandbox's Docker belongs to the sandbox: so the answer is built anew, with only what an app's address,
 * level and place on the Hub are made of. Never an environment, a command, a mount, an image or another's label.
 */

/** Asked for every 10 s: some thousand containers fit, and it is read in half the time the tabs' limit would take */
const ANSWER_MAX = 4 * 1024 * 1024
export const CONTAINERS_MAX = 1000, PORTS_MAX = 256, LABELS_MAX = 64, VALUE_MAX = 4096
/** p9m.allow: some hundred addresses are more than the others may have */
export const ALLOW_MAX = 64 * 1024
const NAMES_MAX = 16, KEY_MAX = 200
/** More of anything is refused before it is gone through: every other sandbox waits meanwhile */
const ENTRIES_MAX = 20_000
/** Of one container's ports: a published range has two for each port, IPv4 and IPv6. All there are, tcp and udp */
const PORT_ENTRIES_MAX = 262_144
const COMPOSE = ['com.docker.compose.project', 'com.docker.compose.service']
/** Taken before any other when there are too many: an app whose level was left out would get the server's default */
const FIRST = new Set([...COMPOSE, ...['access', 'allow', 'tcp', 'hidden', 'subdomain', 'publish', 'connect.user', 'title', 'description', 'image'].map(l => `p9m.${l}`)])

type Port = InnerContainer['Ports'][number]
const isPublished = (p: Port) => p.Type === 'tcp' && !!p.PublicPort && ['', '0.0.0.0', '::'].includes(p.IP ?? '')
const isPort = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 65535

/** What no Docker answers. Read as "nothing there", a closed app would be missing among public ones, and open */
class Odd extends Error {
  constructor(what: string) { super(`the sandbox's Docker answered with no list of containers: ${what}`) }
}
/** Docker writes none as null too */
function listOf(v: unknown, what: string, max = ENTRIES_MAX): unknown[] {
  if (v === null || v === undefined) return []
  if (!Array.isArray(v)) throw new Odd(what)
  if (v.length > max) throw new Odd(`too many ${what}`)
  return v
}
function recordOf(v: unknown, what: string): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Odd(what)
  return v as Record<string, unknown>
}
function portOf(v: unknown): Port {
  const { IP, PrivatePort, PublicPort, Type } = recordOf(v, 'ports')
  if (!isPort(PrivatePort) || (PublicPort !== undefined && !isPort(PublicPort)) || typeof Type !== 'string' || Type.length > 10
    || (IP !== undefined && (typeof IP !== 'string' || IP.length > 64))) throw new Odd('ports')
  return { ...(IP !== undefined ? { IP } : {}), PrivatePort, ...(PublicPort !== undefined ? { PublicPort } : {}), Type }
}

/** The first `max`, those of a lower rank (0 to 2) before the others; in their own order when all fit */
function firstOf<T>(list: T[], max: number, rank: (v: T) => number, over: () => void): T[] {
  if (list.length <= max) return list
  over()
  const ranked: T[][] = [[], [], []]
  for (const v of list) ranked[rank(v)].push(v)
  return ranked.flat().slice(0, max)
}

/** cut: told what there was too much of */
export function trimmed(list: unknown[], cut: (what: string) => void = () => {}): InnerContainer[] {
  // Its end says that it was cut: an address or a level that lost its own end must not read as another, valid one
  const text = (v: string, what: string, max = VALUE_MAX): string => {
    if (Buffer.byteLength(v) <= max) return v
    cut(what)
    return `${Buffer.from(v).subarray(0, max - 3).toString().replace(/\ufffd$/, '')}…`
  }
  const container = (v: unknown): InnerContainer => {
    const c = recordOf(v, 'a container'), all = recordOf(c.Labels ?? {}, 'labels')
    const every = Object.keys(all)
    if (every.length > ENTRIES_MAX) throw new Odd('too many labels')
    // A level that is no text is not a missing one, which would be the server's default
    const keys = every.filter(k => (typeof all[k] === 'string' || k === 'p9m.access') && k.length <= KEY_MAX && (k.startsWith('p9m.') || COMPOSE.includes(k)))
    const label = (k: string) => typeof all[k] === 'string' ? text(all[k], 'long labels', k === 'p9m.allow' ? ALLOW_MAX : VALUE_MAX) : '(no text)'
    return {
      Names: listOf(c.Names, 'names').filter(n => typeof n === 'string').slice(0, NAMES_MAX).map(n => text(n, 'long names')),
      Labels: Object.fromEntries(firstOf(keys, LABELS_MAX, k => FIRST.has(k) ? 0 : 1, () => cut('labels')).map(k => [k, label(k)])),
      Ports: firstOf(listOf(c.Ports, 'ports', PORT_ENTRIES_MAX).map(portOf), PORTS_MAX, p => isPublished(p) ? 0 : 1, () => cut('ports')),
      ...(typeof c.State === 'string' ? { State: c.State.slice(0, 40) } : {}),
    }
  }
  // Those with an address first, and of them those that are not public: with one of these left out, a sandbox whose
  // other apps are all public would be taken for public as a whole, and it would be open
  const rank = (v: unknown): number => {
    const c = recordOf(v, 'a container')
    if (!listOf(c.Ports, 'ports', PORT_ENTRIES_MAX).map(portOf).some(isPublished)) return 2
    const access = recordOf(c.Labels ?? {}, 'labels')['p9m.access']
    return typeof access === 'string' && access.trim().toLowerCase() === 'public' ? 1 : 0
  }
  return firstOf(listOf(list, 'containers'), CONTAINERS_MAX, rank, () => cut('containers')).map(container)
}

const SAID_EVERY_MS = 3_600_000
const said = new Map<string, number>()
/** Whether to say it: once an hour, for each sandbox */
function toSay(what: string, name: string): boolean {
  const key = `${what} ${name}`
  if (Date.now() - (said.get(key) ?? -Infinity) < SAID_EVERY_MS) return false
  said.set(key, Date.now())
  return true
}

export async function appsOf(name: string): Promise<InnerContainer[]> {
  try { return await read(name) } catch (err) {
    // The sandbox's fault is no news, and is asked for again every 10 s. Our own would be seen nowhere else: the audit log leaves both out
    const theirs = err instanceof InnerError || err instanceof Refused || err instanceof Odd || (err instanceof Error && err.message === NO_DOCKER)
    if (!theirs && toSay('error', name)) console.error(`[apps] ${name}: its containers could not be read:`, err)
    throw err
  }
}

/** Its Docker answered, with an error */
class Refused extends Error {}

async function read(name: string): Promise<InnerContainer[]> {
  let list: unknown
  try { list = await innerDocker(name, { maxBytes: ANSWER_MAX }).listContainers() } catch (err) {
    // Its words are the sandbox's: only that it refused goes on
    const status = (err as { statusCode?: unknown } | null)?.statusCode
    throw typeof status === 'number' ? new Refused(`Docker in ${name} answered ${status}`) : err
  }
  if (!Array.isArray(list)) throw new Odd('no list')
  const cut = new Set<string>()
  const out = trimmed(list, what => cut.add(what))
  if (cut.size && toSay('cut', name)) {
    console.warn(`[apps] ${name}: its Docker lists more than is read (${[...cut].join(', ')}): the rest is left out (${list.length} containers; at most ${CONTAINERS_MAX}, each with ${PORTS_MAX} ports and ${LABELS_MAX} labels of ${VALUE_MAX} bytes)`)
  }
  return out
}
