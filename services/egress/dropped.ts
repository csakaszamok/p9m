import { SANDBOX_NAME } from '../sandboxPaths'
import { GATEWAY_SERVICE } from './envoyFile'
import { DROPPED_READ } from './image'
import { namesFor } from './seen'

/**
 * What a sandbox's gateway dropped by its own rules (images/egress/entry.sh, the set dropped): ping and the other
 * protocols than TCP and UDP, UDP other than DNS. Per destination, for 24 hours after its last packet, at most 100,
 * since the gateway's last start (the set is made anew with its rules). Read from the gateway with DROPPED_READ, the one
 * command the Docker filter lets run in it; the sandbox cannot write it (root in the sandbox has no way into the
 * gateway). names: those the sandbox itself looked up for the address (seen.ts), else none.
 */
export interface Dropped { protocol: 'icmp' | 'udp' | 'other'; address: string; port?: number; names?: string[]; count: number; last: string }
type Line = Omit<Dropped, 'names'>

/** The set's size in entry.sh: more lines are never shown */
export const DROPPED_LIMIT = 100
const DAY_S = 24 * 3600
// 100 elements are about 12 KB of JSON
const MAX_OUTPUT = 256 * 1024
const READ_MS = 3000
/** The Outgoing tab asks every 5 seconds (ui/app.js): the gateway is asked at most every 10 */
const CACHE_MS = 10_000
const CACHED = 1000

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/
type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const whole = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max

function protocolOf(p: unknown): Dropped['protocol'] | null {
  if (p === 1 || p === 'icmp') return 'icmp'
  if (p === 17 || p === 'udp') return 'udp'
  return whole(p, 0, 255) || (typeof p === 'string' && /^[a-z0-9-]{1,32}$/.test(p)) ? 'other' : null
}

/**
 * The lines of `nft -j list set inet egress dropped`'s output, the newest first, at most DROPPED_LIMIT; null when it is
 * not that set. An element that is not one is left out. last: now less the time since its last packet (the set's
 * timeout less what is left of it), within the 24 hours.
 */
export function parseDropped(text: string, now: number): Line[] | null {
  let doc: unknown
  try { doc = JSON.parse(text) } catch { return null }
  const items = isObj(doc) && Array.isArray(doc.nftables) ? doc.nftables : null
  const set = items?.map(x => isObj(x) && isObj(x.set) ? x.set : null).find(s => s?.name === 'dropped')
  if (!set) return null
  const timeout = whole(set.timeout, 1, 10 * DAY_S) ? set.timeout : DAY_S
  const lines = new Map<string, Line>()
  for (const e of Array.isArray(set.elem) ? set.elem : []) {
    const x: Obj = isObj(e) && isObj(e.elem) ? e.elem : { val: e }
    const parts = isObj(x.val) && Array.isArray(x.val.concat) ? x.val.concat : null
    if (!parts || parts.length !== 3) continue
    const [address, proto, port] = parts
    const protocol = protocolOf(proto)
    if (typeof address !== 'string' || !IPV4.test(address) || !protocol || !whole(port, 0, 65535)) continue
    const count = isObj(x.counter) && whole(x.counter.packets, 0, Number.MAX_SAFE_INTEGER) ? x.counter.packets : 0
    const age = typeof x.expires === 'number' && Number.isFinite(x.expires) ? Math.min(Math.max(timeout - x.expires, 0), DAY_S) : 0
    const last = now - age * 1000
    const line: Line = { protocol, address, ...(protocol === 'udp' && port > 0 ? { port } : {}), count, last: new Date(last).toISOString() }
    const key = `${protocol}|${address}|${line.port ?? ''}`
    const had = lines.get(key)
    // Two other protocols to one address are one line
    if (had) lines.set(key, { ...had, count: Math.min(had.count + count, Number.MAX_SAFE_INTEGER), last: had.last > line.last ? had.last : line.last })
    else lines.set(key, line)
  }
  return [...lines.values()].sort((a, b) => b.last.localeCompare(a.last) || b.count - a.count).slice(0, DROPPED_LIMIT)
}

export type Run = (container: string, cmd: string[], o: { maxBytes: number; timeoutMs: number }) => Promise<{ code: number; stdout: string }>
const execRun: Run = async (container, cmd, o) => (await import('../docker')).execRun(container, cmd, o)

// Per sandbox: the reading under way or done, and when it began (a failure is kept as long: a stopped gateway is not
// asked at every poll)
const cache = new Map<string, { at: number; lines: Promise<Line[] | null> }>()

async function read(name: string, run: Run, now: number): Promise<Line[] | null> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), READ_MS + 500) })
  try {
    const r = await Promise.race([run(`${name}-${GATEWAY_SERVICE}`, DROPPED_READ, { maxBytes: MAX_OUTPUT, timeoutMs: READ_MS }), late])
    return r && r.code === 0 ? parseDropped(r.stdout, now) : null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * What the sandbox's gateway dropped, with the names; null when it cannot be read (no gateway running, an older image
 * without the set, no answer within 3 seconds): the list is then left out, nothing fails. Asked of the gateway at most
 * every 10 seconds.
 */
export async function droppedOf(name: string, { run = execRun, now = Date.now }: { run?: Run; now?: () => number } = {}): Promise<Dropped[] | null> {
  if (typeof name !== 'string' || !SANDBOX_NAME.test(name)) return null
  const t = now()
  let hit = cache.get(name)
  if (!hit || t - hit.at >= CACHE_MS || t < hit.at) {
    cache.delete(name)
    hit = { at: t, lines: read(name, run, t) }
    cache.set(name, hit)
    while (cache.size > CACHED) cache.delete(cache.keys().next().value!)
  }
  const lines = await hit.lines
  return lines && lines.map(l => {
    const names = namesFor(name, l.address)
    return names.length ? { ...l, names } : { ...l }
  })
}

export function _resetDroppedForTests(): void {
  cache.clear()
}
