import { arrayOf, bool, nullable, object, str, type Check } from '../executor/schema'
import { ENTRY_NAME, P9M_TOKEN } from './p9m'
import { repoOf } from './request'
import type { GithubView, P9mView } from './store'

/**
 * Between the web and p9m-keys, over two Unix sockets in a folder only the two of them mount. The web says which sandbox an
 * address is and what its firewall lets through, and hands on what its owner gives. A token goes one way only: p9m-keys
 * answers nobody with one.
 */

/** One sandbox, and no later one of its name or another owner's */
export type Which = { name: string; owner: string; created: string }
/** A repository on the list, and whether the sandbox may push to it */
export type Repo = { repo: string; write: boolean }
/** A push for the audit log. sent: GitHub took it, and told git which branches it changed; refused: here; GitHub <status>:
 * there; broken off: no answer came, it may have arrived */
export type Pushed = Which & { repo: string; result: string }

/** p9m-keys asks the web */
export interface WebOps {
  /** The sandbox whose gateway has this address on egress-net; null: none, or more than one. allowed: its firewall lets it
   * connect to `address`, known as `host`, on that port; without reach: false */
  who: { in: { ip: string; reach: { host: string; port: number; address: string } | null }; out: (Which & { allowed: boolean }) | null }
  pushed: { in: Pushed; out: boolean }
  /** Whether this sandbox's firewall lets it connect there: asked when its owner gives a server, before anything is sent to it */
  may: { in: Which & { host: string; port: number; address: string }; out: boolean }
}
/** Another p9m server, as its owner gives it: an address, a token limited to one sandbox there, and a program's client
 * certificate with its key for a server that asks for one */
export type P9mGiven = { address: string; token: string; certificate: string | null }
/** The web asks p9m-keys */
export interface KeysOps {
  'github.get': { in: Which; out: GithubView | null }
  /** token null: the one that is there stays. false: there is none to keep */
  'github.set': { in: Which & { token: string | null; repos: Repo[] }; out: boolean }
  'github.remove': { in: Which; out: boolean }
  'servers.list': { in: Which; out: P9mView[] }
  /** It asks the server whose token that is first. error: why it is not kept */
  'servers.set': { in: Which & P9mGiven & { entry: string }; out: { error: string } | { address: string; sandbox: string } }
  'servers.remove': { in: Which & { entry: string }; out: boolean }
  /** The sandbox of this name was removed: nothing given for it is kept */
  'forget': { in: { name: string }; out: boolean }
}

export interface Api<Ops> { call<K extends keyof Ops & string>(op: K, args: Ops[K] extends { in: infer I } ? I : never): Promise<Ops[K] extends { out: infer O } ? O : never> }

/** What a fine-grained personal access token looks like. A classic one (ghp_) opens everything its user can: not taken */
export const GITHUB_TOKEN = /^github_pat_[A-Za-z0-9_]{20,300}$/
export const REPOS_MAX = 50
export const CERTIFICATE_MAX = 16 * 1024

const IP = str(/^[0-9.]+$/, 15)
const PORT: Check<number> = (v, at) => typeof v === 'number' && Number.isInteger(v) && v > 0 && v < 65536 ? { ok: true, value: v } : { ok: false, rule: `${at}: not a port` }
const repo: Check<string> = (v, at) => typeof v === 'string' && repoOf(v) === v ? { ok: true, value: v } : { ok: false, rule: `${at}: not a repository` }
const NAME = str(/^[a-z0-9][a-z0-9_-]*$/, 128)
const WHICH = { name: NAME, owner: str(undefined, 320), created: str(/^.+$/, 64) }

export const WEB_SCHEMAS: { [K in keyof WebOps]: Check<WebOps[K]['in']> } = {
  who: object<WebOps['who']['in']>({ ip: IP, reach: nullable(object<{ host: string; port: number; address: string }>({ host: str(/^[a-z0-9._-]+$/, 253), port: PORT, address: IP })) }),
  may: object<WebOps['may']['in']>({ ...WHICH, host: str(/^[a-z0-9._-]+$/, 253), port: PORT, address: IP }),
  pushed: object<Pushed>({ ...WHICH, repo, result: str(/^(sent|refused|broken off|GitHub \d{3})$/, 20) }),
}
export const KEYS_SCHEMAS: { [K in keyof KeysOps]: Check<KeysOps[K]['in']> } = {
  'github.get': object<Which>(WHICH),
  'github.set': object<KeysOps['github.set']['in']>({ ...WHICH, token: nullable(str(GITHUB_TOKEN, 400)), repos: arrayOf(object<Repo>({ repo, write: bool }), REPOS_MAX) }),
  'github.remove': object<Which>(WHICH),
  'servers.list': object<Which>(WHICH),
  'servers.set': object<KeysOps['servers.set']['in']>({ ...WHICH, entry: str(ENTRY_NAME, 32), address: str(undefined, 300), token: str(P9M_TOKEN, 47), certificate: nullable(str(undefined, CERTIFICATE_MAX)) }),
  'servers.remove': object<KeysOps['servers.remove']['in']>({ ...WHICH, entry: str(ENTRY_NAME, 32) }),
  'forget': object<{ name: string }>({ name: NAME }),
}
/** What an answer has to be before p9m-keys goes by it */
export const WHO_ANSWER: Check<WebOps['who']['out']> = nullable(object<Which & { allowed: boolean }>({ ...WHICH, allowed: bool }))

const folder = (env: NodeJS.ProcessEnv) => env.P9M_KEYS_DIR || '/run/p9m-keys'
/** The web's socket, and p9m-keys' own */
export const webSocketPath = (env: NodeJS.ProcessEnv = process.env): string => `${folder(env)}/web.sock`
export const keysSocketPath = (env: NodeJS.ProcessEnv = process.env): string => `${folder(env)}/keys.sock`
