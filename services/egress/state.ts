import fs from 'fs'
import path from 'path'
import { readSandboxFile, writeSandboxFileAtomic } from '../sandboxFs'
import { sandboxDir } from '../sandboxPaths'
import { parseTarget } from './addresses'
import type { Entry } from './decide'

/**
 * A sandbox's outgoing rules, in its directory (egress.json, next to its compose file), so they go with it into backups,
 * archives and copies. Read and written as lock.ts does: 0600, no symlink followed, whole or not at all.
 */
export interface EgressState { mode: 'block' | 'monitor'; privateOpen?: true; baseList: boolean; gateway: boolean; entries: Entry[] }

export const EGRESS_FILE = 'egress.json'
/** The note of a move behind its gateway or off it (migration.ts), until it is done or undone */
export const MOVE_FILE = 'egress-move.json'

const MAX_ENTRIES = 1000
const MAX_BY = 320
const MAX_TIME = 64

/** There, but not readable: nothing gets out but what the never list leaves to nobody anyway. */
const closed = (): EgressState => ({ mode: 'block', baseList: false, gateway: true, entries: [] })

/** An entry as it is kept: its host normalised, only the known fields; throws for anything else. */
function entryOf(e: unknown): Entry {
  const x = e as Partial<Entry> | null
  if (!x || typeof x !== 'object') throw new Error('An entry is not an object')
  const text = typeof x.host === 'string' && (x.port === undefined || Number.isInteger(x.port)) ? (x.port === undefined ? x.host : `${x.host}:${x.port}`) : null
  const t = text === null ? null : parseTarget(text)
  if (!t) throw new Error(`Not a host, address or range: ${String(x.host)}${x.port === undefined ? '' : `:${String(x.port)}`}`)
  if (typeof x.by !== 'string' || x.by.length > MAX_BY) throw new Error(`${t.host}: no valid "by"`)
  if (x.role !== 'user' && x.role !== 'admin') throw new Error(`${t.host}: no valid role`)
  if (typeof x.at !== 'string' || x.at.length > MAX_TIME) throw new Error(`${t.host}: no valid "at"`)
  if (x.until !== undefined && (typeof x.until !== 'string' || x.until.length > MAX_TIME)) throw new Error(`${t.host}: no valid "until"`)
  // Ping: an admin's alone, to a name, *.name or one address, without a port
  if (x.ping !== undefined && (x.ping !== true || x.role !== 'admin' || t.port !== undefined || t.host.includes('/'))) throw new Error(`${t.host}: not a ping entry`)
  return { host: t.host, ...(t.port !== undefined ? { port: t.port } : {}), ...(x.ping ? { ping: true as const } : {}), by: x.by, role: x.role, at: x.at, ...(x.until !== undefined ? { until: x.until } : {}) }
}

/** The state as it is kept; throws for anything that is not one. */
function checked(s: unknown): EgressState {
  const x = s as Partial<EgressState> | null
  if (!x || typeof x !== 'object') throw new Error('Not an object')
  if (x.mode !== 'block' && x.mode !== 'monitor') throw new Error('No valid mode')
  if (x.privateOpen !== undefined && x.privateOpen !== true) throw new Error('No valid privateOpen')
  if (typeof x.baseList !== 'boolean' || typeof x.gateway !== 'boolean') throw new Error('No valid baseList or gateway')
  if (!Array.isArray(x.entries) || x.entries.length > MAX_ENTRIES) throw new Error(`Entries must be a list of at most ${MAX_ENTRIES}`)
  return { mode: x.mode, ...(x.privateOpen ? { privateOpen: true as const } : {}), baseList: x.baseList, gateway: x.gateway, entries: x.entries.map(entryOf) }
}

// policyOf asks for every connection: the file is read again only when it changed (another inode, size or time)
const cache = new Map<string, { key: string; state: EgressState | null }>()

/** Shared by every policyOf: frozen, so that no caller can change what the next one gets. */
function frozen(s: EgressState): EgressState {
  for (const e of s.entries) Object.freeze(e)
  Object.freeze(s.entries)
  return Object.freeze(s)
}

/** The state as read, shared with the cache: not to be changed. null: no file (or no such sandbox). */
export function cachedState(name: string): EgressState | null {
  const dir = sandboxDir(name)
  if (!dir) return null
  let st: fs.Stats
  try { st = fs.lstatSync(path.join(dir, EGRESS_FILE)) } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') { cache.delete(name); return null }
    // There, maybe, but not to be looked at: closed, as a damaged file; said once, not for every connection
    if (cache.get(name)?.key !== 'unreadable') {
      console.error(`[egress] ${name}: ${EGRESS_FILE} cannot be looked at (${err instanceof Error ? err.message : err}): the sandbox is closed`)
      cache.set(name, { key: 'unreadable', state: frozen(closed()) })
    }
    return cache.get(name)!.state
  }
  const key = `${dir}:${st.ino}:${st.size}:${st.mtimeMs}:${st.isSymbolicLink()}`
  const hit = cache.get(name)
  if (hit?.key === key) return hit.state
  let state: EgressState
  try {
    if (st.isSymbolicLink()) throw new Error('a symlink')
    state = checked(JSON.parse(readSandboxFile(dir, EGRESS_FILE)))
  } catch (err) {
    console.error(`[egress] ${name}: ${EGRESS_FILE} is not readable (${err instanceof Error ? err.message : err}): the sandbox is closed until it is written again`)
    state = closed()
  }
  cache.set(name, { key, state: frozen(state) })
  return state
}

/** egress.json's text (from a backup) as a state; throws for anything that is not one. */
export function parseState(text: string): EgressState {
  return checked(JSON.parse(text))
}

/** null: no file. Unreadable (damaged, a symlink, too large): block, nothing allowed, the gateway on. */
export function stateOf(name: string): EgressState | null {
  const s = cachedState(name)
  return s && structuredClone(s)
}

/** Throws for a state that is not one, or a sandbox that is not there. Entries whose until has passed are left out. */
export function writeState(name: string, s: EgressState): void {
  const dir = sandboxDir(name)
  if (!dir) throw new Error(`Sandbox not found: ${name}`)
  const state = checked(s)
  const now = Date.now()
  state.entries = state.entries.filter(e => e.until === undefined || Date.parse(e.until) > now)
  writeSandboxFileAtomic(dir, EGRESS_FILE, JSON.stringify(state, null, 2), 0o600)
  cache.delete(name)
}

/**
 * For a copy, or a restore as a new sandbox: what the admin gave stays behind. gateway is always true: a copy never
 * inherits the admin's No gateway (the plan's "gateway:false" meant leaving that out). Every admin entry is dropped on
 * purpose, not only those for private addresses: an admin's name entry opens the private addresses it resolves to, and
 * the host's own addresses are not all known here. The mode is kept but for monitor where the new owner may not switch
 * to it (not the admin, and the admin's "owners may use monitor mode" off): then the admin's mode for new sandboxes.
 */
export function forCopy(s: EgressState, owner: { mayMonitor: boolean; newMode: EgressState['mode'] }): EgressState {
  const mode = s.mode === 'monitor' && !owner.mayMonitor ? owner.newMode : s.mode
  return { mode, baseList: s.baseList, gateway: true, entries: s.entries.filter(e => e.role !== 'admin').map(e => ({ ...e })) }
}
