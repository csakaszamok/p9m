import { listSandboxDirs, SANDBOX_NAME, sandboxDir } from '../sandboxPaths'
import { pingAddressOk, pingUntil, type Policy } from './decide'
import { GATEWAY_SERVICE } from './envoyFile'
import { PING_FLUSH, PING_TIMEOUT_MAX_S, pingAdd, pingDelete } from './image'
import { lookedUp } from './seen'
import { policyOf } from './settings'
import { cachedState } from './state'

/**
 * Ping to what an admin allowed it to (an entry with ping: true, decide.ts): the gateway forwards an echo request only
 * to an address in its set ping_ok (images/egress/entry.sh), which Purgatorium fills, with the commands image.ts makes
 * (the only ones the Docker filter lets run in a gateway besides the reading of what it dropped):
 *
 * - an address entry: its address, until removed or for what is left of its hour;
 * - a name entry (or *.name): the public addresses the sandbox's own lookups of a name it matches gave (dns.ts), each
 *   for an hour after the lookup (less when the entry ends sooner), renewed by the next lookup;
 * - an entry added or removed: the set made anew (flushed, filled from the entries and the last hour's lookups);
 * - the gateway started again (its set is then empty), by whatever started it: pingSyncAll, every 20 seconds, sees its
 *   new start time and makes the set anew.
 *
 * Never a private address, the host's, or one on the never list (pingAddressOk; the gateway drops the private ranges
 * too). Nothing here throws to its caller: a failure is logged and the next round tries again; a DNS answer never
 * waits for any of it.
 */

/** How long an address a lookup gave may be pinged */
export const PING_LOOKUP_MS = 3600_000
/** A lookup renews an address that has less than this left */
const RENEW_MS = PING_LOOKUP_MS / 2
/** entry.sh's size of the set */
const SET_SIZE = 1024
const PER_LOOKUP = 16
const RUN_MS = 3000
const MAX_OUTPUT = 64 * 1024

export type Run = (container: string, cmd: string[], o: { maxBytes: number; timeoutMs: number }) => Promise<{ code: number; stdout: string; stderr?: string }>
/** When the container last started, if it runs; null when it does not (or is not there) */
export type Started = (container: string) => Promise<string | null>
interface Deps { run: Run; started: Started; now: () => number }

const DEFAULTS: Deps = {
  run: async (container, cmd, o) => (await import('../docker')).execRun(container, cmd, o),
  started: async container => {
    const s = await (await import('../docker')).containerRunState(container)
    return s?.running ? s.startedAt : null
  },
  now: Date.now,
}
let deps: Deps = DEFAULTS

/** Per sandbox: the gateway start the set was made for, the addresses put in it (when each ends), a failed step */
interface Kept { started: string | null; pushed: Map<string, number>; dirty: boolean; said?: string }
const kept = new Map<string, Kept>()
const keptOf = (name: string): Kept => {
  let k = kept.get(name)
  if (!k) kept.set(name, k = { started: null, pushed: new Map(), dirty: false })
  return k
}

// One change of a sandbox's set at a time
const queues = new Map<string, Promise<unknown>>()
function queued<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const run = (queues.get(name) ?? Promise.resolve()).then(fn)
  const tail = run.then(() => {}, () => {})
  queues.set(name, tail)
  void tail.then(() => { if (queues.get(name) === tail) queues.delete(name) })
  return run
}

const messageOf = (err: unknown) => err instanceof Error ? err.message : String(err)

/** Runs one command in the sandbox's gateway; throws for a failure (an exit code, no answer, an error). */
async function run(name: string, cmd: string[]): Promise<void> {
  const r = await deps.run(`${name}-${GATEWAY_SERVICE}`, cmd, { maxBytes: MAX_OUTPUT, timeoutMs: RUN_MS })
  if (r.code !== 0) throw new Error(`${cmd.slice(0, 3).join(' ')} ended with ${r.code}${r.stderr ? `: ${r.stderr.trim().slice(0, 200)}` : ''}`)
}

/** A failure, said once until it changes or the set is made again; the next round tries again. */
function failed(name: string, k: Kept, err: unknown): void {
  k.dirty = true
  const said = messageOf(err)
  if (k.said === said) return
  k.said = said
  console.error(`[egress] ${name}: ping's addresses could not be given to the gateway (${said}): tried again`)
}

const live = (p: Policy, now: number) => (p.entries ?? []).some(e => e.ping && e.role === 'admin' && (e.until === undefined || Date.parse(e.until) > now))

/** The command that puts ip in for what is left until `until` (Infinity: for good); null when nothing is left. */
function addFor(ip: string, until: number, now: number): string[] | null {
  if (until === Infinity) return pingAdd(ip)
  const s = Math.ceil((until - now) / 1000)
  return s < 1 ? null : pingAdd(ip, Math.min(s, PING_TIMEOUT_MAX_S))
}

/** What the set should hold now: each address and when it ends. */
function wanted(name: string, p: Policy, now: number): Map<string, number> {
  const out = new Map<string, number>()
  const put = (ip: string, until: number) => { if (until > now && pingAddressOk(ip, p) && until > (out.get(ip) ?? 0)) out.set(ip, until) }
  const at = new Date(now)
  for (const e of p.entries ?? []) {
    if (!e.ping || !/^\d+\.\d+\.\d+\.\d+$/.test(e.host)) continue
    const until = pingUntil({ address: e.host }, p, at)
    if (until !== null) put(e.host, until)
  }
  for (const l of lookedUp(name, now - PING_LOOKUP_MS)) {
    const until = pingUntil({ name: l.host }, p, at)
    if (until !== null) put(l.ip, Math.min(until, l.at + PING_LOOKUP_MS))
  }
  // The newest ends kept when there are more than the set holds
  return new Map([...out].sort((a, b) => b[1] - a[1]).slice(0, SET_SIZE))
}

/** The set made anew: flushed, then filled with what it should hold. */
async function rebuild(name: string, k: Kept): Promise<void> {
  const now = deps.now()
  const want = wanted(name, policyOf(name), now)
  await run(name, PING_FLUSH)
  k.pushed.clear()
  for (const [ip, until] of want) {
    const cmd = addFor(ip, until, now)
    if (!cmd) continue
    await run(name, cmd)
    k.pushed.set(ip, until)
  }
  k.dirty = false
  k.said = undefined
}

/**
 * The sandbox's lookup of host gave ips (dns.ts, after the answer is made): when a ping entry matches the name, its
 * public addresses go into the set, for an hour (less when the entry ends sooner). Returns at once; never throws.
 */
export function pingLookup(name: string, host: string, ips: string[]): void {
  try {
    if (typeof name !== 'string' || !SANDBOX_NAME.test(name) || !Array.isArray(ips)) return
    const now = deps.now()
    const p = policyOf(name)
    const until = pingUntil({ name: host }, p, new Date(now))
    if (until === null) return
    const end = Math.min(until, now + PING_LOOKUP_MS)
    const fresh = ips.slice(0, PER_LOOKUP).filter(ip => pingAddressOk(ip, p))
    if (!fresh.length) return
    void queued(name, async () => {
      const k = keptOf(name)
      for (const ip of fresh) {
        const had = k.pushed.get(ip)
        if (had !== undefined && had - now >= Math.min(RENEW_MS, end - now)) continue
        const cmd = addFor(ip, end, now)
        if (!cmd) continue
        try {
          // nft's add leaves an element's timeout as it was: renewed by taking it out first
          if (had !== undefined) await run(name, pingDelete(ip))
          await run(name, cmd)
          k.pushed.set(ip, end)
        } catch (err) {
          k.pushed.delete(ip)
          failed(name, k, err)
          return
        }
      }
    })
  } catch (err) {
    console.error(`[egress] ${name}: ping's addresses for ${String(host).slice(0, 100)} not looked at (${messageOf(err)})`)
  }
}

/** A ping entry was added or removed: the set made anew. Resolves when that was tried; never rejects. */
export function pingChanged(name: string): Promise<void> {
  if (typeof name !== 'string' || !SANDBOX_NAME.test(name)) return Promise.resolve()
  return queued(name, async () => {
    const k = keptOf(name)
    try { await rebuild(name, k) } catch (err) { failed(name, k, err) }
  })
}

/**
 * Every sandbox with a ping entry (or one whose set was filled before): its gateway's start time asked of Docker;
 * a new start (or a step that failed) makes its set anew. A gateway that does not run is left: its set is empty when
 * it starts. To be called every 20 seconds while the firewall works. Never rejects.
 */
export async function pingSyncAll(): Promise<void> {
  const now = deps.now()
  const names = new Set([...kept.keys()])
  for (const e of listSandboxDirs()) {
    const s = cachedState(e.name)
    if (s && s.gateway && live({ entries: s.entries } as Policy, now)) names.add(e.name)
  }
  for (const name of names) {
    await queued(name, async () => {
      if (!sandboxDir(name)) { kept.delete(name); return }
      const k = keptOf(name)
      const want = live(policyOf(name), deps.now())
      let started: string | null
      try { started = await deps.started(`${name}-${GATEWAY_SERVICE}`) } catch { return }
      if (started === null) {
        k.started = null
        k.pushed.clear()
        k.dirty = false
        if (!want) kept.delete(name)
        return
      }
      if (started === k.started && !k.dirty) {
        if (!want && !k.pushed.size) kept.delete(name)
        return
      }
      try {
        await rebuild(name, k)
        k.started = started
        if (!want) kept.delete(name)
      } catch (err) { failed(name, k, err) }
    }).catch(() => {})
  }
}

/** Tests: Docker and the clock as given; nothing kept from before. */
export function _setPingForTests(d: Partial<Deps> = {}): void {
  deps = { ...DEFAULTS, ...d }
  kept.clear()
  queues.clear()
}

/** Tests: what was put in a sandbox's set, as the module remembers it */
export function _pushedForTests(name: string): Map<string, number> | undefined {
  return kept.get(name)?.pushed
}
