import { Flat } from '../flat'

/**
 * The memory held for each sandbox, in one book: every buffer that outlives a turn is handed out here, in bytes as they
 * lie in memory, for a sandbox and its owner. An owner has a share; past it the largest thing of theirs is ended. Past
 * what all may have together, all that the one sandbox with the most has open is ended. Both are far under what the
 * watchdog ends the reader at (watchdog.mjs), and it blames the one that this book says has the most.
 * What the rounds over the apps read has a place of its own: nobody's logs or lists keep a closed app open.
 */

/** A sandbox and whose it is */
export interface Who { name: string; owner: string }
const MIB = 1024 * 1024
export const OWNER_MAX = 64 * MIB, ALL_MAX = 160 * MIB
/** Whoever has less than this is not to blame for the reader's memory */
export const BLAME_MIN = 8 * MIB
/** A long answer has its whole room from the start, or waits without any: of one owner, and in all; and the same for the rounds over the apps */
const LONG = { owner: 8 * MIB, all: 48 * MIB }, LONG_APPS = { owner: 4 * MIB, all: 24 * MIB }

interface Box { name: string; size: number; held: Set<Held> }
interface Owner { size: number; boxes: Map<string, Box> }
const owners = new Map<string, Owner>()
let all = 0
let most: Box | null = null
let toCheck = false
let tell: (name: string | null) => void = () => {}

/** Who is told when another one has the most (the watchdog) */
export function watchMost(f: (name: string | null) => void): void { tell = f }

/** Whose a sandbox is; one whose owner is not known is its own */
export const ownerKey = (who: Who): string => who.owner || `/${who.name}`

/** The sandbox with the most, and how much; null: nobody has much */
export function largest(): { name: string; size: number } | null {
  most = null
  for (const o of owners.values()) for (const b of o.boxes.values()) if (!most || b.size > most.size) most = b
  const now = most as Box | null
  if (!now || now.size < BLAME_MIN) most = null
  tell(most && now ? now.name : null)
  return most && now ? { name: now.name, size: now.size } : null
}

/** What one connection, question, viewer or terminal holds. end: ends it, when it is the one that has to go */
export class Held {
  private size = 0
  private over = false
  private readonly owner: Owner
  private readonly box: Box
  constructor(private readonly who: Who, private readonly end: () => void, private readonly apart = false) {
    const key = ownerKey(who)
    let owner = owners.get(key)
    if (!owner) owners.set(key, owner = { size: 0, boxes: new Map() })
    let box = owner.boxes.get(who.name)
    if (!box) owner.boxes.set(who.name, box = { name: who.name, size: 0, held: new Set() })
    box.held.add(this)
    this.owner = owner
    this.box = box
  }

  /** So many bytes more, or less */
  count(more: number): void {
    if (this.over || !more) return
    this.size += more
    this.box.size += more
    if (!this.apart) {
      this.owner.size += more
      all += more
    }
    if (more < 0) return
    if (this.box !== most && this.box.size >= BLAME_MIN && this.box.size > (most?.size ?? 0)) { most = this.box; tell(most.name) }
    // Not here: whoever counts is in the middle of its work, and may be the one that has to go
    if ((this.owner.size > OWNER_MAX || all > ALL_MAX) && !toCheck) { toCheck = true; process.nextTick(check) }
  }
  /** A buffer that is counted here */
  flat(): Flat { return new Flat(more => this.count(more)) }

  /** It holds nothing any more */
  close(): void {
    if (this.over) return
    this.count(-this.size)
    this.over = true
    const { owner, box } = this, key = ownerKey(this.who)
    box.held.delete(this)
    if (!box.held.size) owner.boxes.delete(box.name)
    if (!owner.boxes.size && owners.get(key) === owner) owners.delete(key)
    if (most === box && !box.held.size) most = null
  }

  /** Room for a whole answer: go is called when it has it, at once or later. What comes back: it is not needed any more */
  room(size: number, go: () => void): () => void {
    const pool = this.apart ? apps : lists, key = ownerKey(this.who)
    const asked: Asked = { key, size, go: () => { this.count(size); go() } }
    pool.waiting.push(asked)
    give(pool)
    let held = true
    return () => {
      if (!held) return
      held = false
      const at = pool.waiting.indexOf(asked)
      if (at >= 0) { pool.waiting.splice(at, 1); return }
      this.count(-size)
      pool.all -= size
      const left = pool.of.get(key)! - size
      if (left) pool.of.set(key, left); else pool.of.delete(key)
      give(pool)
    }
  }

  static check(): void {
    for (const owner of [...owners.values()]) {
      while (owner.size > OWNER_MAX) {
        let first: Held | null = null
        for (const b of owner.boxes.values()) for (const h of b.held) if (!h.apart && h.size > (first?.size ?? 0)) first = h
        if (!first) break
        first.goes()
      }
    }
    while (all > ALL_MAX) {
      let owner: Owner | null = null, box: Box | null = null
      for (const o of owners.values()) if (o.size > (owner?.size ?? 0)) owner = o
      const of = (b: Box) => [...b.held].reduce((n, h) => h.apart ? n : n + h.size, 0)
      for (const b of owner?.boxes.values() ?? []) if (!box || of(b) > of(box)) box = b
      if (!box) break
      say(box.name, 'all that is open for it is ended: it holds the most memory of all')
      for (const h of [...box.held]) if (!h.apart) h.goes()
    }
  }
  private goes(): void {
    this.close()
    try { this.end() } catch (err) { console.error(`[inner] ${this.who.name}: it could not be ended:`, err) }
  }
}
function check(): void { toCheck = false; Held.check() }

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

/** For what is not counted: a test's, or somebody else's */
export const uncounted = { count(): void {}, flat: (): Flat => new Flat() }
export type Counts = Pick<Held, 'count' | 'flat'>
