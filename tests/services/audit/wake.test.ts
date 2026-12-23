import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// What wakes a sandbox (sandbox.wake), and the address of every event: the one server.ts works out, never a header a
// client sent. The TCP gateway's and the session watch's wakes are tested beside their modules.
let started: ((ok: boolean) => void) | undefined
vi.mock('../../../services/wake', () => ({
  // Like the real one: 'started' once, then 'in_progress' while the start runs
  wakeByHost: vi.fn(async (_host: string, opts: { onStart?: (ok: boolean, name: string, from: string) => void } = {}) => {
    if (started) return { result: 'in_progress', name: 'p9m-shop', from: 'asleep' }
    started = ok => opts.onStart?.(ok, 'p9m-shop', 'asleep')
    return { result: 'started', name: 'p9m-shop', from: 'asleep' }
  }),
  movedAppHost: vi.fn(() => null),
}))
vi.mock('../../../services/appAccess/decide', () => ({
  decide: vi.fn(async ({ host }: { host: string }) => host.startsWith('own-')
    ? { status: 200, headers: { Cookie: '', 'X-P9m-User': 'bob@x.test' } }
    : { status: 200, headers: { Cookie: '', 'X-P9m-User': '' } }),
}))
vi.mock('../../../services/audit/owner', () => ({ sandboxOwner: vi.fn(() => 'alice@x.test') }))

const { tempAuditLog } = await import('../../helpers/auditLog')
const { default: wakeRoute } = await import('../../../routes/wake/GET')
const { ACTIONS, OTHER_ACTIONS } = await import('../../../services/audit/actions')
const { audited } = await import('../../../services/audit/audited')
const { runWithAuditContext } = await import('../../../services/audit/context')
const { CLIENT_IP_HEADER, requestAddress } = await import('../../../services/clientIp')
const { clientAddress } = await import('../../../services/clientAddress')
const audit = await import('../../../services/audit/index')
const { sandboxOwner } = await import('../../../services/audit/owner')
const { recordWake, recordRefusedWake, cleanUserAgent, _resetWakeFailures, _setWakeClock } = await import('../../../services/audit/wakeEvent')
const { _resetTraefikAddresses } = await import('../../../services/clientAddress')
// No DNS lookup of Traefik here: today's rule (a private peer's X-Forwarded-For) stays
_resetTraefikAddresses(async () => { throw new Error('no Traefik here') })

let log: ReturnType<typeof tempAuditLog>
beforeEach(() => {
  started = undefined
  _resetWakeFailures()
  log = tempAuditLog()
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => { log.close(); vi.restoreAllMocks() })

/** A request as server.ts hands it on: the address it worked out from the connection in CLIENT_IP_HEADER. */
function fromServer(url: string, headers: Record<string, string>, remote: string): Request {
  const h = new Headers(headers)
  h.set(CLIENT_IP_HEADER, clientAddress(remote, headers['x-forwarded-for']))
  return new Request(url, { headers: h })
}
/** As server.ts runs a route: in the request's audit context. */
const serve = (req: Request, handler: (r: Request) => Response | Promise<Response>) =>
  runWithAuditContext({ ip: requestAddress(req), channel: 'api' }, () => handler(req))

describe('the address of an event', () => {
  const route = 'POST test/[name]/stop'
  beforeEach(() => { ACTIONS[route] = { action: 'test.stop' } })
  afterEach(() => { delete ACTIONS[route] })

  it('a forged X-Real-Ip or X-Forwarded-For on a direct connection is not the ip', async () => {
    const req = fromServer('http://localhost/test/a/stop', { 'x-real-ip': '6.6.6.6', 'x-forwarded-for': '7.7.7.7' }, '198.51.100.9')
    await serve(req, audited(route, () => new Response('ok')))
    const [ev] = await log.events()
    expect(ev.ip).toBe('198.51.100.9')
  })

  it("behind Traefik (a private address): the address Traefik added last", async () => {
    const req = fromServer('http://localhost/test/a/stop', { 'x-real-ip': '6.6.6.6', 'x-forwarded-for': '6.6.6.6, 203.0.113.7' }, '::ffff:172.18.0.5')
    await serve(req, audited(route, () => new Response('ok')))
    expect((await log.events())[0].ip).toBe('203.0.113.7')
  })

  it('an MCP tool call (its request has only Authorization): the context\'s address; none known: no ip, not a header', async () => {
    await runWithAuditContext({ ip: '198.51.100.4', channel: 'mcp' }, () => audited(route, () => new Response('ok'))(new Request('http://localhost/test/a/stop')))
    await runWithAuditContext({ ip: null, channel: 'mcp' }, () => audited(route, () => new Response('ok'))(new Request('http://localhost/test/a/stop', { headers: { 'x-real-ip': '6.6.6.6' } })))
    const evs = await log.events()
    expect(evs[0]).toMatchObject({ ip: '198.51.100.4', channel: 'mcp' })
    expect(evs[1]).not.toHaveProperty('ip')
  })

  it("unknown (no address on the connection) is no ip", async () => {
    await audited(route, () => new Response('ok'))(new Request('http://localhost/test/a/stop', { headers: { [CLIENT_IP_HEADER]: 'unknown', 'x-real-ip': '6.6.6.6' } }))
    expect((await log.events())[0]).not.toHaveProperty('ip')
  })
})

describe('sandbox.wake by a web request', () => {
  const visit = (host: string, extra: Record<string, string> = {}) =>
    serve(fromServer('http://localhost/wake', { host, 'x-replaced-path': '/admin', ...extra }, '198.51.100.9'), wakeRoute)

  it('is an action recorded outside the routes; GET wake itself stays not audited', () => {
    expect(OTHER_ACTIONS).toContain('sandbox.wake')
    expect(ACTIONS['GET wake']).toMatchObject({ audit: false })
  })

  it('one event for the first request, none for the polls after it; written when the start ends', async () => {
    const res = await visit('shop-web.lvh.me', { 'user-agent': 'Mozilla/5.0 Test' })
    expect(res.status).toBe(200)
    expect(await log.events()).toEqual([])                     // the start still runs
    for (let i = 0; i < 5; i++) await visit('shop-web.lvh.me')
    started!(true)
    await new Promise(r => setTimeout(r, 0))
    const evs = await log.events()
    expect(evs).toHaveLength(1)
    expect(evs[0]).toMatchObject({
      action: 'sandbox.wake', outcome: 'ok', channel: 'api', actor: { sub: 'anonymous' }, ip: '198.51.100.9',
      target: { kind: 'sandbox', name: 'p9m-shop', owner: 'alice@x.test' },
      detail: { by: 'web', address: 'shop-web.lvh.me', from: 'asleep', user_agent: 'Mozilla/5.0 Test' },
    })
    expect(evs[0]).not.toHaveProperty('status')
  })

  it('names the signed-in visitor the app\'s access check names', async () => {
    await visit('own-web.lvh.me')
    started!(true)
    await new Promise(r => setTimeout(r, 0))
    const [ev] = await log.events()
    expect(ev.actor).toEqual({ sub: 'bob@x.test', via: 'session' })
  })

  it('a failed start: failed', async () => {
    await visit('shop-web.lvh.me')
    started!(false)
    await new Promise(r => setTimeout(r, 0))
    expect((await log.events())[0]).toMatchObject({ action: 'sandbox.wake', outcome: 'failed' })
  })

  it('never the path, the query, a cookie or another header', async () => {
    await serve(fromServer('http://localhost/wake?token=sekret-query', {
      host: 'shop-web.lvh.me', 'x-replaced-path': '/reset/sekret-path', cookie: 'sid=sekret-cookie', authorization: 'Bearer sekret-auth', referer: 'https://x.test/sekret-ref',
    }, '198.51.100.9'), wakeRoute)
    started!(true)
    await new Promise(r => setTimeout(r, 0))
    const text = await log.text()
    expect(text).toContain('sandbox.wake')
    expect(text).not.toMatch(/sekret|reset/)
  })

  it('a user agent of 5 000 characters is cut to 200; control characters removed; none: left out', async () => {
    expect(cleanUserAgent('A'.repeat(5000))).toBe('A'.repeat(200))
    expect(cleanUserAgent('curl/8\r\n\u0000x\u001b[31m')).toBe('curl/8x[31m')
    expect(cleanUserAgent(null)).toBeUndefined()
    expect(cleanUserAgent(' \n ')).toBeUndefined()
    await visit('shop-web.lvh.me', { 'user-agent': 'A'.repeat(5000) })
    started!(true)
    await new Promise(r => setTimeout(r, 0))
    expect((await log.events())[0].detail?.user_agent).toBe('A'.repeat(200))
  })

  it('no user agent: no user_agent key', async () => {
    await visit('shop-web.lvh.me')
    started!(true)
    await new Promise(r => setTimeout(r, 0))
    expect((await log.events())[0].detail).not.toHaveProperty('user_agent')
  })

  it('the wake still works when recording throws', async () => {
    vi.mocked(sandboxOwner).mockImplementation(() => { throw new Error('disk on fire') })
    audit.setAuditWriterForTests({ record: () => { throw new Error('disk on fire') } } as never)
    const res = await visit('shop-web.lvh.me')
    expect(res.status).toBe(200)
    expect(() => started!(true)).not.toThrow()
    expect(() => recordWake('p9m-shop', true, { by: 'web', channel: 'api', actor: { sub: 'anonymous' } })).not.toThrow()
    vi.mocked(sandboxOwner).mockImplementation(() => 'alice@x.test')
  })
})

describe('recordWake', () => {
  const cause = { by: 'web' as const, channel: 'api' as const, actor: { sub: 'anonymous' } }
  afterEach(() => vi.useRealTimers())

  it('a start that keeps failing: one failed event per sandbox per 10 minutes, then how many were left out', async () => {
    let mono = 0
    _setWakeClock(() => mono)
    try {
      for (let i = 0; i < 4; i++) recordWake('p9m-shop', false, { ...cause, by: i % 2 ? 'tcp' : 'web' })
      recordWake('p9m-other', false, cause)
      mono += 10 * 60_000
      recordWake('p9m-shop', false, cause)
      recordWake('p9m-shop', false, cause)
    } finally { _setWakeClock(null) }
    const evs = await log.events()
    expect(evs.map(e => [e.target?.name, e.outcome, e.detail?.attempts])).toEqual([
      ['p9m-shop', 'failed', undefined], ['p9m-other', 'failed', undefined], ['p9m-shop', 'failed', 3]])
  })

  it('counts its 10 minutes on a clock that never steps back', async () => {
    let mono = 0
    _setWakeClock(() => mono)
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      recordWake('p9m-shop', false, cause)
      recordWake('p9m-shop', false, cause)
      vi.setSystemTime(Date.now() - 30 * 24 * 3_600_000)
      mono += 10 * 60_000
      recordWake('p9m-shop', false, cause)
    } finally { _setWakeClock(null) }
    expect((await log.events()).map(e => [e.outcome, e.detail?.attempts])).toEqual([['failed', undefined], ['failed', 1]])
  })

  it('refused by a lock: denied, one per sandbox per 10 minutes, counted apart from failures', async () => {
    let mono = 0
    _setWakeClock(() => mono)
    try {
      for (let i = 0; i < 4; i++) recordRefusedWake('p9m-shop', { ...cause, address: 'shop-web.lvh.me' })
      recordWake('p9m-shop', false, cause)
      mono += 10 * 60_000
      recordRefusedWake('p9m-shop', cause)
    } finally { _setWakeClock(null) }
    expect((await log.events()).map(e => [e.action, e.outcome, e.detail?.attempts])).toEqual([
      ['sandbox.wake', 'denied', undefined], ['sandbox.wake', 'failed', undefined], ['sandbox.wake', 'denied', 3]])
  })

  it('a success in between starts over', async () => {
    recordWake('p9m-shop', false, cause)
    recordWake('p9m-shop', true, cause)
    recordWake('p9m-shop', false, cause)
    expect((await log.events()).map(e => e.outcome)).toEqual(['failed', 'ok', 'failed'])
  })

  it('failures left out are counted on the success that follows', async () => {
    for (let i = 0; i < 3; i++) recordWake('p9m-shop', false, cause)
    recordWake('p9m-shop', true, cause)
    recordWake('p9m-shop', true, cause)
    expect((await log.events()).map(e => [e.outcome, e.detail?.attempts])).toEqual([['failed', undefined], ['ok', 2], ['ok', undefined]])
  })

  it('remembers a bounded number of sandboxes', async () => {
    const { MAX_FAILING } = await import('../../../services/audit/wakeEvent')
    for (let i = 0; i < MAX_FAILING + 50; i++) recordWake(`p9m-s${i}`, false, cause)
    const { failingCount } = await import('../../../services/audit/wakeEvent')
    expect(failingCount()).toBeLessThanOrEqual(MAX_FAILING)
  })

  it('the session watch: system, no ip', async () => {
    recordWake('p9m-shop', true, { by: 'session watch', channel: 'system', actor: { sub: 'system' } })
    const [ev] = await log.events()
    expect(ev).toMatchObject({ action: 'sandbox.wake', outcome: 'ok', channel: 'system', actor: { sub: 'system' }, detail: { by: 'session watch' } })
    expect(ev).not.toHaveProperty('ip')
  })

  it('an address of more than 255 characters is cut; unknown is no ip', async () => {
    recordWake('p9m-shop', true, { by: 'tcp', channel: 'api', actor: { sub: 'anonymous' }, ip: 'unknown', address: 'a'.repeat(1000) })
    const [ev] = await log.events()
    expect(ev).not.toHaveProperty('ip')
    expect(String(ev.detail?.address).length).toBe(255)
  })
})
