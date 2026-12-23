import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

// Events that are not one request's: sign-ins, here; the others beside their own tests (terminalServer, registry,
// backup scheduler and upkeep, registryGc, sandbox)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-sources-'))
// Not stubbed: afterEach's unstubAllEnvs would take it away, and rememberName would write to /app/data
process.env.HUB_NAMES_FILE = path.join(tmp, 'hub-names.json')
vi.mock('../../../services/oidc', async orig => ({ ...(await orig<object>()), finishLogin: vi.fn() }))

const { tempAuditLog } = await import('../../helpers/auditLog')
const { adminSignInEvent } = await import('../../../services/loginEvents')
const { finishLogin, LoginError } = await import('../../../services/oidc')
const callback = (await import('../../../routes/auth/callback/GET')).default
const { OTHER_ACTIONS, ACTIONS } = await import('../../../services/audit/actions')
const { runWithAuditContext, runAuditCall, addAuditDetail } = await import('../../../services/audit/context')
const { concurrency } = await import('../../../services/concurrency')

let log: ReturnType<typeof tempAuditLog>
beforeEach(() => {
  log = tempAuditLog()
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => { log.close(); vi.restoreAllMocks(); vi.unstubAllEnvs() })

const ok = { ok: true, cookie: 'the-cookie' } as const
const no = (why: 'off' | 'throttled' | 'bad password' | 'unknown user') => ({ ok: false, why, ...(why === 'throttled' ? { waitMs: 61_000 } : {}) }) as const

describe('login.admin (adminSignInEvent)', () => {
  beforeEach(() => { vi.stubEnv('ADMIN_USER', 'admin') })

  it('ok: the admin, as everything the admin does afterwards; via session, the address', async () => {
    vi.stubEnv('ADMIN_USER', 'root')
    expect(adminSignInEvent('203.0.113.9', 'root', ok)).toBeNull()
    const [ev] = await log.events()
    expect(ev).toMatchObject({ action: 'login.admin', outcome: 'ok', channel: 'api', actor: { sub: 'admin', role: 'admin', via: 'session' }, ip: '203.0.113.9' })
    expect(ev.detail).toBeUndefined()
    expect(await log.text()).not.toMatch(/root|the-cookie/)
  })

  it('refused with ADMIN_USER: the admin without a role, denied, and why', async () => {
    expect((['bad password', 'throttled', 'off'] as const).map(why => adminSignInEvent('203.0.113.9', 'admin', no(why))))
      .toEqual(['Invalid username or password', 'Too many failed sign-ins: try again in 2 minutes', 'Administrator sign-in is turned off'])
    const evs = await log.events()
    expect(evs.map(e => [e.action, e.outcome, e.actor, e.detail?.why])).toEqual(['bad password', 'throttled', 'off'].map(why => ['login.admin', 'denied', { sub: 'admin', via: 'session' }, why]))
  })

  it('any other user name: anonymous; what was typed is written nowhere, the console line neither', async () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {})
    const typed = ['hunter2-typed-in-the-user-field', 'alice@corp.example', 'p9m_SECRETTOKEN', '']
    for (const user of typed) for (const why of ['unknown user', 'throttled', 'off'] as const) adminSignInEvent('203.0.113.9', user, no(why))
    const evs = await log.events()
    expect(evs).toHaveLength(12)
    for (const e of evs) expect([e.outcome, e.actor]).toEqual(['denied', { sub: 'anonymous' }])
    const text = await log.text() + JSON.stringify(out.mock.calls)
    for (const t of ['hunter2-typed', 'alice@corp', 'p9m_SECRETTOKEN']) expect(text).not.toContain(t)
  })

  it('the channel is the request\'s', async () => {
    await runWithAuditContext({ ip: '198.51.100.1', channel: 'mcp' }, () => adminSignInEvent('1.1.1.1', 'admin', no('bad password')))
    const [ev] = await log.events()
    expect(ev.channel).toBe('mcp')
  })

  it('refused sign-ins are limited per address, the first one written at once; sign-ins that work never are', async () => {
    for (let i = 0; i < 35; i++) adminSignInEvent('203.0.113.50', 'admin', no('bad password'))
    for (let i = 0; i < 35; i++) adminSignInEvent('203.0.113.51', 'admin', ok)
    const evs = await log.events()
    expect(evs.filter(e => e.outcome === 'denied')).toHaveLength(30)
    expect(evs.filter(e => e.outcome === 'ok')).toHaveLength(35)
  })
})

describe('login.oidc (the OIDC callback)', () => {
  beforeEach(() => { for (const k of ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET']) vi.stubEnv(k, 'http://idp.test') })
  const req = () => new Request('http://p9m.test/auth/callback?code=c0de-secret&state=s', { headers: { 'x-p9m-client-ip': '203.0.113.5' } })

  it('ok: the e-mail is the actor', async () => {
    vi.mocked(finishLogin).mockResolvedValueOnce({ email: 'alice@example.com', name: 'Alice' })
    expect((await callback(req())).status).toBe(303)
    const [ev] = await log.events()
    expect(ev).toMatchObject({ action: 'login.oidc', outcome: 'ok', actor: { sub: 'alice@example.com', via: 'session' }, ip: '203.0.113.5' })
    expect(await log.text()).not.toContain('c0de-secret')
  })

  it('refused: denied, anonymous, why the error says', async () => {
    vi.mocked(finishLogin).mockRejectedValueOnce(new LoginError('Your account is not allowed'))
    expect((await callback(req())).status).toBe(303)
    const [ev] = await log.events()
    expect(ev).toMatchObject({ action: 'login.oidc', outcome: 'denied', actor: { sub: 'anonymous' }, ip: '203.0.113.5', detail: { why: 'Your account is not allowed' } })
  })
})

describe('OTHER_ACTIONS', () => {
  it('lists well-formed names, none of them a route\'s action', () => {
    const routeActions = new Set(Object.values(ACTIONS).flatMap(e => 'audit' in e ? [] : [e.action]))
    for (const a of OTHER_ACTIONS) {
      expect(a).toMatch(/^[a-z_]+(\.[a-z_]+)+$/)
      expect(routeActions.has(a), a).toBe(false)
    }
    expect(new Set(OTHER_ACTIONS).size).toBe(OTHER_ACTIONS.length)
    expect(OTHER_ACTIONS).toEqual(expect.arrayContaining(['audit.recovered', 'audit.gap', 'login.admin', 'login.oidc']))
  })
})

describe('sandbox.delete: archived', () => {
  it('is a detail key its table entry keeps', () => {
    const e = ACTIONS['DELETE sandboxes/[name]']
    expect('audit' in e ? [] : e.detail).toContain('archived')
  })
  // archiveSandbox waits its turn in concurrency(4): one that waited still adds to its own request's event
  it('a call that waited its turn in a concurrency queue adds to its own call', async () => {
    const queue = concurrency(1)
    const scratches = Array.from({ length: 4 }, () => ({ detail: {} as Record<string, unknown> }))
    await Promise.all(scratches.map((s, i) => runAuditCall(s, () => queue(async () => {
      await new Promise(r => setTimeout(r, 5))
      addAuditDetail({ n: i })
    }))))
    expect(scratches.map(s => s.detail.n)).toEqual([0, 1, 2, 3])
  })
})
