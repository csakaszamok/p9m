import { addressText, ENTRIES_MAX, type Server } from './p9m'
import type { Repo, Which } from './wire'

/** An entry without its token: what the page shows */
export interface GithubView { repos: Repo[]; since: string; last_used: string | null }
/** Another p9m server, without its token and certificate. sandbox: the one there that the token is limited to */
export interface P9mView { entry: string; address: string; sandbox: string; certificate: boolean; since: string; last_used: string | null }
export interface P9mKept { server: Server; sandbox: string; token: string; certificate: string | null }
interface Entry { which: Which; token: string; repos: Map<string, boolean>; since: string; lastUsed: string | null }

/**
 * The tokens, in this process's memory and nowhere else: a restart forgets them. An entry is one sandbox's: another
 * one of its name, or the same one with another owner, finds nothing, and what was there goes.
 */
export class Store {
  #github = new Map<string, Entry>()
  #servers = new Map<string, { which: Which; entries: Map<string, P9mKept & { since: string; lastUsed: string | null }> }>()

  #of(w: Which): Entry | null {
    const e = this.#github.get(w.name)
    if (!e) return null
    if (e.which.owner === w.owner && e.which.created === w.created) return e
    this.#github.delete(w.name)
    return null
  }

  /** token null: the one that is there stays, for other repositories. false: there is none to keep */
  setGithub(w: Which, token: string | null, repos: readonly Repo[], now = new Date()): boolean {
    const old = this.#of(w)
    if (token === null && !old) return false
    const list = new Map(repos.map(r => [r.repo, r.write]))
    this.#github.set(w.name, token === null
      ? { ...old!, repos: list }
      : { which: { ...w }, token, repos: list, since: now.toISOString(), lastUsed: null })
    return true
  }

  github(w: Which): GithubView | null {
    const e = this.#of(w)
    return e && { repos: [...e.repos].map(([repo, write]) => ({ repo, write })), since: e.since, last_used: e.lastUsed }
  }

  removeGithub(w: Which): boolean {
    return this.#of(w) !== null && this.#github.delete(w.name)
  }

  /** What the owner gave it for; null: this repository is not on the list */
  githubAccess(w: Which, repo: string): 'read' | 'write' | null {
    const write = this.#of(w)?.repos.get(repo)
    return write === undefined ? null : write ? 'write' : 'read'
  }

  /** The token for this repository; null: none is given for it */
  githubToken(w: Which, repo: string, now = new Date()): string | null {
    const e = this.#of(w)
    if (!e?.repos.has(repo)) return null
    e.lastUsed = now.toISOString()
    return e.token
  }

  #serversOf(w: Which) {
    const s = this.#servers.get(w.name)
    if (s && (s.which.owner !== w.owner || s.which.created !== w.created)) { this.#servers.delete(w.name); return null }
    return s?.entries ?? null
  }

  /** false: there are too many already */
  setServer(w: Which, entry: string, kept: P9mKept, now = new Date()): boolean {
    const entries = this.#serversOf(w) ?? new Map()
    if (!entries.has(entry) && entries.size >= ENTRIES_MAX) return false
    entries.set(entry, { ...kept, since: now.toISOString(), lastUsed: null })
    this.#servers.set(w.name, { which: { name: w.name, owner: w.owner, created: w.created }, entries })
    return true
  }

  servers(w: Which): P9mView[] {
    return [...this.#serversOf(w) ?? []].map(([entry, e]) => ({ entry, address: addressText(e.server), sandbox: e.sandbox, certificate: e.certificate !== null, since: e.since, last_used: e.lastUsed }))
  }

  removeServer(w: Which, entry: string): boolean {
    return this.#serversOf(w)?.delete(entry) ?? false
  }

  /** With its token, for a request of this sandbox's; used: it goes there now */
  server(w: Which, entry: string, used = false, now = new Date()): P9mKept | null {
    const e = this.#serversOf(w)?.get(entry)
    if (!e) return null
    if (used) e.lastUsed = now.toISOString()
    return e
  }
}
