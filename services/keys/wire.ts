import { arrayOf, bool, nullable, object, str, type Check } from '../executor/schema'
import { GIVEN, REPO_NAME, type Given } from './given'
import { ENTRY_NAME } from './p9m'
import type { KeyView, Tick } from './store'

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
/** The web asks p9m-keys. A key is its owner's: every call names them */
export interface KeysOps {
  /** problem: the keys on the disk do not open, so none is here and none is taken */
  'keys.list': { in: { owner: string }; out: { problem: string | null; keys: KeyView[] } }
  /** id null: a new one. given null: its name and sandboxes change, the secret and what it is for stay. Another p9m server is
   * asked whose token that is first. error: why it is not kept */
  'keys.set': { in: { owner: string; id: string | null; name: string; uses: Tick[]; given: Given | null }; out: { error: string } | { id: string } }
  'keys.remove': { in: { owner: string; id: string }; out: boolean }
  /** Whether this sandbox may use it. false: there is no such key */
  'keys.use': { in: Which & { id: string; use: boolean }; out: boolean }
  /** The sandbox of this name was removed: no key is for it any more */
  'forget': { in: { name: string }; out: boolean }
}

export interface Api<Ops> { call<K extends keyof Ops & string>(op: K, args: Ops[K] extends { in: infer I } ? I : never): Promise<Ops[K] extends { out: infer O } ? O : never> }

const IP = str(/^[0-9.]+$/, 15)
const PORT: Check<number> = (v, at) => typeof v === 'number' && Number.isInteger(v) && v > 0 && v < 65536 ? { ok: true, value: v } : { ok: false, rule: `${at}: not a port` }
const NAME = str(/^[a-z0-9][a-z0-9_-]*$/, 128)
const WHICH = { name: NAME, owner: str(undefined, 320), created: str(/^.+$/, 64) }

export const WEB_SCHEMAS: { [K in keyof WebOps]: Check<WebOps[K]['in']> } = {
  who: object<WebOps['who']['in']>({ ip: IP, reach: nullable(object<{ host: string; port: number; address: string }>({ host: str(/^[a-z0-9._-]+$/, 253), port: PORT, address: IP })) }),
  may: object<WebOps['may']['in']>({ ...WHICH, host: str(/^[a-z0-9._-]+$/, 253), port: PORT, address: IP }),
  pushed: object<Pushed>({ ...WHICH, repo: REPO_NAME, result: str(/^(sent|refused|broken off|GitHub \d{3})$/, 20) }),
}
const ID = str(/^[0-9a-f-]{36}$/, 36), OWNER = str(undefined, 320)
export const USES_MAX = 200
export const KEYS_SCHEMAS: { [K in keyof KeysOps]: Check<KeysOps[K]['in']> } = {
  'keys.list': object<{ owner: string }>({ owner: OWNER }),
  'keys.set': object<KeysOps['keys.set']['in']>({ owner: OWNER, id: nullable(ID), name: str(ENTRY_NAME, 32), uses: arrayOf(object<Tick>({ name: NAME, created: WHICH.created }), USES_MAX), given: nullable(GIVEN) }),
  'keys.remove': object<KeysOps['keys.remove']['in']>({ owner: OWNER, id: ID }),
  'keys.use': object<KeysOps['keys.use']['in']>({ ...WHICH, id: ID, use: bool }),
  'forget': object<{ name: string }>({ name: NAME }),
}
/** What an answer has to be before p9m-keys goes by it */
export const WHO_ANSWER: Check<WebOps['who']['out']> = nullable(object<Which & { allowed: boolean }>({ ...WHICH, allowed: bool }))

const folder = (env: NodeJS.ProcessEnv) => env.P9M_KEYS_DIR || '/run/p9m-keys'
/** The web's socket, and p9m-keys' own */
export const webSocketPath = (env: NodeJS.ProcessEnv = process.env): string => `${folder(env)}/web.sock`
export const keysSocketPath = (env: NodeJS.ProcessEnv = process.env): string => `${folder(env)}/keys.sock`
