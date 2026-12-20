import { listSandboxDirs, SANDBOX_NAME, sandboxDir } from '../sandboxPaths'
import { pingAddressOk, pingUntil, type Policy } from './decide'
import { GATEWAY_SERVICE } from './envoyFile'
import { PING_BATCH, PING_FLUSH, PING_TIMEOUT_MAX_S, pingAddAll, pingDeleteAll, pingReplace } from './image'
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
 * - an entry added or removed: the set made anew (replaced in one step, from the entries and the last hour's lookups);
 * - the gateway started again (its set is then empty), by whatever started it: pingSyncAll, every 20 seconds, sees its
 *   new start time and makes the set anew;
 * - the admin's settings saved (the never list): every set made anew (pingSettingsChanged).
 *
 * A sandbox's lookups steer how much is done here: they are gathered (at most PENDING_MAX addresses wait, each once),
 * put in PING_BATCH at a time, at most ADDS_PER_MINUTE a minute, and never more than PING_MAX in the set; what is over
 * is left out, said once in the log. A change of the entries drops what waits and goes next, so a removal is not
 * held up behind them, and each address is checked against the entries again just before it is put in.
 *
 * Never a private address, the host's, or one on the never list (pingAddressOk; the gateway drops the private ranges
 * too). Nothing here throws to its caller: a failure is logged and the next round tries again; a DNS answer never
 * waits for any of it.
 */

/** How long an address a lookup gave may be pinged */
export const PING_LOOKUP_MS = 3600_000
/** A lookup renews an address that has less than this left */
const RENEW_MS = PING_LOOKUP_MS / 2
/** The most addresses put in a set: entry.sh's size (1024), less room for what ran out but is not yet swept */
export const PING_MAX = 1000
const PER_LOOKUP = 16
/** The most addresses from lookups waiting to be put in, a sandbox */
export const PENDING_MAX = 64
/** The most addresses from lookups put in (or renewed) a minute, a sandbox */
export const ADDS_PER_MINUTE = 240
const RUN_MS = 3000
/** A set that could not be made: tried again after this, for the same start of the gateway */
const RETRY_MS = 60_000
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

/**
 * Per sandbox: the gateway start the set was made for, the addresses put in it (when each ends), a failed step; the
 * lookups' addresses waiting (each with the name looked up and when it would end), whether they are being put in, and
 * this minute's count of them; what was said of what was left out
 */
interface Kept {
  started: string | null; pushed: Map<string, number>; dirty: boolean; said?: string
  pending: Map<string, { host: string; end: number }>; draining: boolean; minute: number; added: number; over?: string
  rebuilding?: Promise<void>
  /** The gateway start a making anew failed for, and when: tried again at most once a minute for that start */
  failedFor?: string; failedAt?: number
}
const kept = new Map<string, Kept>()
const keptOf = (name: string): Kept => {
  let k = kept.get(name)
  if (!k) kept.set(name, k = { started: null, pushed: new Map(), dirty: false, pending: new Map(), draining: false, minute: 0, added: 0 })
  return k
}

/** Something left out (too many addresses), said once until a different reason comes */
function leftOut(name: string, k: Kept, why: string): void {
  if (k.over === why) return
  k.over = why
  console.error(`[egress] ${name}: ping: ${why}; the rest is left out`)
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

/** ip's element for what is left until `until` (Infinity: for good); null when nothing is left. */
function elementFor(ip: string, until: number, now: number): { ip: string; timeoutS?: number } | null {
  if (until === Infinity) return { ip }
  const s = Math.ceil((until - now) / 1000)
  return s < 1 ? null : { ip, timeoutS: Math.min(s, PING_TIMEOUT_MAX_S) }
}

const batches = <T>(list: T[]): T[][] => Array.from({ length: Math.ceil(list.length / PING_BATCH) }, (_, i) => list.slice(i * PING_BATCH, (i + 1) * PING_BATCH))

/** What the module remembers of the set, without what ran out */
function prune(k: Kept, now: number): void {
  for (const [ip, until] of k.pushed) if (until <= now) k.pushed.delete(ip)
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
  // The latest ends kept when there are more than the set holds
  return new Map([...out].sort((a, b) => b[1] - a[1]).slice(0, PING_MAX))
}

/**
 * The set made anew with what it should hold: emptied and given the first PING_BATCH addresses in one command, so a
 * ping to one of those is not dropped meanwhile (the entries' own addresses come first, then what ends last); the rest
 * after it.
 */
async function rebuild(name: string, k: Kept): Promise<void> {
  const now = deps.now()
  const want = wanted(name, policyOf(name), now)
  const list = [...want].flatMap(([ip, until]) => { const e = elementFor(ip, until, now); return e ? [{ e, until }] : [] })
  if (!list.length) {
    await run(name, PING_FLUSH)
    k.pushed.clear()
  }
  for (const [i, batch] of batches(list).entries()) {
    await run(name, (i ? pingAddAll : pingReplace)(batch.map(b => b.e)))
    if (!i) k.pushed.clear()
    for (const b of batch) k.pushed.set(b.e.ip, b.until)
  }
  k.dirty = false
  k.said = undefined
}

/**
 * The lookups' waiting addresses put in, PING_BATCH at a time, until none waits (a change of the entries empties the
 * list, which ends this at the next batch). Each is checked against the entries as they are now.
 */
async function drain(name: string, k: Kept): Promise<void> {
  try {
    while (k.pending.size) {
      const now = deps.now()
      const p = policyOf(name)
      const at = new Date(now)
      const taken = [...k.pending].slice(0, PING_BATCH)
      for (const [ip] of taken) k.pending.delete(ip)
      prune(k, now)
      if (Math.floor(now / 60_000) !== k.minute) { k.minute = Math.floor(now / 60_000); k.added = 0 }
      const adds: Array<{ ip: string; timeoutS?: number; end: number }> = []
      const renew: string[] = []
      for (const [ip, w] of taken) {
        const until = pingUntil({ name: w.host }, p, at)
        if (until === null || !pingAddressOk(ip, p)) continue
        const end = Math.min(w.end, until)
        const had = k.pushed.get(ip)
        if (had !== undefined && had - now >= Math.min(RENEW_MS, end - now)) continue
        if (had === undefined && k.pushed.size + adds.length - renew.length >= PING_MAX) { leftOut(name, k, `the set holds ${PING_MAX} addresses`); continue }
        if (k.added >= ADDS_PER_MINUTE) { leftOut(name, k, `more than ${ADDS_PER_MINUTE} addresses a minute`); continue }
        const e = elementFor(ip, end, now)
        if (!e) continue
        k.added++
        adds.push({ ...e, end })
        // nft's add leaves an element's timeout as it was: renewed by taking it out first (one that ran out is gone)
        if (had !== undefined && had > now + 1000) renew.push(ip)
      }
      if (!adds.length) continue
      try {
        if (renew.length) await run(name, pingDeleteAll(renew))
        for (const ip of renew) k.pushed.delete(ip)
        await run(name, pingAddAll(adds.map(({ ip, timeoutS }) => ({ ip, ...(timeoutS === undefined ? {} : { timeoutS }) }))))
        for (const a of adds) k.pushed.set(a.ip, a.end)
      } catch (err) {
        for (const a of adds) k.pushed.delete(a.ip)
        k.pending.clear()
        failed(name, k, err)
        return
      }
    }
  } finally {
    k.draining = false
  }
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
    const k = keptOf(name)
    for (const ip of fresh) {
      const had = k.pushed.get(ip)
      if (had !== undefined && had - now >= Math.min(RENEW_MS, end - now)) continue
      const w = k.pending.get(ip)
      if (w) { if (end > w.end) k.pending.set(ip, { host, end }); continue }
      if (k.pending.size >= PENDING_MAX) { leftOut(name, k, `more than ${PENDING_MAX} addresses wait to be put in`); break }
      k.pending.set(ip, { host, end })
    }
    if (!k.pending.size || k.draining) return
    k.draining = true
    void queued(name, () => drain(name, k))
  } catch (err) {
    console.error(`[egress] ${name}: ping's addresses for ${String(host).slice(0, 100)} not looked at (${messageOf(err)})`)
  }
}

/**
 * A ping entry was added or removed: what waits from lookups is dropped (a removal is not held up behind it) and the
 * set made anew, once for any number of changes before it starts. Resolves when that was tried; never rejects.
 */
export function pingChanged(name: string): Promise<void> {
  if (typeof name !== 'string' || !SANDBOX_NAME.test(name)) return Promise.resolve()
  const k = keptOf(name)
  k.pending.clear()
  if (k.rebuilding) return k.rebuilding
  const p = queued(name, async () => {
    k.rebuilding = undefined
    k.over = undefined
    try { await rebuild(name, k) } catch (err) { failed(name, k, err) }
  })
  k.rebuilding = p
  return p
}

/** The admin's settings were saved (the never list may have changed): every set filled before made anew. Never rejects. */
export async function pingSettingsChanged(): Promise<void> {
  await Promise.all([...kept.keys()].map(name => pingChanged(name)))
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
      if (k.failedFor === started && deps.now() - (k.failedAt ?? 0) < RETRY_MS) return
      try {
        await rebuild(name, k)
        k.started = started
        k.failedFor = undefined
        if (!want) kept.delete(name)
      } catch (err) {
        k.failedFor = started
        k.failedAt = deps.now()
        failed(name, k, err)
      }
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
