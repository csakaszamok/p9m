import { Flat } from '../flat'

/**
 * The memory held for each sandbox, in one book: every buffer that outlives a turn is handed out here, in bytes as they
 * lie in memory, for a sandbox and its owner. An owner has a share for logs and terminals: past it, nothing more is read
 * of their logs until what is here has gone on, and no further one is opened; the same for whoever has most when all
 * together have too much. Only what still grows while it is held is ended. Lists have a place of their own, and what the
 * rounds over the apps read another: nobody's logs keep a list from being shown, nobody's lists a closed app open.
 */

/** A sandbox and whose it is */
export interface Who { name: string; owner: string }
/** What something is held for */
export type Kind = 'flows' | 'lists' | 'apps'
const MIB = 1024 * 1024
/** Of logs and terminals: past MAX they are held, until there is less than LOW of it; past END something is ended, for all together by what they hold beside their connections */
export const OWNER_MAX = 64 * MIB, OWNER_END = 96 * MIB, ALL_MAX = 128 * MIB, ALL_END = 160 * MIB
/** With many connections ALL_END is less, for they take memory too: so much together, but never so little that honest logs come near it */
const WITH_CONNECTIONS = 200 * MIB, ALL_END_MIN = 96 * MIB
const LOW = 7 / 8
/** Lists beside their long answers, which have room of their own (below): what is made of them, and their connections */
const LISTS_END = { owner: 32 * MIB, all: 80 * MIB }
/** Whoever has less than this is not to blame for the reader's memory */
export const BLAME_MIN = 8 * MIB
/** A long answer has its whole room from the start, or waits without any: of one owner, and in all; and the same for the rounds over the apps */
const LONG = { owner: 8 * MIB, all: 48 * MIB }, LONG_APPS = { owner: 4 * MIB, all: 24 * MIB }
/** What a log may take as it opens, and for how long that is kept for it: its first lines come together */
const OPENING = 256 * 1024, OPENING_MS = 1_000
/** Held, and no less after so many looks: a thing at least so large is what stands in the way, and goes */
const LOOK_MS = 1_000, LOOKS = 10, STUCK_MIN = MIB

interface Box { name: string; size: number; held: Set<Held> }
interface Owner {
  size: Record<Kind, number>
  boxes: Map<string, Box>
  /** Of logs that wait to be opened, and what is kept for those that open now */
  waiting: Array<() => void>
  opening: number
  look: ReturnType<typeof setInterval> | null
}
const owners = new Map<string, Owner>()
const all: Record<Kind, number> = { flows: 0, lists: 0, apps: 0 }
let opening = 0
/** Of all.flows, what is not the connections' own: many honest logs with hardly a line in them are no reason to end one */
let beside = 0
/** Owners that are held, and logs that wait */
let paused = 0, waiting = 0
let most: Box | null = null
let toCheck = false
let tell: (name: string | null, size: number) => void = () => {}

/** Who is told when another one has the most, and how much (the watchdog) */
export function watchMost(f: (name: string | null, size: number) => void): void { tell = f }

/** Whose a sandbox is; one whose owner is not known is its own */
export const ownerKey = (who: Who): string => who.owner || `/${who.name}`

/** The sandbox with the most, and how much; null: nobody has much */
export function largest(): { name: string; size: number } | null {
  most = null
  for (const o of owners.values()) for (const b of o.boxes.values()) if (!most || b.size > most.size) most = b
  const now = most as Box | null
  if (!now || now.size < BLAME_MIN) most = null
  tell(most && now ? now.name : null, most && now ? now.size : 0)
  return most && now ? { name: now.name, size: now.size } : null
}

/** Does it later: whoever counts is in the middle of its work, and may be the one that has to wait or go */
function later(): void {
  if (toCheck) return
  toCheck = true
  process.nextTick(check)
}

/** What one connection, question, viewer or terminal holds. end: ends it, when it is the one that has to go */
export class Held {
  size = 0
  /** What it had when its owner was held: more than that is what still grows */
  private since = 0
  private known = 0
  private over = false
  private readonly owner: Owner
  private readonly box: Box
  private pace: ((on: boolean) => void) | null = null
  constructor(private readonly who: Who, private readonly end: () => void, readonly kind: Kind = 'flows') {
    const key = ownerKey(who)
    let owner = owners.get(key)
    if (!owner) owners.set(key, owner = { size: { flows: 0, lists: 0, apps: 0 }, boxes: new Map(), waiting: [], opening: 0, look: null })
    let box = owner.boxes.get(who.name)
    if (!box) owner.boxes.set(who.name, box = { name: who.name, size: 0, held: new Set() })
    box.held.add(this)
    this.owner = owner
    this.box = box
  }

  /** So many bytes more, or less. known: it is no growth, only what a connection takes, or may still read while it waits */
  count(more: number, known = false): void {
    if (this.over || !more) return
    const { owner, box, kind } = this
    this.size += more
    if (known) { this.since += more; this.known += more }
    box.size += more
    owner.size[kind] += more
    all[kind] += more
    if (kind === 'flows' && !known) beside += more
    if (more < 0) { if (paused || waiting) later(); return }
    if (box !== most && box.size >= BLAME_MIN && box.size > (most?.size ?? 0)) { most = box; tell(box.name, box.size) }
    if (owner.size.flows > OWNER_MAX || all.flows > ALL_MAX || owner.size.lists > LISTS_END.owner || all.lists > LISTS_END.all) later()
  }
  /** A buffer that is counted here */
  flat(): Flat { return new Flat(more => this.count(more)) }
  /** Told whether nothing more is to be read, now and each time it changes */
  paced(pace: (on: boolean) => void): void {
    if (this.over) return
    this.pace = pace
    if (this.owner.look) pace(true)
  }

  /** It holds nothing any more */
  close(): void {
    if (this.over) return
    this.count(-this.known, true)
    this.count(-this.size)
    this.over = true
    this.pace = null
    const { owner, box } = this, key = ownerKey(this.who)
    box.held.delete(this)
    if (!box.held.size) owner.boxes.delete(box.name)
    if (!owner.boxes.size && owners.get(key) === owner) { free(owner); owners.delete(key) }
    if (most === box && !box.held.size) most = null
  }

  /** Until one more log of this owner may be opened, or signal: one that is over has nothing to wait for */
  toOpen(signal: AbortSignal): Promise<void> {
    const { owner } = this
    return new Promise(resolve => {
      if (this.over || signal.aborted) return resolve()
      const gone = () => {
        const at = owner.waiting.indexOf(go)
        if (at >= 0) { owner.waiting.splice(at, 1); waiting-- }
        resolve()
      }
      const go = () => {
        signal.removeEventListener('abort', gone)
        owner.opening += OPENING
        opening += OPENING
        setTimeout(() => { owner.opening -= OPENING; opening -= OPENING; if (waiting) later() }, OPENING_MS).unref()
        resolve()
      }
      signal.addEventListener('abort', gone, { once: true })
      owner.waiting.push(go)
      waiting++
      open(owner)
    })
  }

  /** Room for a whole answer: go is called when it has it, at once or later. What comes back: it is not needed any more */
  room(size: number, go: () => void): () => void {
    const pool = this.kind === 'apps' ? apps : lists, key = ownerKey(this.who)
    // In the pool's book alone: the whole of what it may be is far under what would be ended
    const asked: Asked = { key, size, go: () => { this.inPool(size); go() } }
    pool.waiting.push(asked)
    give(pool)
    let held = true
    return () => {
      if (!held) return
      held = false
      const at = pool.waiting.indexOf(asked)
      if (at >= 0) { pool.waiting.splice(at, 1); return }
      this.inPool(-size)
      pool.all -= size
      const left = pool.of.get(key)! - size
      if (left) pool.of.set(key, left); else pool.of.delete(key)
      give(pool)
    }
  }
  private inPool(more: number): void {
    this.box.size += more
    if (more > 0 && this.box !== most && this.box.size >= BLAME_MIN && this.box.size > (most?.size ?? 0)) { most = this.box; tell(this.box.name, this.box.size) }
  }

  private get grown(): number { return this.size - this.since }
  static hold(o: Owner): void {
    for (const b of o.boxes.values()) for (const h of b.held) { h.since = h.size; h.pace?.(true) }
  }
  static release(o: Owner): void {
    for (const b of o.boxes.values()) for (const h of b.held) { h.since = 0; h.pace?.(false) }
  }
  /** What of an owner's has grown most, of equals the largest */
  static first(o: Owner, kind: Kind, by: (h: Held) => number = h => h.grown): Held | null {
    let first: Held | null = null
    for (const b of o.boxes.values()) for (const h of b.held) {
      if (h.kind === kind && h.size > 0 && (!first || by(h) > by(first) || (by(h) === by(first) && h.size > first.size))) first = h
    }
    return first
  }
  /** Everything of the one sandbox that holds most beside its connections: what an honest one has read goes on within a moment, and a hundred logs of it are mostly connections */
  static endBox(): boolean {
    let box: Box | null = null, best = [-Infinity, 0]
    // Whoever is not held has less than an equal part
    const some = [...owners.values()], held = some.filter(o => o.look)
    for (const o of held.length ? held : some) for (const b of o.boxes.values()) {
      let has = 0, size = 0
      for (const h of b.held) if (h.kind === 'flows') { has += h.size - h.known; size += h.size }
      if (size && (has > best[0] || (has === best[0] && size > best[1]))) { box = b; best = [has, size] }
    }
    if (!box) return false
    say(box.name, 'its logs and terminals are ended: all together have too much, and it holds most')
    for (const h of [...box.held]) if (h.kind === 'flows') h.goes()
    return true
  }
  goes(): void {
    this.close()
    try { this.end() } catch (err) { console.error('[inner] %s: it could not be ended:', this.who.name, err) }
  }
}

/** Nothing more is read of its logs */
function stop(o: Owner): void {
  if (o.look) return
  paused++
  let seen = o.size.flows, still = 0
  o.look = setInterval(() => {
    if (o.size.flows < seen - OPENING) { seen = o.size.flows; still = 0; return }
    still++
    const h = Held.first(o, 'flows', x => x.size)
    // Many small ones: what each has read ahead is given on only when it may go on
    if (!h || h.size < STUCK_MIN) return free(o)
    if (still >= LOOKS) { still = 0; h.goes() }
  }, LOOK_MS)
  o.look.unref()
  Held.hold(o)
}
function free(o: Owner): void {
  if (!o.look) return
  clearInterval(o.look)
  o.look = null
  paused--
  Held.release(o)
}

/** Of what all may have together: whoever has less waits for nobody */
function equalPart(): number {
  let n = 0
  for (const o of owners.values()) if (o.size.flows > 0 || o.waiting.length) n++
  return ALL_MAX / Math.max(1, n)
}

function check(): void {
  toCheck = false
  const part = equalPart()
  for (const o of [...owners.values()].filter(o => o.size.flows > 0 || o.look)) {
    const { flows } = o.size
    if (flows > OWNER_MAX || (all.flows > ALL_MAX && flows >= part)) stop(o)
    else if (flows < OWNER_MAX * LOW && (all.flows < ALL_MAX * LOW || flows < part)) free(o)
  }
  for (const o of [...owners.values()]) {
    for (const [kind, max] of [['flows', OWNER_END], ['lists', LISTS_END.owner]] as const) {
      while (o.size[kind] > max) { const h = Held.first(o, kind); if (!h) break; h.goes() }
    }
  }
  const tooMuch = () => beside > Math.max(ALL_END_MIN, Math.min(ALL_END, WITH_CONNECTIONS - (all.flows - beside)))
  while (tooMuch() && Held.endBox());
  while (all.lists > LISTS_END.all) {
    const o = [...owners.values()].reduce((a, b) => b.size.lists > a.size.lists ? b : a), h = Held.first(o, 'lists')
    if (!h) break
    h.goes()
  }
  if (waiting) for (const o of [...owners.values()]) open(o)
}
/** The logs of an owner that wait, as many as there is room for */
function open(o: Owner): void {
  while (o.waiting.length && !o.look) {
    const mine = o.size.flows + o.opening + OPENING
    if (mine > OWNER_MAX || (all.flows + opening + OPENING > ALL_MAX && mine > equalPart())) return
    waiting--
    o.waiting.shift()!()
  }
}

const SAID_EVERY_MS = 60_000
const said = new Map<string, number>()
function say(name: string, what: string): void {
  const now = Date.now()
  for (const [n, at] of said) if (now - at >= SAID_EVERY_MS) said.delete(n)
  if (said.has(name)) return
  said.set(name, now)
  console.warn(`[inner] ${name}: ${what}`)
}

interface Asked { key: string; size: number; go(): void }
interface Pool { readonly max: { owner: number; all: number }; all: number; of: Map<string, number>; waiting: Asked[] }
const pool = (max: Pool['max']): Pool => ({ max, all: 0, of: new Map(), waiting: [] })
const lists = pool(LONG), apps = pool(LONG_APPS)
/** To whoever waits longest, of those whose owner has not had its share */
function give(p: Pool): void {
  for (let i = 0; i < p.waiting.length;) {
    const w = p.waiting[i], mine = p.of.get(w.key) ?? 0
    if (p.all + w.size > p.max.all) return
    if (mine + w.size > p.max.owner) { i++; continue }
    p.waiting.splice(i, 1)
    i = 0
    p.all += w.size
    p.of.set(w.key, mine + w.size)
    w.go()
  }
}

/** What each sandbox sent in the last seconds: when the memory ran full all the same, a hint of who to look at, no verdict */
const SENT_MS = 5_000
let sent = new Map<string, number>(), before = new Map<string, number>(), turned = 0
export function cameFrom(name: string, bytes: number): void { sent.set(name, (sent.get(name) ?? 0) + bytes) }
export function hint(now = performance.now()): string {
  if (now - turned >= SENT_MS) { before = now - turned >= 2 * SENT_MS ? new Map() : sent; sent = new Map(); turned = now }
  const both = new Map(before)
  for (const [n, b] of sent) both.set(n, (both.get(n) ?? 0) + b)
  return [...both].filter(([, b]) => b >= MIB).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([n, b]) => `${n} ${Math.round(b / MIB)} MiB`).join(', ')
}

/** For what is not counted: a test's, or somebody else's */
export const uncounted: Counts = { count(): void {}, flat: (): Flat => new Flat() }
export type Counts = Pick<Held, 'count' | 'flat'>
