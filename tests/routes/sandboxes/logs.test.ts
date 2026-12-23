import { describe, it, expect, vi } from 'vitest'
import type { LogEvent } from '../../../services/innerTypes'
import { setExecutorForTests } from '../../../services/executor'
import { ExecutorError } from '../../../services/executor/errors'

vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
vi.mock('../../../services/sandbox', () => ({
  sandboxService: {
    getSandbox: vi.fn(async (_caller: unknown, n: string) => {
      if (n === 'p9m-a') return { name: n, owner: 'u@example.com', status: 'running' }
      if (n === 'p9m-zz') return { name: n, owner: 'u@example.com', status: 'deep_sleep' }
      if (n === 'p9m-b') return { name: n, owner: 'other@example.com', status: 'running' }
      throw new Error(`Sandbox not found: ${n}`)
    }),
  },
}))
vi.mock('../../../services/tokens', () => ({
  resolveToken: vi.fn((t: string) => t === 'p9m_u' ? { owner: 'u@example.com', sandbox: null } : t === 'p9m_scoped' ? { owner: 'u@example.com', sandbox: 'p9m-a' } : null),
}))
/** The executor's logs, open until their signal */
const logs = vi.fn(async (_c: unknown, _name: string, _o: unknown, signal: AbortSignal) => (async function* (): AsyncGenerator<LogEvent> {
  yield { status: 'following', note: 'following' }
  yield { container: 'web', stream: 'out', line: 'hello', t: '2026-10-02T09:00:00Z' }
  await new Promise(r => { signal.addEventListener('abort', r) })
})())
setExecutorForTests({ logs } as never)
const { default: get } = await import('../../../routes/sandboxes/[name]/logs/stream/GET')
const req = (name: string, token?: string) => new Request(`http://localhost/sandboxes/${name}/logs/stream`, { headers: token ? { Authorization: `Bearer ${token}` } : {} })

/** Reads the SSE body until `until` shows up (or it ends), then cancels it. */
async function readUntil(res: Response, until: string): Promise<string> {
  const reader = res.body!.getReader(); const dec = new TextDecoder(); let text = ''
  while (!text.includes(until)) { const { done, value } = await reader.read(); if (done) return text; text += dec.decode(value) }
  await reader.cancel()
  return text
}

describe('GET /sandboxes/:name/logs/stream', () => {
  it('streams the app lines as SSE, also with a token scoped to that sandbox', async () => {
    for (const t of ['p9m_u', 'p9m_scoped', 'admin-secret']) {
      const res = await get(req('p9m-a', t))
      expect(res.status, t).toBe(200)
      expect(res.headers.get('content-type')).toBe('text/event-stream')
      const text = await readUntil(res, 'hello')
      expect(text).toContain('event: status\ndata: {"status":"following","text":"following"}')
      expect(text).toContain('event: line\ndata: {"t":"2026-10-02T09:00:00Z","service":"web","stream":"out","line":"hello"}')
    }
  })

  it('asks the executor as the caller, and lets go of it when the viewer goes', async () => {
    logs.mockClear()
    await readUntil(await get(req('p9m-a', 'p9m_scoped')), 'hello')
    const [caller, name, what, signal] = logs.mock.calls[0]
    expect([caller, name, what]).toEqual([expect.objectContaining({ sub: 'u@example.com', sandbox: 'p9m-a' }), 'p9m-a', { tail: 100, follow: true }])
    expect(signal.aborted).toBe(true)
  })

  it('refused by the executor: signed out is a 401, too many viewers a 429, and the place is free again', async () => {
    const refuse = async (err: Error) => { logs.mockRejectedValueOnce(err); return get(req('p9m-a', 'p9m_u')) }
    for (let i = 0; i < 6; i++) {
      expect((await refuse(new ExecutorError(409, 'logs: too many viewers for this sandbox'))).status).toBe(429)
      expect((await refuse(new Error('Sandbox not found: p9m-a'))).status).toBe(404)
      expect((await refuse(Object.assign(new Error('Docker in p9m-a cannot be reached just now'), { why: 'no reader' }))).status).toBe(503)
      await expect(refuse(new ExecutorError(401, 'proof: expired'))).rejects.toMatchObject({ status: 401 })
    }
  })

  it('says asleep and ends for a sandbox that is not running, without touching it', async () => {
    logs.mockClear()
    const res = await get(req('p9m-zz', 'p9m_u'))
    const text = await readUntil(res, '\u0000never')
    expect(text).toBe('event: status\ndata: {"status":"asleep","text":"asleep — start it to see its logs"}\n\n')
    expect(logs).not.toHaveBeenCalled()
  })

  it('401 without sign-in, 404 for someone else\'s or a missing sandbox', async () => {
    expect((await get(req('p9m-a'))).status).toBe(401)
    expect((await get(req('p9m-b', 'p9m_u'))).status).toBe(404)
    expect((await get(req('p9m-nope', 'p9m_u'))).status).toBe(404)
    expect((await get(req('p9m-b', 'p9m_scoped'))).status).toBe(404)
  })

  it('a 6th viewer gets 429; a closed one frees its slot', async () => {
    const open = await Promise.all(Array.from({ length: 5 }, () => get(req('p9m-a', 'p9m_u'))))
    const sixth = await get(req('p9m-a', 'p9m_u'))
    expect(sixth.status).toBe(429)
    expect((await sixth.json()).error).toBe('too many log viewers for this sandbox')
    await open[0].body!.cancel()
    const again = await get(req('p9m-a', 'p9m_u'))
    expect(again.status).toBe(200)
    await Promise.all([again, ...open.slice(1)].map(r => r.body!.cancel()))
  })
})
