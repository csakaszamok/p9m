import fs from 'fs'
import crypto from 'node:crypto'
import type { ListFile } from './atomicWrite'
import { tokensFile } from './login/files'

interface TokenRecord {
  id: string
  owner: string
  name: string
  hash: string
  created_at: string
  expires_at: string | null
  last_used_at: string | null
  /** Full sandbox name the token is limited to; missing or null = all the owner's sandboxes */
  sandbox?: string | null
  /** The token's start and end, to tell tokens apart in the list; missing on tokens made before hints */
  hint?: string | null
  /** 'creator' = can only create sandboxes and reach the ones in `sandboxes`; missing = ordinary token */
  kind?: 'creator'
  /** Full names of the sandboxes a creator token made (or inherited) */
  sandboxes?: string[]
}
export type TokenInfo = Omit<TokenRecord, 'hash' | 'sandbox' | 'hint' | 'kind' | 'sandboxes'> & { sandbox: string | null; hint: string | null; kind: 'creator' | null; sandboxes: string[] | null }
/** `creator` = the sandbox list for a creator token, else null */
export interface ResolvedToken { id: string; owner: string; sandbox: string | null; creator: string[] | null }
export type TokenExpiry = '30d' | '90d' | 'never'

const EXPIRY_DAYS: Record<TokenExpiry, number | null> = { '30d': 30, '90d': 90, never: null }
const LAST_USED_RESOLUTION_MS = 60_000

/** Missing file = no tokens; a corrupt file throws so it is never silently overwritten. */
function load({ file: f }: ListFile): TokenRecord[] {
  if (!fs.existsSync(f)) return []
  return JSON.parse(fs.readFileSync(f, 'utf8')) as TokenRecord[]
}

function save(list: TokenRecord[], to: ListFile): void {
  to.write(to.file, JSON.stringify(list, null, 2))
}

const expired = (t: TokenRecord, now: Date) => !!t.expires_at && Date.parse(t.expires_at) <= now.getTime()
const sha256 = (t: string) => crypto.createHash('sha256').update(t).digest('hex')
const toInfo = ({ hash: _hash, sandbox, hint, kind, sandboxes, ...rest }: TokenRecord): TokenInfo => ({ ...rest, sandbox: sandbox ?? null, hint: hint ?? null, kind: kind ?? null, sandboxes: sandboxes ? [...sandboxes] : null })

export function createToken(owner: string, name: string, expiresIn: TokenExpiry, now = new Date(), sandbox: string | null = null, file = tokensFile()): { token: string; info: TokenInfo } {
  const list = load(file)
  const token = `p9m_${crypto.randomBytes(32).toString('base64url')}`
  const days = EXPIRY_DAYS[expiresIn]
  const record: TokenRecord = {
    id: crypto.randomBytes(8).toString('hex'),
    owner,
    name,
    hash: sha256(token),
    created_at: now.toISOString(),
    expires_at: days === null ? null : new Date(now.getTime() + days * 86_400_000).toISOString(),
    last_used_at: null,
    sandbox,
    hint: `${token.slice(0, 8)}…${token.slice(-4)}`
  }
  save([...list, record], file)
  return { token, info: toInfo(record) }
}

export function createCreatorToken(owner: string, now = new Date(), inherit: string[] = [], file = tokensFile()): { token: string; info: TokenInfo } {
  const list = load(file)
  const { token, record } = creatorRecord(owner, inherit, now)
  save([...list, record], file)
  return { token, info: toInfo(record) }
}

function creatorRecord(owner: string, sandboxes: string[], now: Date, name = `Claude desktop ${now.toISOString().slice(0, 10)}`): { token: string; record: TokenRecord } {
  const token = `p9m_${crypto.randomBytes(32).toString('base64url')}`
  return { token, record: {
    id: crypto.randomBytes(8).toString('hex'),
    owner,
    name,
    hash: sha256(token),
    created_at: now.toISOString(),
    expires_at: new Date(now.getTime() + 90 * 86_400_000).toISOString(),
    last_used_at: null,
    sandbox: null,
    hint: `${token.slice(0, 8)}…${token.slice(-4)}`,
    kind: 'creator',
    sandboxes: [...sandboxes]
  } }
}

const liveCreator = (list: TokenRecord[], token: string, owner: string, now: Date) => {
  const hash = sha256(token)
  return list.find(t => t.hash === hash && t.kind === 'creator' && t.owner === owner && !expired(t, now))
}

/** replaceCreatorToken would take this one's place: a live creator token of this owner */
export function isLiveCreator(token: string, owner: string, now = new Date(), file = tokensFile()): boolean {
  return !!liveCreator(load(file), token, owner, now)
}

/**
 * A creator token in the place of an older one of the same owner: it takes that one's sandboxes and the old one goes,
 * in one write, so that never both or neither count. Any other `replaces` (someone else's, an ordinary token, one
 * that has expired) is ignored. Null, and nothing written, when it would reach more than `max` sandboxes.
 */
export function replaceCreatorToken(o: { owner: string; sandbox: string | null; replaces?: string; name?: string; max: number }, now = new Date(), file = tokensFile()): { token: string; info: TokenInfo; replaced: { id: string; sandboxes: string[] } | null } | null {
  const list = load(file)
  const old = o.replaces ? liveCreator(list, o.replaces, o.owner, now) : undefined
  const inherited = old?.sandboxes ?? []
  const sandboxes = [...new Set([...inherited, ...(o.sandbox ? [o.sandbox] : [])])]
  if (sandboxes.length > o.max) return null
  const { token, record } = creatorRecord(o.owner, sandboxes, now, o.name)
  save([...list.filter(t => t !== old), record], file)
  return { token, info: toInfo(record), replaced: old ? { id: old.id, sandboxes: [...inherited] } : null }
}

export function addCreatedSandbox(tokenId: string, sandbox: string, file = tokensFile()): void {
  const list = load(file)
  const record = list.find(t => t.id === tokenId)
  if (!record) return
  const names = record.sandboxes ?? []
  if (names.includes(sandbox)) return
  record.sandboxes = [...names, sandbox]
  save(list, file)
}

/** Drops a deleted sandbox from every creator token's list. */
export function forgetSandbox(sandbox: string, file = tokensFile()): void {
  const list = load(file)
  let changed = false
  for (const t of list) {
    if (t.sandboxes?.includes(sandbox)) {
      t.sandboxes = t.sandboxes.filter(n => n !== sandbox)
      changed = true
    }
  }
  if (changed) save(list, file)
}

/**
 * The ids of the creator tokens that reach this sandbox now: unexpired, with it on their list. Whose keys its
 * claude-code container takes. An unreadable store throws, so that no key list is ever made from nothing.
 */
export function creatorTokensOf(sandbox: string, now = new Date(), file = tokensFile()): Set<string> {
  return new Set(load(file)
    .filter(t => t.kind === 'creator' && t.sandboxes?.includes(sandbox) && !expired(t, now))
    .map(t => t.id))
}

/** The token is there and unexpired (revoked ones are gone from the store) */
export function tokenIsLive(id: string, now = new Date(), file = tokensFile()): boolean {
  const t = load(file).find(r => r.id === id)
  return !!t && !expired(t, now)
}

export function listTokens(owner?: string, file = tokensFile()): TokenInfo[] {
  return load(file).filter(t => owner === undefined || t.owner === owner).map(toInfo)
}

export function revokeToken(id: string, owner?: string, file = tokensFile()): boolean {
  return takeToken(id, owner, file) !== null
}

/** Revokes it, and says what it was; null when it is not there, or not this owner's */
export function takeToken(id: string, owner?: string, file = tokensFile()): TokenInfo | null {
  const list = load(file)
  const i = list.findIndex(t => t.id === id && (owner === undefined || t.owner === owner))
  if (i < 0) return null
  const [taken] = list.splice(i, 1)
  save(list, file)
  return toInfo(taken)
}

export function resolveToken(token: string, now = new Date(), file = tokensFile()): ResolvedToken | null {
  if (!token.startsWith('p9m_')) return null
  const list = load(file)
  const hash = sha256(token)
  const record = list.find(t => t.hash === hash)
  if (!record) return null
  if (expired(record, now)) return null
  const last = record.last_used_at ? Date.parse(record.last_used_at) : 0
  if (now.getTime() - last >= LAST_USED_RESOLUTION_MS) {
    record.last_used_at = now.toISOString()
    save(list, file)
  }
  return { id: record.id, owner: record.owner, sandbox: record.sandbox ?? null, creator: record.kind === 'creator' ? [...(record.sandboxes ?? [])] : null }
}
