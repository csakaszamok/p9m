import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const events = vi.hoisted(() => [] as Array<{ action: string; outcome: string; channel: string; actor: { sub: string }; target?: { kind: string; name: string; owner?: string }; detail?: Record<string, unknown> }>)
vi.mock('../../../services/audit/index', () => ({ recordEvent: vi.fn(async (e: (typeof events)[number]) => { events.push(e); return null }) }))
vi.mock('../../../services/audit/owner', () => ({ sandboxOwner: (name: string) => name === 'p9m-a' ? 'alice@example.com' : undefined }))

const { noteBlocked, forgetBlocked } = await import('../../../services/egress/blocked')

beforeEach(() => { events.length = 0; forgetBlocked('p9m-a'); forgetBlocked('p9m-b') })
afterEach(() => vi.useRealTimers())

describe('egress.blocked in the audit log', () => {
  it('once a day per destination, as the system, with the sandbox and its owner', () => {
    noteBlocked('p9m-a', { host: 'evil.example.com', port: 443 }, 'not-allowed')
    noteBlocked('p9m-a', { host: 'evil.example.com', port: 443 }, 'not-allowed')
    noteBlocked('p9m-a', { host: 'evil.example.com', port: 22 }, 'not-allowed')
    noteBlocked('p9m-a', { host: 'metadata.example' }, 'never')
    expect(events).toEqual([
      { action: 'egress.blocked', outcome: 'denied', channel: 'system', actor: { sub: 'system' }, target: { kind: 'sandbox', name: 'p9m-a', owner: 'alice@example.com' }, detail: { host: 'evil.example.com', port: 443, reason: 'not-allowed' } },
      expect.objectContaining({ detail: { host: 'evil.example.com', port: 22, reason: 'not-allowed' } }),
      expect.objectContaining({ detail: { host: 'metadata.example', reason: 'never' } }),
    ])
  })
  it('at most 50 a day per sandbox, whatever names a program makes up; the next day again', () => {
    vi.useFakeTimers({ now: new Date('2026-12-18T10:00:00Z') })
    for (let i = 0; i < 5000; i++) noteBlocked('p9m-a', { host: `n${i}.example.com` }, 'not-allowed')
    expect(events).toHaveLength(50)
    noteBlocked('p9m-b', { host: 'n1.example.com' }, 'not-allowed')
    expect(events).toHaveLength(51)
    vi.setSystemTime(new Date('2026-12-19T00:00:01Z'))
    noteBlocked('p9m-a', { host: 'n1.example.com' }, 'not-allowed')
    expect(events).toHaveLength(52)
  })
  it('forgotten with the sandbox: a new one of the same name starts afresh', () => {
    noteBlocked('p9m-a', { host: 'x.example.com' }, 'not-allowed')
    forgetBlocked('p9m-a')
    noteBlocked('p9m-a', { host: 'x.example.com' }, 'not-allowed')
    expect(events).toHaveLength(2)
  })
})
