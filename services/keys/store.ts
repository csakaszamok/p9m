import { randomUUID } from 'node:crypto'
import { addressText, type Server } from './p9m'
import type { Vault } from './vault'
import type { Repo, Which } from './wire'

/** How a web service takes its token: Authorization: Bearer, a user and a password (Basic), or a header with all of its value */
export type WebAuth = { as: 'bearer' } | { as: 'basic'; user: string } | { as: 'header'; header: string }
/** What is kept of a key. Its secret is in here alone, never in a view */
export type Kept =
  | { kind: 'github'; token: string; repos: Repo[] }
  | { kind: 'p9m'; server: Server; sandbox: string; token: string; certificate: string | null }
  | { kind: 'web'; server: Server; path: string; auth: WebAuth; token: string }
  | { kind: 'plain'; value: string }
export type KeptOf<K extends Kept['kind']> = Extract<Kept, { kind: K }>
export type P9mKept = KeptOf<'p9m'>
/** A sandbox that may use a key: that one, and no later one of its name */
export type Tick = { name: string; created: string }

/** A key without its secret: what the page shows */
export type KeyView = { id: string; name: string; since: string; last_used: string | null; uses: Tick[] } & (
  | { kind: 'github'; repos: Repo[] }
  | { kind: 'p9m'; address: string; sandbox: string; certificate: boolean }
  | { kind: 'web'; address: string; auth: WebAuth }
  | { kind: 'plain' })

interface Key { id: string; owner: string; name: string; since: string; lastUsed: string | null; uses: Tick[]; kept: Kept }
/** A request under way with a key; end: called once, when its owner takes away what it goes by */
interface Use { still: () => boolean; end: () => void }

export const KEYS_MAX = 200
const NOTE_MS = 60_000
const VERSION = 1

export const webAddress = (k: { server: Server; path: string }): string => addressText(k.server) + k.path

function view(k: Key): KeyView {
  const all = { id: k.id, name: k.name, since: k.since, last_used: k.lastUsed, uses: k.uses.map(u => ({ ...u })) }
  const s = k.kept
  switch (s.kind) {
    case 'github': return { ...all, kind: s.kind, repos: s.repos.map(r => ({ ...r })) }
    case 'p9m': return { ...all, kind: s.kind, address: addressText(s.server), sandbox: s.sandbox, certificate: s.certificate !== null }
    case 'web': return { ...all, kind: s.kind, address: webAddress(s), auth: { ...s.auth } }
    case 'plain': return { ...all, kind: s.kind }
  }
}

/**
 * The users' keys, in this process's memory and encrypted in its vault. A key is its owner's, and a sandbox of theirs uses it
 * once it is ticked for it: another sandbox of that name, or the same one with another owner, finds nothing.
 */
export class Store {
  #keys: Key[] = []
  #uses = new Set<Use>()
  #vault: Vault | null
  #late: NodeJS.Timeout | null = null
  /** Why nothing is here and nothing is taken: the vault does not open. null: all is well */
  readonly problem: string | null

  /** vault null: in memory only, for tests. Throws nothing: a vault that does not open is `problem`, and is left as it is */
  constructor(vault: Vault | null = null, problem: string | null = null) {
    this.#vault = vault
    let why = problem
    if (vault && !why) {
      try {
        const kept = vault.read() as { version?: unknown; keys?: unknown } | null
        if (kept && (kept.version !== VERSION || !Array.isArray(kept.keys))) why = 'the keys on the disk are of a newer version of Purgatorium'
        else this.#keys = (kept?.keys ?? []) as Key[]
      } catch (err) { why = err instanceof Error ? err.message : 'the keys on the disk cannot be read' }
    }
    this.problem = why
  }

  #write(keys: Key[]): void {
    if (this.problem) throw new Error('the vault does not open')
    if (this.#late) { clearTimeout(this.#late); this.#late = null }
    this.#vault?.write({ version: VERSION, keys })
  }
  /** Given: on the disk first, so that what is said to be kept is */
  #give(keys: Key[]): void {
    this.#write(keys)
    this.#keys = keys
    this.#endTaken()
  }
  /** Taken away: here at once, whatever the disk says then */
  #take(keys: Key[]): void {
    this.#keys = keys
    this.#endTaken()
    this.#write(keys)
  }
  #endTaken(): void {
    for (const u of [...this.#uses]) {
      if (u.still()) continue
      this.#uses.delete(u)
      u.end()
    }
  }
  #mine(owner: string): Key[] { return this.#keys.filter(k => k.owner === owner) }

  /** When it was last used is written once a minute at most, and at the end */
  #used(k: Key, now: Date): void {
    k.lastUsed = now.toISOString()
    this.#late ??= setTimeout(() => this.flush(), NOTE_MS).unref()
  }
  flush(): void {
    if (!this.#late) return
    try { this.#write(this.#keys) } catch (err) { console.error(`[keys] when the keys were last used is not written: ${err instanceof Error ? err.name : 'error'}`) }
  }

  list(owner: string): KeyView[] {
    return this.#mine(owner).sort((a, b) => a.name < b.name ? -1 : 1).map(view)
  }

  /**
   * id null: a new one. kept null: what it holds stays; else `kept` may be made from what is there (a list of repositories for
   * the token that stays). error: why not.
   */
  set(owner: string, id: string | null, name: string, uses: Tick[], kept: Kept | null | ((old: Kept | null) => Kept | null), now = new Date()): { error: string } | { id: string } {
    const mine = this.#mine(owner), old = id === null ? undefined : mine.find(k => k.id === id)
    if (id !== null && !old) return { error: 'This key is not here any more' }
    if (mine.some(k => k.name === name && k !== old)) return { error: `You have a key named ${name} already` }
    if (!old && mine.length >= KEYS_MAX) return { error: `At most ${KEYS_MAX} keys` }
    const holds = typeof kept === 'function' ? kept(old?.kept ?? null) : kept ?? old?.kept ?? null
    if (!holds) return { error: 'The secret is missing' }
    if (old && holds.kind !== old.kept.kind) return { error: 'A key stays of its kind: make a new one' }
    const fresh = !old || (holds !== old.kept && secretOf(holds) !== secretOf(old.kept))
    const key: Key = {
      id: old?.id ?? randomUUID(), owner, name, kept: holds, uses: [...new Map(uses.map(u => [u.name, { name: u.name, created: u.created }])).values()],
      since: fresh ? now.toISOString() : old.since, lastUsed: fresh ? null : old.lastUsed,
    }
    this.#give(old ? this.#keys.map(k => k === old ? key : k) : [...this.#keys, key])
    return { id: key.id }
  }

  /** For one sandbox, and whoever's key it is when it is taken from one (an admin may). false: no such key */
  tick(w: Which, id: string, use: boolean): boolean {
    const old = this.#mine(w.owner).find(k => k.id === id)
    if (!old) return false
    const others = old.uses.filter(u => u.name !== w.name)
    const key = { ...old, uses: use ? [...others, { name: w.name, created: w.created }] : others }
    const keys = this.#keys.map(k => k === old ? key : k)
    if (use) this.#give(keys)
    else this.#take(keys)
    return true
  }

  remove(owner: string, id: string): boolean {
    const keys = this.#keys.filter(k => k.owner !== owner || k.id !== id)
    if (keys.length === this.#keys.length) return false
    this.#take(keys)
    return true
  }

  /** The sandbox of that name was removed: no key is ticked for it any more. The keys stay, they are their owner's */
  forget(name: string): boolean {
    if (!this.#keys.some(k => k.uses.some(u => u.name === name))) return false
    this.#take(this.#keys.map(k => k.uses.some(u => u.name === name) ? { ...k, uses: k.uses.filter(u => u.name !== name) } : k))
    return true
  }

  #of(w: Which): Key[] {
    return this.#keys.filter(k => k.owner === w.owner && k.uses.some(u => u.name === w.name && u.created === w.created))
  }
  /** What this sandbox may use */
  of(w: Which): KeyView[] { return this.#of(w).sort((a, b) => a.name < b.name ? -1 : 1).map(view) }

  /** The key of that kind and name this sandbox may use, with its secret; for a request of its own */
  find<K extends Kept['kind']>(w: Which, kind: K, name: string): KeptOf<K> | null {
    return (this.#of(w).find(k => k.kept.kind === kind && k.name === name)?.kept ?? null) as KeptOf<K> | null
  }

  /** It goes out with `kept` now; null: that is not what the key holds any more. `end` is called when it may no longer be used.
   * What it gives back is called when the request is over */
  use(w: Which, kept: Kept, end: () => void, now = new Date()): (() => void) | null {
    const k = this.#of(w).find(x => x.kept === kept)
    if (!k) return null
    this.#used(k, now)
    return this.#track({ still: () => this.#of(w).some(x => x.kept === kept), end })
  }
  #track(use: Use): () => void {
    this.#uses.add(use)
    return () => { this.#uses.delete(use) }
  }

  /** The key for that repository: one that may write to it goes first */
  #github(w: Which, repo: string): { key: Key; token: string; write: boolean } | null {
    let found: { key: Key; token: string; write: boolean } | null = null
    for (const key of this.#of(w)) {
      if (key.kept.kind !== 'github') continue
      const r = key.kept.repos.find(x => x.repo === repo)
      if (r && (!found || (r.write && !found.write))) found = { key, token: key.kept.token, write: r.write }
    }
    return found
  }
  /** What the owner gave it for; null: this repository is on no list */
  githubAccess(w: Which, repo: string): 'read' | 'write' | null {
    const g = this.#github(w, repo)
    return g ? g.write ? 'write' : 'read' : null
  }
  /** The token for a request to this repository (null: none is given for it). `end`: as with use. done: it is over */
  useGithub(w: Which, repo: string, write: boolean, end: () => void, now = new Date()): { token: string | null; done: () => void } {
    const g = this.#github(w, repo)
    if (!g || (write && !g.write)) return { token: null, done: () => {} }
    this.#used(g.key, now)
    const still = () => this.#of(w).some(k => k.kept.kind === 'github' && k.kept.token === g.token && k.kept.repos.some(r => r.repo === repo && (r.write || !write)))
    return { token: g.token, done: this.#track({ still, end }) }
  }
}

const secretOf = (k: Kept): string => k.kind === 'plain' ? k.value : k.token
