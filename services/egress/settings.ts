import fs from 'fs'
import os from 'node:os'
import path from 'path'
import { writeFileAtomic } from '../atomicWrite'
import { subnetPool } from '../subnetPool'
import { METADATA_RANGE, isAddress, parseTarget, type Target } from './addresses'
import type { Policy } from './decide'
import { egressNet } from './net'
import { cachedState } from './state'

/** The admin's limits for every sandbox (Settings → Outgoing traffic), in data/egress.json. */
export interface EgressSettings { base: string[]; never: string[]; newMode: 'block' | 'monitor'; ownersMayMonitor: boolean }

/**
 * Allowed for every sandbox in block mode, unless its owner switches it off. Claude Code's hosts are those of
 * https://code.claude.com/docs/en/network-config ("Network access requirements", 2026-12-17) that a CLI in a sandbox
 * uses: not the browser's sign-in checks, not the optional telemetry, not storage.googleapis.com (any bucket's owner
 * could receive data there). The shipped templates' images come through Purgatorium's caches (Docker Hub) or from
 * ghcr.io, but for lscr.io (tcp-demo's openssh-server; its layers are ghcr.io's, on *.githubusercontent.com).
 */
export const BASE_LIST: string[] = [
  'registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org',
  'deb.debian.org', 'security.debian.org', 'archive.ubuntu.com', 'security.ubuntu.com', 'dl-cdn.alpinelinux.org', 'cdn.alpinelinux.org',
  'github.com', 'github.com:22', 'api.github.com', 'codeload.github.com', '*.githubusercontent.com', 'ghcr.io', 'lscr.io',
  'api.anthropic.com', 'claude.ai', 'claude.com', 'platform.claude.com', 'mcp-proxy.anthropic.com', 'downloads.claude.ai', 'code.claude.com',
]

const file = () => process.env.EGRESS_SETTINGS_FILE ?? '/app/data/egress.json'
const MAX_LIST = 1000
const MAX_FILE = 1024 * 1024

const defaults = (): EgressSettings => ({ base: [...BASE_LIST], never: [], newMode: 'block', ownersMayMonitor: true })

const text = (t: Target) => t.port === undefined ? t.host : `${t.host}:${t.port}`

/** The list normalised; throws naming the first entry that is not one. A never entry has no port. */
function listOf(what: 'base' | 'never', list: unknown): string[] {
  if (!Array.isArray(list) || list.length > MAX_LIST) throw new Error(`The ${what} list must be a list of at most ${MAX_LIST}`)
  return list.map(e => {
    const t = typeof e === 'string' ? parseTarget(e) : null
    if (!t) throw new Error(`Not a host, address or range in the ${what} list: ${String(e)}`)
    if (what === 'never' && t.port !== undefined) throw new Error(`A never entry has no port: ${String(e)}`)
    return text(t)
  })
}

function checked(s: unknown): EgressSettings {
  const x = s as Partial<EgressSettings> | null
  if (!x || typeof x !== 'object') throw new Error('Not an object')
  if (x.newMode !== 'block' && x.newMode !== 'monitor') throw new Error('newMode is block or monitor')
  if (typeof x.ownersMayMonitor !== 'boolean') throw new Error('ownersMayMonitor is true or false')
  return { base: listOf('base', x.base), never: listOf('never', x.never), newMode: x.newMode, ownersMayMonitor: x.ownersMayMonitor }
}

// Read again only when the file changed; with the base list as targets, for policyOf. damaged: why the file could not
// be read; closed: nothing good was read before it, so every sandbox is refused everything
interface Current { key: string; settings: EgressSettings; base: Target[]; damaged: string | null; closed: boolean }
let cache: Current | null = null
/** The settings this process last read whole: they stay in force while the file is damaged */
let lastGood: EgressSettings | null = null
/** This process has seen the file (good or damaged): its going away later is no fresh install */
let seenFile = false
/** The state last logged: a line only when it changes */
let logged: string | null = null

function say(state: string, line: string): void {
  if (logged === state) return
  logged = state
  console.error(line)
}

const MISSING = 'the file is missing'
const MISSING_CLOSED = 'the file is missing, and was damaged before'

/** In force while the file is damaged and nothing good was read before: no list, no owner's monitor (and policyOf: CLOSED) */
const closedSettings = (): EgressSettings => ({ base: [], never: [], newMode: 'block', ownersMayMonitor: false })

/**
 * A damaged file (not JSON, not the shape, an entry writeSettings would refuse) opens nothing the admin closed: the
 * settings read last stay in force; without any (a start with a damaged file) every sandbox is refused everything. It
 * is not the defaults, as the plan once said: their empty never list and owners' monitor would open what the admin
 * closed. A file gone after one was read (removed on the host) counts as damaged too; only a fresh install, no file
 * and none read before, has the defaults. Saving the settings again repairs it.
 */
function current(): Current {
  let st: fs.Stats | null = null
  // Only ENOENT is no file (the defaults on a fresh install); any other error (EACCES, EIO) is a file that is there,
  // maybe, but cannot be read: damaged
  let unreadable: string | null = null
  try { st = fs.statSync(file()) } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') unreadable = err instanceof Error ? err.message : String(err)
  }
  const key = st ? `${file()}:${st.ino}:${st.size}:${st.mtimeMs}` : unreadable ? `${file()}:unreadable:${unreadable}` : `${file()}:none`
  if (cache?.key === key) return cache
  let s: EgressSettings, damaged: string | null = null
  if (!st && !unreadable && lastGood) {
    damaged = MISSING
    say(damaged, `[egress] ${file()} is missing: the settings read last stay in force until it is saved again (Settings → Outgoing traffic)`)
    s = lastGood
  } else if (!st && !unreadable && seenFile) {
    // Closed before it went: it stays closed, never the defaults
    damaged = MISSING_CLOSED
    say(damaged, `[egress] ${file()} is missing, and was damaged before: every connection of every sandbox is refused until it is saved again (Settings → Outgoing traffic)`)
    s = closedSettings()
  } else if (!st && !unreadable) s = defaults()
  else {
    seenFile = true
    try {
      if (!st) throw new Error(unreadable!)
      if (!st.isFile() || st.size > MAX_FILE) throw new Error(`not a file of at most ${MAX_FILE} bytes`)
      s = checked(JSON.parse(fs.readFileSync(file(), 'utf8')))
    } catch (err) {
      damaged = err instanceof Error ? err.message : String(err)
      say(lastGood ? 'damaged' : 'closed', `[egress] ${file()} is damaged (${damaged}): ${lastGood ? 'the settings read last stay in force' : 'every connection of every sandbox is refused'} until it is saved again (Settings → Outgoing traffic)`)
      s = lastGood ?? closedSettings()
    }
  }
  if (!damaged) { lastGood = s; logged = null }
  // Shared by every policyOf: frozen, so that no caller can change what the next one gets
  cache = { key, settings: s, base: Object.freeze(s.base.map(b => Object.freeze(parseTarget(b)!))) as Target[], damaged, closed: damaged !== null && s !== lastGood }
  return cache
}

/** What is in force; damaged: true while data/egress.json cannot be read (see settingsProblem). */
export function settings(): EgressSettings & { damaged?: true } {
  const c = current()
  return { ...structuredClone(c.settings), ...(c.damaged ? { damaged: true as const } : {}) }
}

/** Nothing good was read of data/egress.json, which is there (or was): every sandbox is refused everything. */
export const settingsClosed = (): boolean => current().closed

/** null, or what is wrong with data/egress.json and what is in force meanwhile, in plain words. */
export function settingsProblem(): string | null {
  const c = current()
  if (!c.damaged) return null
  return `The outgoing traffic settings (${file()}) are ${c.damaged === MISSING ? 'missing' : c.damaged === MISSING_CLOSED ? 'missing, after having been damaged' : `damaged (${c.damaged})`}: ${c.closed ? 'every connection of every sandbox is refused' : 'the settings read last are in force'} until they are saved again in Settings → Outgoing traffic. No rule can be changed meanwhile.`
}

/** Throws, naming the entry, for anything decide could not read. */
export function writeSettings(s: EgressSettings): void {
  const settings = checked(s)
  // Where the sandboxes may talk to: for Purgatorium only
  fs.mkdirSync(path.dirname(file()), { recursive: true, mode: 0o700 })
  writeFileAtomic(file(), JSON.stringify(settings, null, 2), { mode: 0o600 })
  // What was written is good: it stays in force should the file be damaged before it is read again
  lastGood = settings
  cache = null
}

/** a.b.c.d/p as its network's first address. */
function network(cidr: string): string | null {
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)\/(\d+)$/.exec(cidr)
  if (!m) return null
  const prefix = Number(m[5])
  if (prefix < 1 || prefix > 32) return null
  const n = ((Number(m[1]) << 24) | (Number(m[2]) << 16) | (Number(m[3]) << 8) | Number(m[4])) >>> 0
  const base = prefix === 32 ? n : (n & (~0 << (32 - prefix))) >>> 0
  const out = `${base >>> 24}.${(base >>> 16) & 255}.${(base >>> 8) & 255}.${base & 255}/${prefix}`
  return isAddress(out) ? out : null
}

const OWN_TTL = 60_000
let own: { at: number; ranges: string[] } | null = null

/** Every IPv4 network Purgatorium's own container is on (its interfaces), asked again after a minute. */
function ownNetworks(): string[] {
  if (own && Date.now() - own.at < OWN_TTL) return own.ranges
  const ranges = new Set<string>()
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list ?? []) {
      const r = i.family === 'IPv4' && i.cidr ? network(i.cidr) : null
      if (r) ranges.add(r)
    }
  }
  own = { at: Date.now(), ranges: [...ranges] }
  return own.ranges
}

let hosts: { raw: string; ranges: string[] } | null = null

/**
 * HOST_ADDRESSES (setup.sh writes it): the host's own addresses, comma-separated IPv4 addresses or ranges. One that is
 * not is left out, said once per value of the setting.
 */
export function hostAddresses(): string[] {
  const raw = process.env.HOST_ADDRESSES ?? ''
  if (hosts?.raw === raw) return hosts.ranges
  const ranges: string[] = []
  for (const part of raw.split(',').map(p => p.trim()).filter(Boolean)) {
    const t = parseTarget(part)
    if (t && t.port === undefined && isAddress(t.host)) ranges.push(t.host)
    else console.error(`[egress] HOST_ADDRESSES: "${part.slice(0, 100)}" is not an IPv4 address or range: left out`)
  }
  hosts = { raw, ranges }
  return ranges
}

/**
 * The never ranges that are always there, whatever the admin's list says: the metadata range, the sandbox subnet pool,
 * egress-net and Purgatorium's own networks. Throws when the pool or EGRESS_NET cannot be read.
 */
export function fixedNever(): string[] {
  return [...new Set([METADATA_RANGE, subnetPool().pool, egressNet().cidr, ...ownNetworks()])]
}

/** decide refuses everything for a never list it cannot read (a /0 is never a target). */
export const CLOSED: Policy = Object.freeze({ mode: 'block', privateOpen: false, entries: Object.freeze([]), base: Object.freeze([]), never: Object.freeze(['0.0.0.0/0']), hostRanges: Object.freeze([]) }) as unknown as Policy
const unreadable = new Set<string>()

/**
 * What decide needs for this sandbox, for every connection: its state, the admin's settings, the fixed never ranges
 * (the metadata range, the sandbox subnet pool, egress-net, Purgatorium's own networks) and the host's addresses
 * (given by the caller). Never throws: anything that cannot be read refuses everything.
 */
export function policyOf(name: string, hostRanges: string[] = []): Policy {
  try {
    const { settings: s, base, closed } = current()
    if (closed) return CLOSED
    const state = cachedState(name)
    const never = [...new Set([...fixedNever(), ...s.never])]
    return {
      mode: state?.mode ?? 'block',
      privateOpen: state?.privateOpen === true,
      entries: state?.entries ?? [],
      base: state?.baseList ? base : [],
      never,
      hostRanges: [...new Set([...hostAddresses(), ...hostRanges.filter(h => typeof h === 'string' && isAddress(h) && parseTarget(h) !== null)])],
    }
  } catch (err) {
    // Said once per process for each reason (a bad EGRESS_NET would otherwise fill the log, once per connection)
    const why = err instanceof Error ? err.message : String(err)
    if (!unreadable.has(why) && unreadable.size < 100) {
      unreadable.add(why)
      console.error(`[egress] no policy (${why}): everything is refused`)
    }
    return CLOSED
  }
}

/** Tests: as a fresh process, nothing read before. */
export function _resetSettingsForTests(): void {
  lastGood = null
  seenFile = false
  logged = null
  cache = null
}
