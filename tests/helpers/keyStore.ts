import { Store, type KeptOf, type P9mKept } from '../../services/keys/store'
import type { Repo, Which } from '../../services/keys/wire'

/** A store in which one sandbox's keys are given in one line: each is for that sandbox alone */
export class KeyStore extends Store {
  #id(w: Which, name: string) { return this.list(w.owner).find(k => k.name === name)?.id ?? null }
  #put(w: Which, name: string, kept: Parameters<Store['set']>[4]) {
    const r = this.set(w.owner, this.#id(w, name), name, [{ name: w.name, created: w.created }], kept)
    if ('error' in r) throw new Error(r.error)
  }
  #drop(w: Which, name: string) { const id = this.#id(w, name); return id !== null && this.remove(w.owner, id) }

  /** token null: the one that is there stays */
  setGithub(w: Which, token: string | null, repos: Repo[]) { this.#put(w, `gh-${w.name}`, old => ({ kind: 'github', token: token ?? (old as KeptOf<'github'>).token, repos })) }
  removeGithub(w: Which) { return this.#drop(w, `gh-${w.name}`) }
  setServer(w: Which, name: string, kept: Omit<P9mKept, 'kind'>) { this.#put(w, name, { kind: 'p9m', ...kept }) }
  setWeb(w: Which, name: string, kept: Omit<KeptOf<'web'>, 'kind'>) { this.#put(w, name, { kind: 'web', ...kept }) }
  removeKey(w: Which, name: string) { return this.#drop(w, name) }
}
