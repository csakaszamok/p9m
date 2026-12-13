import { describe, it, expect, beforeEach } from 'vitest'
import {
  startSession, sessionById, claimSession, releaseSession, approveSession, markReady, markFailed, _resetSessions,
  SESSION_TTL_MS, SESSION_MAX_PENDING, SESSION_MAX_PER_TOKEN,
} from '../../services/desktopSessions'

const T = 1_000_000
const req = { tokenId: 't1', owner: 'alice@example.com', key: 'ssh-ed25519 AAAA desktop' }

beforeEach(() => _resetSessions())

describe('desktop session requests', () => {
  it('an id of 32 url-safe random characters; pending, with what it was asked with', () => {
    const { id } = startSession(req, T)
    expect(id).toMatch(/^[A-Za-z0-9_-]{32}$/)
    expect(startSession(req, T).id).not.toBe(id)
    expect(sessionById(id, T + 1)).toMatchObject({ ...req, status: 'pending' })
    expect(sessionById('nope', T)).toBeNull()
  })

  it('lives 10 minutes: expired after, then gone', () => {
    expect(SESSION_TTL_MS).toBe(10 * 60_000)
    const { id } = startSession(req, T)
    expect(sessionById(id, T + SESSION_TTL_MS - 1)?.status).toBe('pending')
    expect(sessionById(id, T + SESSION_TTL_MS)?.status).toBe('expired')
    // An expired one approves nothing
    expect(claimSession(id, T + SESSION_TTL_MS)).toBe(false)
    expect(approveSession(id, 'p9m-shop', T + SESSION_TTL_MS)).toBe(false)
    // Purged by a later start once well past it
    startSession(req, T + 2 * SESSION_TTL_MS)
    expect(sessionById(id, T + 2 * SESSION_TTL_MS)).toBeNull()
  })

  it('pending -> preparing -> ready; never approved twice', () => {
    const { id } = startSession(req, T)
    expect(markReady(id, T)).toBe(false)
    expect(approveSession(id, 'p9m-shop', T)).toBe(true)
    expect(sessionById(id, T)).toMatchObject({ status: 'preparing', sandbox: 'p9m-shop' })
    expect(approveSession(id, 'p9m-other', T)).toBe(false)
    expect(sessionById(id, T)?.sandbox).toBe('p9m-shop')
    expect(markReady(id, T)).toBe(true)
    expect(sessionById(id, T)?.status).toBe('ready')
    expect(markFailed(id, 'late', T)).toBe(false)
    expect(sessionById(id, T)?.status).toBe('ready')
  })

  it('pending or preparing -> failed with its message; then nothing more', () => {
    const a = startSession(req, T).id
    expect(approveSession(a, 'p9m-shop', T)).toBe(true)
    expect(markFailed(a, 'pull failed', T)).toBe(true)
    expect(sessionById(a, T)).toMatchObject({ status: 'failed', error: 'pull failed' })
    expect(markReady(a, T)).toBe(false)
    // A new sandbox that could not be created fails a pending request
    const b = startSession(req, T).id
    expect(markFailed(b, 'at your limit', T)).toBe(true)
    expect(sessionById(b, T)).toMatchObject({ status: 'failed', error: 'at your limit' })
    expect(approveSession(b, 'p9m-shop', T)).toBe(false)
  })

  it('a claim makes a second click wait; released, it may be claimed again; it stays pending meanwhile', () => {
    const { id } = startSession(req, T)
    expect(claimSession(id, T)).toBe(true)
    expect(claimSession(id, T)).toBe(false)
    expect(sessionById(id, T)?.status).toBe('pending')
    releaseSession(id, T)
    expect(claimSession(id, T)).toBe(true)
    expect(approveSession(id, 'p9m-shop', T)).toBe(true)
    expect(claimSession(id, T)).toBe(false)
  })

  it('at most 10 000 unexpired at once: the next one throws; an expired one makes room', () => {
    expect(SESSION_MAX_PENDING).toBe(10_000)
    for (let i = 0; i < SESSION_MAX_PENDING; i++) startSession({ ...req, tokenId: `t${i}` }, T)
    expect(() => startSession({ ...req, tokenId: 'more' }, T)).toThrow()
    expect(() => startSession({ ...req, tokenId: 'more' }, T + SESSION_TTL_MS)).not.toThrow()
  })

  it('one token keeps its newest few pending: a new one beyond pushes out its oldest pending one, not others', () => {
    const first = startSession(req, T).id
    const other = startSession({ ...req, tokenId: 't2' }, T).id
    const ids = [first]
    for (let i = 1; i < SESSION_MAX_PER_TOKEN; i++) ids.push(startSession(req, T).id)
    expect(sessionById(first, T)?.status).toBe('pending')
    const next = startSession(req, T).id
    expect(sessionById(first, T)).toBeNull()
    expect(sessionById(ids[1], T)?.status).toBe('pending')
    expect(sessionById(next, T)?.status).toBe('pending')
    expect(sessionById(other, T)?.status).toBe('pending')
  })
})
