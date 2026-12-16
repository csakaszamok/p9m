import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.stubEnv('SESSION_SECRET', 'test-secret')
const { LoginLimiter, loginLimiter, adminLoginEnabled, adminSignIn, clientAddress, waitText, oidcSignInFailed,
  FREE_FAILURES, ADMIN_FAILURES_PER_HOUR, refreshTraefikAddresses, traefikLookupDone, _resetTraefikAddresses,
  TRAEFIK_LOOKUP_EVERY_MS } = await import('../../services/loginGuard')
// No lookup of the real name in these tests
const noTraefik = async (_name: string): Promise<string[]> => { throw new Error('no Traefik here') }
_resetTraefikAddresses(noTraefik)
const { hubLoginPage } = await import('../../services/hub/page')
const login = (await import('../../routes/login/GET')).default

const MIN = 60_000

describe('adminLoginEnabled', () => {
  it('off unless ADMIN_LOGIN is on, and only with a user and a password', () => {
    const creds = { ADMIN_USER: 'admin', ADMIN_PASSWORD: 'pw' }
    expect(adminLoginEnabled(creds)).toBe(false)
    expect(adminLoginEnabled({ ...creds, ADMIN_LOGIN: 'off' })).toBe(false)
    for (const on of ['on', 'ON', 'true', '1', 'yes', ' on ']) expect(adminLoginEnabled({ ...creds, ADMIN_LOGIN: on }), on).toBe(true)
    expect(adminLoginEnabled({ ADMIN_USER: 'admin', ADMIN_LOGIN: 'on' })).toBe(false)
  })
})

describe('LoginLimiter', () => {
  let t = 0
  const clock = () => t
  beforeEach(() => { t = 1_000_000 })

  it(`lets ${FREE_FAILURES - 1} failures go, then waits 1 min, 2, 4… up to an hour`, () => {
    const l = new LoginLimiter(clock)
    for (let i = 1; i < FREE_FAILURES; i++) { l.failed('1.2.3.4'); expect(l.waitFor('1.2.3.4')).toBe(0) }
    l.failed('1.2.3.4'); expect(l.waitFor('1.2.3.4')).toBe(1 * MIN)
    t += MIN; l.failed('1.2.3.4'); expect(l.waitFor('1.2.3.4')).toBe(2 * MIN)
    t += 2 * MIN; l.failed('1.2.3.4'); expect(l.waitFor('1.2.3.4')).toBe(4 * MIN)
    for (let i = 0; i < 10; i++) { t += l.waitFor('1.2.3.4'); l.failed('1.2.3.4') }
    expect(l.waitFor('1.2.3.4')).toBe(60 * MIN)
    expect(l.waitFor('5.6.7.8')).toBe(0) // another address is not touched
  })

  it('failures far apart start the count again; a success forgets the address', () => {
    const l = new LoginLimiter(clock)
    for (let i = 0; i < FREE_FAILURES - 1; i++) l.failed('a')
    t += 16 * MIN; l.failed('a'); expect(l.waitFor('a')).toBe(0)
    for (let i = 0; i < FREE_FAILURES; i++) l.failed('b')
    l.succeeded('b'); expect(l.waitFor('b')).toBe(0)
  })

  it(`stops the admin's sign-in for everyone after ${ADMIN_FAILURES_PER_HOUR} failures in an hour from many addresses`, () => {
    const l = new LoginLimiter(clock)
    for (let i = 0; i < ADMIN_FAILURES_PER_HOUR - 1; i++) l.failed(`10.0.${i}.1`, true)
    expect(l.adminWait()).toBe(0)
    l.failed('10.9.9.9', true)
    expect(l.adminWait()).toBe(60 * MIN)
    t += 60 * MIN; expect(l.adminWait()).toBe(0)
    for (let i = 0; i < ADMIN_FAILURES_PER_HOUR; i++) l.failed(`11.0.${i}.1`) // OIDC failures do not count here
    expect(l.adminWait()).toBe(0)
  })
})

describe('adminSignIn', () => {
  const ok = vi.fn(async (u: string, p: string) => u === 'admin' && p === 'pw')
  beforeEach(() => { vi.stubEnv('ADMIN_USER', 'admin'); vi.stubEnv('ADMIN_PASSWORD', 'pw'); vi.stubEnv('ADMIN_LOGIN', 'on'); ok.mockClear() })

  it('off: refused without looking at the password', async () => {
    vi.stubEnv('ADMIN_LOGIN', 'off')
    expect(await adminSignIn('1.1.1.1', 'admin', 'pw', ok, new LoginLimiter())).toBe('Administrator sign-in is turned off')
    expect(ok).not.toHaveBeenCalled()
  })

  it('signs in; wrong passwords count, and a waiting address is refused even with the right one', async () => {
    const l = new LoginLimiter()
    expect(await adminSignIn('1.1.1.1', 'admin', 'pw', ok, l)).toBeNull()
    for (let i = 0; i < FREE_FAILURES; i++) expect(await adminSignIn('1.1.1.1', 'admin', 'guess', ok, l)).toBe('Invalid username or password')
    ok.mockClear()
    expect(await adminSignIn('1.1.1.1', 'admin', 'pw', ok, l)).toBe('Too many failed sign-ins: try again in 1 minute')
    expect(ok).not.toHaveBeenCalled()
    expect(await adminSignIn('2.2.2.2', 'admin', 'pw', ok, l)).toBeNull()
  })

  it('OIDC: a failed callback is logged, never counted against its address (a room behind one address)', () => {
    loginLimiter.reset()
    for (let i = 0; i < FREE_FAILURES * 3; i++) oidcSignInFailed('3.3.3.3', new Error('state mismatch'))
    expect(loginLimiter.waitFor('3.3.3.3')).toBe(0)
  })
})

describe('clientAddress', () => {
  it("behind Traefik (a private address): the last X-Forwarded-For entry, the one Traefik added", () => {
    expect(clientAddress('172.18.0.5', '203.0.113.7')).toBe('203.0.113.7')
    expect(clientAddress('::ffff:172.18.0.5', '6.6.6.6, 203.0.113.7')).toBe('203.0.113.7')
    expect(clientAddress('172.18.0.5', undefined)).toBe('172.18.0.5')
  })
  it('a public client on the API port cannot choose its address with X-Forwarded-For', () => {
    expect(clientAddress('198.51.100.9', '1.2.3.4')).toBe('198.51.100.9')
    expect(clientAddress(undefined, undefined)).toBe('unknown')
  })
})

// The host calling the published port arrives from the Docker network's gateway, a sandbox on traefik-net from its own
// address: both private, both could send any X-Forwarded-For. Once Traefik's addresses are known, only Traefik is believed.
describe('clientAddress once Traefik is known by name', () => {
  // Per name: traefik (one network's address), traefik.traefik-net, traefik.sablier-net
  let answer: string[] | Error = ['172.18.0.3', '172.19.0.4']
  let perName: Record<string, string[] | Error> | null = null
  const lookup = vi.fn(async (name: string): Promise<string[]> => {
    const a = perName ? perName[name] ?? [] : answer
    if (a instanceof Error) throw a
    return a
  })
  beforeEach(() => { answer = ['172.18.0.3', '172.19.0.4']; perName = null; lookup.mockClear(); _resetTraefikAddresses(lookup) })

  it('asks each name; a name that fails this time keeps its last addresses', async () => {
    perName = { traefik: ['172.18.0.3'], 'traefik.traefik-net': ['172.18.0.3'], 'traefik.sablier-net': ['172.19.0.4'] }
    await refreshTraefikAddresses()
    expect(lookup.mock.calls.map(c => c[0]).sort()).toEqual(['traefik', 'traefik.sablier-net', 'traefik.traefik-net'])
    perName = { traefik: ['172.18.0.3'], 'traefik.traefik-net': ['172.18.0.3'], 'traefik.sablier-net': new Error('timeout') }
    await refreshTraefikAddresses()
    expect(clientAddress('172.19.0.4', '203.0.113.7')).toBe('203.0.113.7')
  })

  it('only private addresses count as Traefik (a name answered from outside is not believed)', async () => {
    answer = ['198.51.100.20']
    await refreshTraefikAddresses()
    expect(clientAddress('172.18.0.1', '203.0.113.7')).toBe('203.0.113.7')   // never resolved to a private one: today's rule
    answer = ['198.51.100.20', '172.18.0.3']
    await refreshTraefikAddresses()
    expect(clientAddress('172.18.0.3', '203.0.113.7')).toBe('203.0.113.7')
    expect(clientAddress('172.18.0.1', '203.0.113.7')).toBe('172.18.0.1')
  })
  afterEach(() => { _resetTraefikAddresses(noTraefik); vi.useRealTimers() })

  it("Traefik's address with the header: the visitor's (on either network they share)", async () => {
    await refreshTraefikAddresses()
    expect(clientAddress('172.18.0.3', '6.6.6.6, 203.0.113.7')).toBe('203.0.113.7')
    expect(clientAddress('::ffff:172.19.0.4', '203.0.113.8')).toBe('203.0.113.8')
  })

  it('a gateway peer (the host on the published port) with a forged X-Forwarded-For: its own address', async () => {
    await refreshTraefikAddresses()
    expect(clientAddress('172.18.0.1', '203.0.113.7')).toBe('172.18.0.1')
  })

  it("a sandbox's address with a forged header: the sandbox's", async () => {
    await refreshTraefikAddresses()
    expect(clientAddress('172.18.0.42', '1.2.3.4')).toBe('172.18.0.42')
  })

  it('a failing lookup keeps the last known addresses', async () => {
    await refreshTraefikAddresses()
    answer = new Error('ENOTFOUND')
    await refreshTraefikAddresses()
    expect(clientAddress('172.18.0.3', '203.0.113.7')).toBe('203.0.113.7')
    expect(clientAddress('172.18.0.1', '203.0.113.7')).toBe('172.18.0.1')
  })

  it("never resolved (dev, tests): today's rule", async () => {
    answer = new Error('ENOTFOUND')
    await refreshTraefikAddresses()
    expect(clientAddress('172.18.0.1', '203.0.113.7')).toBe('203.0.113.7')
  })

  it('a refreshed Traefik address is picked up: an unknown private peer with the header looks the name up again, at most every few seconds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    await refreshTraefikAddresses()
    answer = ['172.18.0.9']                                     // Traefik recreated by an upgrade
    vi.setSystemTime(Date.now() + TRAEFIK_LOOKUP_EVERY_MS + 1)
    expect(clientAddress('172.18.0.9', '203.0.113.7')).toBe('172.18.0.9')   // not known yet: its own
    await traefikLookupDone()
    expect(clientAddress('172.18.0.9', '203.0.113.7')).toBe('203.0.113.7')
    expect(clientAddress('172.18.0.3', '203.0.113.7')).toBe('172.18.0.3')   // the old one is no longer Traefik
    const n = lookup.mock.calls.length
    for (let i = 0; i < 20; i++) clientAddress('172.18.0.42', '1.2.3.4')
    await traefikLookupDone()
    expect(lookup.mock.calls.length).toBeLessThanOrEqual(n + 1)
    vi.setSystemTime(Date.now() + TRAEFIK_LOOKUP_EVERY_MS + 1)
    clientAddress('172.18.0.42', '1.2.3.4')
    await traefikLookupDone()
    expect(lookup.mock.calls.length).toBeGreaterThan(n)
  })
})

describe('waitText', () => {
  it('minutes, then hours', () => {
    expect(waitText(30_000)).toBe('1 minute')
    expect(waitText(4 * MIN)).toBe('4 minutes')
    expect(waitText(60 * MIN)).toBe('1 hour')
  })
})

describe('the sign-in pages', () => {
  const page = async () => (await login(new Request('http://p9m.lvh.me/login'))).text()
  beforeEach(() => { vi.stubEnv('ADMIN_USER', 'admin'); vi.stubEnv('ADMIN_PASSWORD', 'pw') })

  it('show the admin form only with ADMIN_LOGIN=on', async () => {
    vi.stubEnv('ADMIN_LOGIN', 'off')
    expect(await page()).not.toContain('Administrator sign-in')
    expect(await page()).toContain('No sign-in method is on')
    expect(hubLoginPage({ title: 'Hub', error: null, sso: null, admin: false })).not.toContain('name="password"')
    vi.stubEnv('ADMIN_LOGIN', 'on')
    expect(await page()).toContain('Administrator sign-in')
    expect(hubLoginPage({ title: 'Hub', error: null, sso: null, admin: true })).toContain('name="password"')
  })
})
