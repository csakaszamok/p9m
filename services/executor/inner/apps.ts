import type { InnerContainer } from '../../tcpNames'
import { innerDocker } from './docker'

/**
 * A sandbox's running containers, as its apps are read from them. No user need stand behind the question (the web's
 * rounds), and a sandbox's Docker belongs to the sandbox: so the answer is built anew, with only what an app's address,
 * level and place on the Hub are made of. Never an environment, a command, a mount, an image or another's label.
 */

export const CONTAINERS_MAX = 1000, PORTS_MAX = 256, LABELS_MAX = 64, VALUE_MAX = 4096
/** p9m.allow: some hundred addresses are more than the others may have */
export const ALLOW_MAX = 64 * 1024
const NAMES_MAX = 16, KEY_MAX = 200
const COMPOSE = ['com.docker.compose.project', 'com.docker.compose.service']
/** Taken before any other when there are too many: an app whose level was left out would get the server's default */
const FIRST = new Set([...COMPOSE, ...['access', 'allow', 'tcp', 'hidden', 'subdomain', 'publish', 'connect.user', 'title', 'description', 'image'].map(l => `p9m.${l}`)])

type Port = InnerContainer['Ports'][number]
const isPublished = (p: Port) => p.Type === 'tcp' && !!p.PublicPort && ['', '0.0.0.0', '::'].includes(p.IP ?? '')
const isPort = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 65535
const listOf = (v: unknown): unknown[] => Array.isArray(v) ? v : []
const recordOf = (v: unknown): Record<string, unknown> => v && typeof v === 'object' ? v as Record<string, unknown> : {}

/** The first `max`, those of a lower rank before the others; in their own order when all fit */
function firstOf<T>(list: T[], max: number, rank: (v: T) => number, over: () => void): T[] {
  if (list.length <= max) return list
  over()
  return list.map(v => ({ v, r: rank(v) })).sort((a, b) => a.r - b.r).slice(0, max).map(x => x.v)
}

/** cut: told what there was too much of */
export function trimmed(list: unknown[], cut: (what: string) => void = () => {}): InnerContainer[] {
  // Its end says that it was cut: an address or a level that lost its own end must not read as another, valid one
  const text = (v: string, what: string, max = VALUE_MAX): string => {
    if (Buffer.byteLength(v) <= max) return v
    cut(what)
    return `${Buffer.from(v).subarray(0, max - 3).toString().replace(/\ufffd+$/, '')}…`
  }
  const portOf = (v: unknown): Port[] => {
    const { IP, PrivatePort, PublicPort, Type } = recordOf(v)
    if (!isPort(PrivatePort) || typeof Type !== 'string' || Type.length > 10) return []
    return [{ ...(typeof IP === 'string' && IP.length <= 64 ? { IP } : IP === undefined ? {} : { IP: 'unknown' }), PrivatePort, ...(isPort(PublicPort) ? { PublicPort } : {}), Type }]
  }
  const container = (v: unknown): InnerContainer => {
    const c = recordOf(v), all = recordOf(c.Labels)
    const keys = Object.keys(all).filter(k => typeof all[k] === 'string' && k.length <= KEY_MAX && (k.startsWith('p9m.') || COMPOSE.includes(k)))
    return {
      Names: listOf(c.Names).filter(n => typeof n === 'string').slice(0, NAMES_MAX).map(n => text(n, 'long names')),
      Labels: Object.fromEntries(firstOf(keys, LABELS_MAX, k => FIRST.has(k) ? 0 : 1, () => cut('labels')).map(k => [k, text(all[k] as string, 'long labels', k === 'p9m.allow' ? ALLOW_MAX : VALUE_MAX)])),
      Ports: firstOf(listOf(c.Ports).flatMap(portOf), PORTS_MAX, p => isPublished(p) ? 0 : 1, () => cut('ports')),
      ...(typeof c.State === 'string' ? { State: c.State.slice(0, 40) } : {}),
    }
  }
  // Those with an address first, and of them those that are not public: with one of these left out, a sandbox whose
  // other apps are all public would be taken for public as a whole, and it would be open
  const rank = (v: unknown): number => {
    const c = recordOf(v)
    if (!listOf(c.Ports).flatMap(portOf).some(isPublished)) return 2
    const access = recordOf(c.Labels)['p9m.access']
    return typeof access === 'string' && access.trim().toLowerCase() === 'public' ? 1 : 0
  }
  return firstOf(list, CONTAINERS_MAX, rank, () => cut('containers')).map(container)
}

const SAID_EVERY_MS = 3_600_000
const said = new Map<string, number>()

export async function appsOf(name: string): Promise<InnerContainer[]> {
  let list: unknown
  try { list = await innerDocker(name).listContainers() } catch (err) {
    // Its words are the sandbox's: only that it refused goes on
    const status = (err as { statusCode?: unknown } | null)?.statusCode
    throw typeof status === 'number' ? new Error(`Docker in ${name} answered ${status}`) : err
  }
  if (!Array.isArray(list)) throw new Error(`Docker in ${name} answered with no list of containers`)
  const cut = new Set<string>()
  const out = trimmed(list, what => cut.add(what))
  if (cut.size && Date.now() - (said.get(name) ?? -Infinity) >= SAID_EVERY_MS) {
    said.set(name, Date.now())
    console.warn(`[apps] ${name}: its Docker lists more than is read (${[...cut].join(', ')}): the rest is left out (${list.length} containers; at most ${CONTAINERS_MAX}, each with ${PORTS_MAX} ports and ${LABELS_MAX} labels of ${VALUE_MAX} bytes)`)
  }
  return out
}
