import { describe, it, expect, afterEach, vi } from 'vitest'
import { AuditLimiter, PER_ADDRESS, ALL_ADDRESSES, LIMIT_WINDOW_MS, MAX_ADDRESSES } from '../../../services/audit/limit'
import type { EventInput } from '../../../services/audit/event'

afterEach(() => { vi.useRealTimers() })

const denied = (ip: string, action = 'registry.login'): EventInput => ({ action, outcome: 'denied', status: 401, channel: 'api', actor: { sub: 'anonymous' }, ip })

function limiter(start = Date.UTC(2026, 11, 16, 10)) {
  let t = start
  const written: EventInput[] = []
  const l = new AuditLimiter(e => { written.push(e) }, () => t, () => t)
  return { l, written, at: (ms: number) => { t = start + ms }, limited: () => written.filter(e => e.action === 'audit.limited') }
}

describe('AuditLimiter', () => {
  it('what costs a look is asked only for an event that is written', () => {
    const { l, written } = limiter()
    let asked = 0
    for (let i = 0; i < 50; i++) l.record(denied('203.0.113.1'), () => { asked++; return { actor: { sub: 'shop' } } })
    expect(asked).toBe(PER_ADDRESS)
    expect(written.every(e => e.actor.sub === 'shop')).toBe(true)
  })
  it('writes 30 per address and action in 10 minutes, counts the rest, and says how many when the window ends', () => {
    const { l, written, at, limited } = limiter()
    for (let i = 0; i < 50; i++) l.record(denied('203.0.113.1'))
    expect(written).toHaveLength(PER_ADDRESS)
    at(LIMIT_WINDOW_MS)
    l.flush()
    expect(limited()).toEqual([{
      action: 'audit.limited', outcome: 'ok', channel: 'system', actor: { sub: 'system' }, ip: '203.0.113.1',
      detail: { action: 'registry.login', count: 20, since: '2026-12-16T10:00:00.000Z' },
    }])
    l.flush()
    expect(limited()).toHaveLength(1)
  })

  it('counts each address and action on its own', () => {
    const { l, written } = limiter()
    for (let i = 0; i < 40; i++) { l.record(denied('203.0.113.1')); l.record(denied('203.0.113.2')); l.record(denied('203.0.113.1', 'terminal.refused')) }
    expect(written).toHaveLength(3 * PER_ADDRESS)
  })

  it('writes what was left out before the next event of that address after its window, when the timer has not run', () => {
    const { l, written, at } = limiter()
    for (let i = 0; i < 31; i++) l.record(denied('203.0.113.1'))
    at(LIMIT_WINDOW_MS + 1)
    l.record(denied('203.0.113.1'))
    expect(written.slice(-2).map(e => [e.action, e.detail?.count])).toEqual([['audit.limited', 1], ['registry.login', undefined]])
  })

  it('caps all addresses together, and the closing event names no address', () => {
    const { l, written, at, limited } = limiter()
    for (let i = 0; i < ALL_ADDRESSES + 100; i++) l.record(denied(`10.1.${i >> 8}.${i & 255}`))
    expect(written).toHaveLength(ALL_ADDRESSES)
    at(LIMIT_WINDOW_MS)
    l.flush()
    expect(limited()).toEqual([expect.objectContaining({ detail: { action: 'registry.login', count: 100, since: '2026-12-16T10:00:00.000Z' } })])
    expect(limited()[0]).not.toHaveProperty('ip')
  })

  it('writes the first refused sign-in of an address at once, also over the cap for all addresses', () => {
    const { l, written } = limiter()
    for (let i = 0; i < ALL_ADDRESSES; i++) l.record(denied(`10.1.${i >> 8}.${i & 255}`))
    l.record(denied('198.51.100.7', 'login.admin'))
    l.record(denied('198.51.100.7', 'login.admin'))
    l.record(denied('198.51.100.8', 'registry.login'))
    expect(written.slice(ALL_ADDRESSES).map(e => [e.action, e.ip])).toEqual([['login.admin', '198.51.100.7']])
  })

  it('keeps a bounded number of addresses', () => {
    const { l } = limiter()
    for (let i = 0; i < 50_000; i++) l.record(denied(`10.${i >> 16}.${(i >> 8) & 255}.${i & 255}`, 'login.admin'))
    expect(l.size()).toBeLessThanOrEqual(MAX_ADDRESSES)
  })

  it('writes the closing event from its own timer when the flood just stops, and the timer keeps no process alive', () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 16, 10) })
    const written: EventInput[] = []
    const l = new AuditLimiter(e => { written.push(e) })
    for (let i = 0; i < 35; i++) l.record(denied('203.0.113.1'))
    expect(l.timerUnref()).toBe(true)
    vi.advanceTimersByTime(LIMIT_WINDOW_MS + 60_000)
    expect(written.filter(e => e.action === 'audit.limited').map(e => e.detail?.count)).toEqual([5])
    expect(l.size()).toBe(0)
    expect(l.timerUnref()).toBeNull()                           // nothing left to watch: the timer is gone
  })

  it('reset forgets everything', () => {
    const { l, written } = limiter()
    for (let i = 0; i < 40; i++) l.record(denied('203.0.113.1'))
    l.reset()
    l.flush()
    expect(written).toHaveLength(PER_ADDRESS)
    l.record(denied('203.0.113.1'))
    expect(written).toHaveLength(PER_ADDRESS + 1)
  })
})

describe('AuditLimiter and the clock', () => {
  it('counts its windows on a clock that never steps back: a wall clock stepped back 30 days does not keep an address limited', () => {
    let mono = 0, wall = Date.UTC(2026, 11, 16, 10)
    const written: EventInput[] = []
    const l = new AuditLimiter(e => { written.push(e) }, () => mono, () => wall)
    for (let i = 0; i < PER_ADDRESS + 5; i++) l.record(denied('203.0.113.9'))
    expect(written).toHaveLength(PER_ADDRESS)
    wall -= 30 * 24 * 3_600_000
    mono += LIMIT_WINDOW_MS + 1
    l.record(denied('203.0.113.9'))
    expect(written.map(e => e.action)).toEqual([...Array(PER_ADDRESS).fill('registry.login'), 'audit.limited', 'registry.login'])
    // since is the wall time the window started
    expect(written[PER_ADDRESS].detail).toEqual({ action: 'registry.login', count: 5, since: '2026-12-16T10:00:00.000Z' })
  })
})

