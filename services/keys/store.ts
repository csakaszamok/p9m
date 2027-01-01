import type { Repo, Which } from './wire'

/** An entry without its token: what the page shows */
export interface GithubView { repos: Repo[]; since: string; last_used: string | null }
/** A request under way with a token; end: called once, when the owner takes away what it goes by */
interface Use { name: string; repo: string; write: boolean; token: string; end: () => void }
interface Entry { which: Which; token: string; repos: Map<string, boolean>; since: string; lastUsed: string | null }

/**
 * The tokens, in this process's memory and nowhere else: a restart forgets them. An entry is one sandbox's: another
 * one of its name, or the same one with another owner, finds nothing, and what was there goes.
 */
export class Store {
  #github = new Map<string, Entry>()
  #uses = new Set<Use>()

  /** Ends what goes on for that sandbox with a token, repository or right it has no more */
  #endTaken(name: string): void {
    const e = this.#github.get(name)
    for (const u of [...this.#uses]) {
      if (u.name !== name || (e?.token === u.token && e.repos.has(u.repo) && (!u.write || e.repos.get(u.repo)))) continue
      this.#uses.delete(u)
      u.end()
    }
  }

  #of(w: Which): Entry | null {
    const e = this.#github.get(w.name)
    if (!e) return null
    if (e.which.owner === w.owner && e.which.created === w.created) return e
    this.forget(w.name)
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
    this.#endTaken(w.name)
    return true
  }

  github(w: Which): GithubView | null {
    const e = this.#of(w)
    return e && { repos: [...e.repos].map(([repo, write]) => ({ repo, write })), since: e.since, last_used: e.lastUsed }
  }

  removeGithub(w: Which): boolean {
    return this.#of(w) !== null && this.forget(w.name)
  }

  /** Whoever's sandbox of that name it was: for one that is removed */
  forget(name: string): boolean {
    const was = this.#github.delete(name)
    this.#endTaken(name)
    return was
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

  /** As githubToken, for a request: `end` is called when that token may no longer be used for it. done: it is over */
  useGithub(w: Which, repo: string, write: boolean, end: () => void): { token: string | null; done: () => void } {
    const token = this.githubToken(w, repo)
    if (token === null) return { token, done: () => {} }
    const use: Use = { name: w.name, repo, write, token, end }
    this.#uses.add(use)
    return { token, done: () => { this.#uses.delete(use) } }
  }
}
