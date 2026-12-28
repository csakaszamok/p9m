import { describe, it, expect, vi, beforeEach } from 'vitest'
import { sandboxMeta } from '../helpers/sandboxMeta'

// Nobody is asked for a client certificate
let strict = false
vi.mock('../../services/consoleTls', () => ({ certificatesAsked: () => strict, strictNow: () => strict, strictCa: () => strict ? 'ca' : null }))
vi.mock('../../services/docker', () => ({ listManagedContainers: vi.fn().mockResolvedValue([]), projectContainers: vi.fn(async () => []) }))
let grants: Array<{ sandbox: string; grant: string }> = []
vi.mock('../../services/appNames', async orig => ({ ...(await orig<typeof import('../../services/appNames')>()), allGrants: () => grants, allActiveGrants: () => grants }))
vi.mock('../../services/sleepPrune', () => ({ keepLastPrune: vi.fn().mockResolvedValue(undefined), recreateIfSleepPruneChanged: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../../services/compose', () => ({ startUnderWay: vi.fn(() => false), composeUp: vi.fn(), composeStart: vi.fn(), composeStop: vi.fn(async () => {}) }))
vi.mock('../../services/egress/beforeStart', () => ({ envoyBeforeStart: vi.fn(async () => {}) }))
vi.mock('../../services/egress/gatewayImage', () => ({ PULL_FOR_START_MS: 1, gatewayImageHere: vi.fn(async () => false), ensureGatewayImage: vi.fn(async () => { throw new Error('ghcr.io: 503') }) }))
let refusal: unknown = null
vi.mock('../../services/quota', () => ({ reserveWake: vi.fn(async () => (refusal ? { ok: false, refusal } : { ok: true, release: () => {} })) }))

vi.mock('../../services/sandboxPaths', async orig => (await import('../helpers/flatSandboxPaths')).flatSandboxPaths(orig))

let dirs: string[] = []
let certs = false
let composeText = 'traefik.http.routers.frps-x.entrypoints: web,websecure'
vi.mock('fs', async (orig) => {
  const actual = await orig<typeof import('fs')>()
  const mocked = {
    ...actual,
    existsSync: vi.fn((p: string) => p === '/opt/sandboxes/admin' || dirs.some(d => p === `/opt/sandboxes/admin/${d}/docker-compose.yml`) || (certs && (p === '/app/certs/tls.crt' || p === '/app/certs/tls.key'))),
    readdirSync: vi.fn(() => [...dirs, 'Bad..Name', 'other-thing']),
    readFileSync: vi.fn((p: string) => {
      if (!certs && String(p).startsWith('/app/certs/')) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      return composeText
    })
  }
  return { ...mocked, default: mocked }
})

// node:http.get / request mock: each call answers with the next queued { status, body }
const httpCalls: Array<{ hostname: string; headers: Record<string, string> }> = []
let httpAnswers: Array<{ status: number; body: string }> = []
let httpAnswered = 0 // requests whose response has ended
vi.mock('node:http', async () => {
  const { EventEmitter } = await import('node:events')
  const get = (opts: { hostname: string; headers: Record<string, string> }, cb: (res: unknown) => void) => {
    httpCalls.push(opts)
    const answer = httpAnswers.shift() ?? { status: 404, body: 'frps 404' }
    const res = Object.assign(new EventEmitter(), { statusCode: answer.status, setEncoding: () => {} })
    const req = Object.assign(new EventEmitter(), { destroy: () => {}, end: () => {} })
    setImmediate(() => { cb(res); res.emit('data', answer.body); res.emit('end'); httpAnswered++ })
    return req
  }
  // requestViaTraefik uses request(); same answers
  return { default: { get, request: get }, get, request: get }
})

// node:https.get mock (used once HTTPS is enabled)
const httpsCalls: Array<{ hostname: string; port: number; servername: string; rejectUnauthorized: boolean; headers: Record<string, string> }> = []
vi.mock('node:https', async orig => {
  const { EventEmitter } = await import('node:events')
  const get = (opts: typeof httpsCalls[number], cb: (res: unknown) => void) => {
    httpsCalls.push(opts)
    const res = Object.assign(new EventEmitter(), { statusCode: 404, setEncoding: () => {} })
    const req = Object.assign(new EventEmitter(), { destroy: () => {}, end: () => {} })
    setImmediate(() => { cb(res); res.emit('data', 'frps 404'); res.emit('end') })
    return req
  }
  // requestViaTraefik uses request(); same answers
  const { Agent } = await orig<typeof import('node:https')>() // the executor's client of the sandboxes' Docker extends it
  return { default: { get, request: get, Agent }, get, request: get }
})

import { requestViaTraefik, findSandboxDirByHost, wakeByHost, movedAppHost, primeSablierSession, cancelSablierPrime, sablierStopDone, sablierStopping, withoutAnyProbe } from '../../services/wake'
import { composeUp, composeStart, composeStop } from '../../services/compose'
import { keepLastPrune, recreateIfSleepPruneChanged } from '../../services/sleepPrune'
import { removeOnce } from '../../services/removing'
import { listManagedContainers, projectContainers } from '../../services/docker'
import { claimStart, startInProgress } from '../../services/startClaim'
import { applyAnnounced } from '../helpers/executorEvents'

describe('requestViaTraefik in strict', () => {
  it("over HTTPS with Purgatorium's own certificate, whether or not there is one in certs/; without it nothing is sent", async () => {
    const { setLoginForTests } = await import('../../services/login/index')
    const { _resetOwnCertificate } = await import('../../services/ownCertificate')
    const at = [httpCalls.length, httpsCalls.length]
    strict = true
    try {
      setLoginForTests({ call: async () => { throw new Error('down') } } as never)
      await expect(requestViaTraefik('shop-web.lvh.me', 'GET', '/')).rejects.toThrow('down')
      setLoginForTests({ call: async (op: string) => op === 'certificates.own' ? { cert: 'C', key: 'K', expires_at: new Date(Date.now() + 86_400_000).toISOString() } : null } as never)
      await requestViaTraefik('shop-web.lvh.me', 'GET', '/')
      expect([httpCalls.length, httpsCalls.length]).toEqual([at[0], at[1] + 1])
      expect(httpsCalls.at(-1)).toMatchObject({ cert: 'C', key: 'K', servername: 'shop-web.lvh.me', headers: { 'x-p9m-own': expect.any(String) } })
    } finally { strict = false; setLoginForTests(null); _resetOwnCertificate() }
  })
})

describe('movedAppHost', () => {
  beforeEach(() => { dirs = ['p9m-a', 'p9m-ab'] })

  it("an app's address under HOST_DOMAIN from before APPS_DOMAIN: the same one under the apps domain", () => {
    vi.stubEnv('HOST_DOMAIN', 'p9m.dev')
    vi.stubEnv('APPS_DOMAIN', 'p9m.app')
    try {
      expect(movedAppHost('ab-web.p9m.dev')).toBe('ab-web.p9m.app')
      expect(movedAppHost('AB-Web.P9m.dev:443')).toBe('ab-web.p9m.app')
      expect(movedAppHost('zzz-web.p9m.dev')).toBeNull()   // no such sandbox
      expect(movedAppHost('ab-web.p9m.app')).toBeNull()    // already there
      expect(movedAppHost('p9m.dev')).toBeNull()
      expect(movedAppHost('ab-web.sub.p9m.dev')).toBeNull()
    } finally { vi.unstubAllEnvs() }
  })

  it('nothing moved without an APPS_DOMAIN of its own', () => {
    expect(movedAppHost('ab-web.lvh.me')).toBeNull()
  })
})

describe('findSandboxDirByHost', () => {
  beforeEach(() => { dirs = ['p9m-a', 'p9m-ab'] })

  it('matches the longest raw-name prefix, ignoring port and case', () => {
    expect(findSandboxDirByHost('ab-inner-web-port80.lvh.me')).toBe('p9m-ab')
    expect(findSandboxDirByHost('a-portainer.lvh.me')).toBe('p9m-a')
    expect(findSandboxDirByHost('AB-Inner-Web-Port80.LVH.ME:80')).toBe('p9m-ab')
  })

  it('only accepts hosts the sandbox router would match (<raw>-<x>.<HOST_DOMAIN>)', () => {
    expect(findSandboxDirByHost('a.lvh.me')).toBeNull()              // bare raw name: no sandbox router
    expect(findSandboxDirByHost('ab-web.other-domain.com')).toBeNull() // foreign domain
    expect(findSandboxDirByHost('ab-web.sub.lvh.me')).toBeNull()      // extra label
    expect(findSandboxDirByHost('ab-.lvh.me')).toBeNull()             // empty suffix after raw-
  })

  it('a granted app name: its sandbox, even with no app known; not once the grant is gone', () => {
    grants = [{ sandbox: 'p9m-ab', grant: 'aaa-*' }]
    try {
      expect(findSandboxDirByHost('aaa-api.lvh.me')).toBe('p9m-ab')
      expect(findSandboxDirByHost('AAA-Api.lvh.me:443')).toBe('p9m-ab')
      expect(findSandboxDirByHost('aaa.lvh.me')).toBeNull()
      grants = []
      expect(findSandboxDirByHost('aaa-api.lvh.me')).toBeNull()
    } finally { grants = [] }
  })
  it('without app names (the TCP and Docker names): only the prefixed addresses', () => {
    grants = [{ sandbox: 'p9m-ab', grant: 'aaa-*' }]
    try {
      expect(findSandboxDirByHost('aaa-api.lvh.me', { appNames: false })).toBeNull()
      expect(findSandboxDirByHost('ab-web.lvh.me', { appNames: false })).toBe('p9m-ab')
    } finally { grants = [] }
  })
  it('two sandboxes covering the same name (a hand-edited file): neither', () => {
    grants = [{ sandbox: 'p9m-ab', grant: 'aaa' }, { sandbox: 'p9m-a', grant: 'aaa' }]
    try { expect(findSandboxDirByHost('aaa.lvh.me')).toBeNull() } finally { grants = [] }
  })

  it('finds new p9m- sandboxes next to legacy p9m- ones', () => {
    dirs = ['p9m-a', 'p9m-shop']
    expect(findSandboxDirByHost('shop-portainer.lvh.me')).toBe('p9m-shop')
    expect(findSandboxDirByHost('a-portainer.lvh.me')).toBe('p9m-a')
  })

  it('with APPS_DOMAIN, the hosts under it: not those under HOST_DOMAIN', () => {
    vi.stubEnv('HOST_DOMAIN', 'p9m.dev')
    vi.stubEnv('APPS_DOMAIN', 'p9m.app')
    try {
      expect(findSandboxDirByHost('ab-web.p9m.app')).toBe('p9m-ab')
      expect(findSandboxDirByHost('ab-web.p9m.dev')).toBeNull()
    } finally { vi.unstubAllEnvs() }
  })

  it('returns null for unknown hosts and dirs without a compose file', () => {
    expect(findSandboxDirByHost('zzz-web.lvh.me')).toBeNull()
    expect(findSandboxDirByHost('')).toBeNull()
    dirs = []
    expect(findSandboxDirByHost('a-web.lvh.me')).toBeNull()
  })
})

describe('wakeByHost', () => {
  beforeEach(() => {
    vi.mocked(composeUp).mockReset()
    vi.mocked(listManagedContainers).mockResolvedValue([])
  })

  it('reports not_found for hosts without a sandbox', async () => {
    dirs = []
    expect(await wakeByHost('x-web.lvh.me')).toEqual({ result: 'not_found' })
  })

  it('starts compose up once while a wake is in progress', async () => {
    dirs = ['p9m-w1']
    vi.mocked(composeUp).mockReturnValue(new Promise(() => {}))
    expect(await wakeByHost('w1-web.lvh.me')).toEqual({ result: 'started', name: 'p9m-w1', from: 'deep_sleep' })
    // The waiting page reloads every 3 s: it keeps saying where the sandbox wakes from
    expect(await wakeByHost('w1-web.lvh.me')).toEqual({ result: 'in_progress', name: 'p9m-w1', from: 'deep_sleep' })
    await vi.waitFor(() => expect(composeUp).toHaveBeenCalledTimes(1))
    expect(composeUp).toHaveBeenCalledWith('/opt/sandboxes/admin/p9m-w1/docker-compose.yml')
  })

  it('a visit in the second it falls asleep: what still runs beside it stops first, then all of it starts', async () => {
    dirs = ['p9m-falling']
    vi.mocked(composeStart).mockClear()
    vi.mocked(composeStart).mockResolvedValue(undefined)
    vi.mocked(projectContainers).mockResolvedValueOnce([{ service: 'sandbox', state: 'exited', error: '', mounts: [] }, { service: 'dns', state: 'running', error: '', mounts: [] }])
    vi.mocked(listManagedContainers).mockResolvedValue([sandboxMeta({ name: 'p9m-falling', template: 't', status: 'exited', container_id: 'x', created_at: '' })])
    await wakeByHost('falling-web.lvh.me')
    await vi.waitFor(() => expect(composeStart).toHaveBeenCalled())
    expect(composeStop).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/p9m-falling[\/]docker-compose\.yml$/))
    expect(vi.mocked(composeStop).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(composeStart).mock.invocationCallOrder[0])
  })

  it('an asleep sandbox: keeps the last prune line before starting its container', async () => {
    dirs = ['p9m-w9']
    vi.mocked(composeStart).mockResolvedValue(undefined)
    vi.mocked(listManagedContainers).mockResolvedValue([sandboxMeta({ name: 'p9m-w9', template: 't', status: 'exited', container_id: 'x', created_at: '' })])
    await wakeByHost('w9-web.lvh.me')
    await vi.waitFor(() => expect(composeStart).toHaveBeenCalled())
    expect(keepLastPrune).toHaveBeenCalledWith('p9m-w9')
    expect(vi.mocked(keepLastPrune).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(composeStart).mock.invocationCallOrder[0])
    // then, still before the start, its container made anew when SLEEP_PRUNE changed while it ran
    expect(recreateIfSleepPruneChanged).toHaveBeenCalledWith('p9m-w9', expect.stringMatching(/p9m-w9[\/]docker-compose\.yml$/))
    const recreated = vi.mocked(recreateIfSleepPruneChanged).mock.invocationCallOrder.at(-1)!
    expect(vi.mocked(keepLastPrune).mock.invocationCallOrder.at(-1)!).toBeLessThan(recreated)
    expect(recreated).toBeLessThan(vi.mocked(composeStart).mock.invocationCallOrder.at(-1)!)
  })

  it("its gateway's Envoy file from its rules before it starts; a start that cannot write it does not start", async () => {
    const { envoyBeforeStart } = await import('../../services/egress/beforeStart')
    dirs = ['p9m-we1']
    vi.mocked(composeStart).mockClear()
    vi.mocked(composeStart).mockResolvedValue(undefined)
    vi.mocked(listManagedContainers).mockResolvedValue([sandboxMeta({ name: 'p9m-we1', template: 't', status: 'exited', container_id: 'x', created_at: '' })])
    await wakeByHost('we1-web.lvh.me')
    await vi.waitFor(() => expect(composeStart).toHaveBeenCalled())
    expect(envoyBeforeStart).toHaveBeenCalledWith('p9m-we1')
    expect(vi.mocked(envoyBeforeStart).mock.invocationCallOrder.at(-1)!).toBeLessThan(vi.mocked(composeStart).mock.invocationCallOrder.at(-1)!)
    vi.mocked(composeStart).mockClear()
    vi.mocked(envoyBeforeStart).mockRejectedValueOnce(new Error('EROFS'))
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    await vi.waitFor(async () => expect((await wakeByHost('we1-web.lvh.me')).result).toBe('started'))
    await vi.waitFor(() => expect(errors).toHaveBeenCalledWith(expect.stringMatching(/starting p9m-we1 failed/), 'EROFS'))
    expect(composeStart).not.toHaveBeenCalled()
    errors.mockRestore()
  })

  it('lets the next request retry after compose up failed', async () => {
    dirs = ['p9m-w2']
    vi.mocked(composeUp).mockRejectedValueOnce(new Error('pull failed')).mockReturnValue(new Promise(() => {}))
    expect((await wakeByHost('w2-web.lvh.me')).result).toBe('started')
    await vi.waitFor(async () => expect((await wakeByHost('w2-web.lvh.me')).result).toBe('started'))
    await vi.waitFor(() => expect(composeUp).toHaveBeenCalledTimes(2))
  })

  it('opens a Sablier session through the sandbox router once compose up is done', { timeout: 10000 }, async () => {
    // Without a request through the Sablier middleware the woken sandbox has no
    // session and would never go back to sleep.
    dirs = ['p9m-w4']
    httpCalls.length = 0
    httpAnswers = [
      { status: 200, body: '<div data-p9m-waiting><p>rebuilding after a long sleep</p></div>' }, // Traefik has not picked up the router yet
      { status: 404, body: 'frps: no such proxy' }                    // passed Sablier (session opened), frps 404
    ]
    vi.mocked(composeUp).mockResolvedValue(undefined)
    await wakeByHost('w4-web.lvh.me')
    // The prime is the event worker's, from its start's event
    await vi.waitFor(async () => { await applyAnnounced('p9m-w4'); expect(httpCalls).toHaveLength(2) }, { timeout: 5000 })
    await new Promise(r => setTimeout(r, 1500))
    expect(httpCalls).toHaveLength(2) // stopped once through the sandbox router
    // fetch() cannot set Host, so this must be a raw http request with an explicit Host header
    expect(httpCalls[1].hostname).toBe('traefik')
    expect(httpCalls[1].headers).toEqual({ host: 'w4-p9m-wake.lvh.me' })
  })

  it('with HTTPS on, primes the session over HTTPS (plain HTTP is redirected before Sablier sees it)', { timeout: 10000 }, async () => {
    dirs = ['p9m-w5']
    certs = true
    httpCalls.length = 0; httpsCalls.length = 0
    vi.mocked(composeUp).mockResolvedValue(undefined)
    try {
      await wakeByHost('w5-web.lvh.me')
      await vi.waitFor(async () => { await applyAnnounced('p9m-w5'); expect(httpsCalls).toHaveLength(1) }, { timeout: 5000 })
      expect(httpsCalls[0]).toMatchObject({ hostname: 'traefik', port: 443, servername: 'w5-p9m-wake.lvh.me', rejectUnauthorized: false, headers: { host: 'w5-p9m-wake.lvh.me' } })
      expect(httpCalls).toHaveLength(0)
    } finally {
      certs = false
    }
  })

  it('treats a redirect as "not through the sandbox router yet" and retries', { timeout: 10000 }, async () => {
    dirs = ['p9m-w6']
    httpCalls.length = 0
    httpAnswers = [{ status: 301, body: '' }, { status: 404, body: 'frps: no such proxy' }]
    vi.mocked(composeUp).mockResolvedValue(undefined)
    await wakeByHost('w6-web.lvh.me')
    await vi.waitFor(async () => { await applyAnnounced('p9m-w6'); expect(httpCalls).toHaveLength(2) }, { timeout: 5000 })
  })

  it('with HTTPS on, reports a sandbox whose router predates HTTPS instead of waking it forever', async () => {
    dirs = ['p9m-w7']
    certs = true
    composeText = 'traefik.http.routers.frps-p9m-w7.entrypoints: web'
    vi.mocked(composeUp).mockClear()
    try {
      expect(await wakeByHost('w7-web.lvh.me')).toEqual({ result: 'outdated', name: 'p9m-w7' })
      expect(composeUp).not.toHaveBeenCalled()
    } finally {
      certs = false
      composeText = 'traefik.http.routers.frps-x.entrypoints: web,websecure'
    }
  })

  it('does not start containers that already exist; right after its own wake it waits for the router', async () => {
    dirs = ['p9m-w3']
    vi.mocked(composeUp).mockResolvedValue(undefined)
    expect((await wakeByHost('w3-web.lvh.me')).result).toBe('started')
    await vi.waitFor(() => expect(composeUp).toHaveBeenCalled())
    vi.mocked(listManagedContainers).mockResolvedValue([sandboxMeta({ name: 'p9m-w3', template: 't', status: 'running', container_id: 'x', created_at: '' })])
    // While the start is still under way it says where from; once it is done, the router grace answers
    await vi.waitFor(async () => expect(await wakeByHost('w3-web.lvh.me')).toEqual({ result: 'in_progress', name: 'p9m-w3' }), { timeout: 5000 })
    expect(composeUp).toHaveBeenCalledTimes(1)
  })

  it('reports no_route for existing containers it did not just wake: the request should have hit the sandbox router', async () => {
    // e.g. an https:// request to a sandbox whose router only listens on `web` — waking it would loop forever
    dirs = ['p9m-w8']
    vi.mocked(listManagedContainers).mockResolvedValue([sandboxMeta({ name: 'p9m-w8', template: 't', status: 'running', container_id: 'x', created_at: '' })])
    expect(await wakeByHost('w8-web.lvh.me')).toEqual({ result: 'no_route', name: 'p9m-w8' })
    expect(composeUp).not.toHaveBeenCalled()
  })
})

describe('wakeByHost: every wake through p9m', () => {
  const lim = { reason: 'running', title: 'Running limit reached', message: 'Running limit reached: 1 running sandbox allowed, running now: shop. Put one to sleep first.', limit: 1, running: ['p9m-shop'] }
  beforeEach(() => { refusal = null; vi.mocked(composeUp).mockReset(); vi.mocked(composeStart).mockReset() })

  it('an asleep sandbox (its router is gone while it is stopped): starts it, from asleep', async () => {
    dirs = ['p9m-zz']
    vi.mocked(listManagedContainers).mockResolvedValue([sandboxMeta({ name: 'p9m-zz', owner: 'u@x', template: 't', status: 'exited', container_id: 'x', created_at: '' })] as never)
    vi.mocked(composeStart).mockReturnValue(new Promise(() => {}))
    expect(await wakeByHost('zz-web.lvh.me')).toEqual({ result: 'started', name: 'p9m-zz', from: 'asleep' })
    await vi.waitFor(() => expect(composeStart).toHaveBeenCalledWith('/opt/sandboxes/admin/p9m-zz/docker-compose.yml'))
    expect(composeUp).not.toHaveBeenCalled()
  })

  it('at the limit: the refusal, nothing started', async () => {
    const { reserveWake } = await import('../../services/quota')
    dirs = ['p9m-lim']
    composeText = 'traefik.http.routers.frps-x.entrypoints: web,websecure\n      p9m.owner: "u@x"'
    vi.mocked(listManagedContainers).mockResolvedValue([])
    refusal = lim
    expect(await wakeByHost('lim-web.lvh.me')).toEqual({ result: 'limit', name: 'p9m-lim', refusal: lim })
    expect(reserveWake).toHaveBeenLastCalledWith('u@x', 'p9m-lim', 'deep_sleep')
    expect(composeUp).not.toHaveBeenCalled()
    composeText = 'traefik.http.routers.frps-x.entrypoints: web,websecure'
  })

  it('Docker refused to start it (a file it mounts is gone): tried once, then the visit is told, until it was started', async () => {
    const { announceStarted } = await import('../../services/executor/events')
    dirs = ['p9m-gone']
    vi.mocked(listManagedContainers).mockResolvedValue([sandboxMeta({ name: 'p9m-gone', owner: 'u@x', template: 't', status: 'exited', container_id: 'x', created_at: '' })] as never)
    const words = 'Error response from daemon: cannot access path /var/lib/docker/volumes/p9m_sandboxes/_data/admin/p9m-gone/inner: lstat /var/lib/docker/volumes/p9m_sandboxes/_data/admin: no such file or directory'
    vi.mocked(composeStart).mockRejectedValue(Object.assign(new Error('a file of the sandbox is not there: inner', { cause: { stderr: words } }), { stderr: '' }))
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await wakeByHost('gone-web.lvh.me')).result).toBe('started')
    await vi.waitFor(async () => expect(await wakeByHost('gone-web.lvh.me')).toEqual({ result: 'refused', name: 'p9m-gone' }))
    expect(composeStart).toHaveBeenCalledTimes(1)
    expect(startInProgress('p9m-gone')).toBe(false)
    // The session watch and a TCP connection do not try it again either; its owner's Start does
    const { sandboxOps } = await import('../../services/executor/sandboxOps')
    await expect(sandboxOps.startSandbox('p9m-gone', { unlessUnderWay: true })).rejects.toThrow(/refused its last start/)
    expect(startInProgress('p9m-gone')).toBe(false)
    expect(composeStart).toHaveBeenCalledTimes(1)
    announceStarted('p9m-gone', '/opt/sandboxes/admin/p9m-gone')
    vi.mocked(composeStart).mockReturnValue(new Promise(() => {}))
    expect((await wakeByHost('gone-web.lvh.me')).result).toBe('started')
    errors.mockRestore()
  })

  it("the gateway's image is not to be had: tried once, then the visit is told; it wakes by itself once the image is there", async () => {
    const { envoyBeforeStart } = await import('../../services/egress/beforeStart')
    const { gatewayImageHere, ensureGatewayImage } = await import('../../services/egress/gatewayImage')
    const { NoGatewayImage } = await import('../../services/egress/noImage')
    const { sandboxOps } = await import('../../services/executor/sandboxOps')
    dirs = ['p9m-img']
    vi.mocked(listManagedContainers).mockResolvedValue([])
    vi.mocked(envoyBeforeStart).mockClear().mockRejectedValueOnce(new NoGatewayImage('p9m-img', 'ghcr.io: 503'))
    vi.mocked(composeUp).mockClear()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await wakeByHost('img-web.lvh.me')).result).toBe('started')
    await vi.waitFor(async () => expect(await wakeByHost('img-web.lvh.me')).toEqual({ result: 'no_image', name: 'p9m-img' }))
    for (let i = 0; i < 5; i++) expect((await wakeByHost('img-web.lvh.me')).result).toBe('no_image')
    expect(envoyBeforeStart).toHaveBeenCalledTimes(1)
    expect(composeUp).not.toHaveBeenCalled()
    expect(startInProgress('p9m-img')).toBe(false)
    // One line, with the reason and what to do; a TCP connection is told the same
    expect(errors.mock.calls.map(c => c.join(' ')).filter(l => l.includes('p9m-img'))).toEqual([expect.stringMatching(/its egress gateway needs the image .*503.*docker pull/)])
    await expect(sandboxOps.startSandbox('p9m-img', { unlessUnderWay: true })).rejects.toBeInstanceOf(NoGatewayImage)
    expect(startInProgress('p9m-img')).toBe(false)
    // Nobody waits for the pull while visits come: a slow line has the time a start of Purgatorium gives it, not a start's
    const now = Date.now(), clock = vi.spyOn(Date, 'now').mockReturnValue(now + 60_000)
    expect((await wakeByHost('img-web.lvh.me')).result).toBe('no_image')
    expect(vi.mocked(ensureGatewayImage).mock.calls).toEqual([[]])
    vi.mocked(ensureGatewayImage).mockClear()
    clock.mockReturnValue(now + 120_000)
    vi.mocked(gatewayImageHere).mockResolvedValue(true)
    await vi.waitFor(async () => expect((await wakeByHost('img-web.lvh.me')).result).toBe('started'), { timeout: 4000, interval: 200 })
    expect(ensureGatewayImage).not.toHaveBeenCalled()
    clock.mockRestore(); errors.mockRestore()
  })

  it('a sandbox started from the panel a moment ago: waits for its router (in_progress), not no_route', async () => {
    const { markWoken } = await import('../../services/executor/busy')
    dirs = ['p9m-pn']
    vi.mocked(listManagedContainers).mockResolvedValue([sandboxMeta({ name: 'p9m-pn', owner: 'u@x', template: 't', status: 'running', container_id: 'x', created_at: '' })] as never)
    markWoken('p9m-pn')
    expect(await wakeByHost('pn-web.lvh.me')).toEqual({ result: 'in_progress', name: 'p9m-pn' })
  })
})

// For the audit log (sandbox.wake): how the start ended, told once, without changing what the visitor gets or when
describe('wakeByHost: onStart', () => {
  beforeEach(() => { refusal = null; vi.mocked(composeUp).mockReset(); vi.mocked(listManagedContainers).mockResolvedValue([]) })

  it('true once the containers are started, before the session opens; not for the requests meanwhile', async () => {
    dirs = ['p9m-os1']
    let up!: () => void
    vi.mocked(composeUp).mockReturnValue(new Promise<void>(r => { up = r }))
    const first = vi.fn(), later = vi.fn()
    expect(await wakeByHost('os1-web.lvh.me', { onStart: first })).toEqual({ result: 'started', name: 'p9m-os1', from: 'deep_sleep' })
    expect((await wakeByHost('os1-web.lvh.me', { onStart: later })).result).toBe('in_progress')
    expect(first).not.toHaveBeenCalled()
    up()
    await vi.waitFor(() => expect(first).toHaveBeenCalledWith(true, 'p9m-os1', 'deep_sleep'))
    expect(first).toHaveBeenCalledTimes(1)
    expect(later).not.toHaveBeenCalled()
  })

  it('false when the start failed; at the limit: never', async () => {
    dirs = ['p9m-os2']
    vi.mocked(composeUp).mockRejectedValueOnce(new Error('pull failed'))
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const failed = vi.fn()
    await wakeByHost('os2-web.lvh.me', { onStart: failed })
    await vi.waitFor(() => expect(failed).toHaveBeenCalledWith(false, 'p9m-os2', 'deep_sleep'))
    refusal = { reason: 'running', title: 't', message: 'm', limit: 1, running: [] }
    const limited = vi.fn()
    expect((await wakeByHost('os2-web.lvh.me', { onStart: limited })).result).toBe('limit')
    await new Promise(r => setTimeout(r, 10))
    expect(limited).not.toHaveBeenCalled()
    errors.mockRestore()
  })

  it('requests arriving together: one starts it (one onStart), the others get the wake under way', async () => {
    dirs = ['p9m-os4']
    vi.mocked(composeUp).mockReturnValue(new Promise(() => {}))
    const onStart = vi.fn()
    const all = await Promise.all(Array.from({ length: 5 }, () => wakeByHost('os4-web.lvh.me', { onStart })))
    expect(all.map(r => r.result).sort()).toEqual(['in_progress', 'in_progress', 'in_progress', 'in_progress', 'started'])
    await vi.waitFor(() => expect(composeUp).toHaveBeenCalledTimes(1))
  })

  it('a start another path began (Wake in the panel, a TCP connection, the session watch): the wake under way, nothing started', async () => {
    dirs = ['p9m-os5']
    vi.mocked(composeUp).mockReturnValue(new Promise(() => {}))
    const claim = claimStart('p9m-os5')!
    const onStart = vi.fn()
    expect((await wakeByHost('os5-web.lvh.me', { onStart })).result).toBe('in_progress')
    expect(composeUp).not.toHaveBeenCalled()
    claim.release()
    expect((await wakeByHost('os5-web.lvh.me', { onStart })).result).toBe('started')
  })

  it('at the limit, or running: the claim is let go at once', async () => {
    dirs = ['p9m-os6']
    refusal = { reason: 'running', title: 't', message: 'm', limit: 1, running: [] }
    expect((await wakeByHost('os6-web.lvh.me')).result).toBe('limit')
    expect(startInProgress('p9m-os6')).toBe(false)
    expect((await wakeByHost('os6-web.lvh.me')).result).toBe('limit')
    refusal = null
    vi.mocked(listManagedContainers).mockResolvedValue([sandboxMeta({ name: 'p9m-os6', template: 't', status: 'running', container_id: 'x', created_at: '' })])
    expect((await wakeByHost('os6-web.lvh.me')).result).toBe('no_route')
    expect(startInProgress('p9m-os6')).toBe(false)
    vi.mocked(listManagedContainers).mockRejectedValueOnce(new Error('docker down'))
    await expect(wakeByHost('os6-web.lvh.me')).rejects.toThrow('docker down')
    expect(startInProgress('p9m-os6')).toBe(false)
  })

  it('an onStart that throws changes nothing for the wake', async () => {
    dirs = ['p9m-os3']
    vi.mocked(composeUp).mockResolvedValue(undefined)
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const onStart = vi.fn(() => { throw new Error('audit down') })
    expect((await wakeByHost('os3-web.lvh.me', { onStart })).result).toBe('started')
    await vi.waitFor(() => expect(onStart).toHaveBeenCalled())
    await new Promise(r => setTimeout(r, 10))
    expect(errors.mock.calls.some(c => String(c[0]).includes('starting p9m-os3 failed'))).toBe(false)
    errors.mockRestore()
  })
})

// A request to a sandbox's address while it is being created (its directory exists, its containers not yet)
// read as deep sleep and started a second compose up next to the create's
describe('a sandbox being created', () => {
  it('is not woken: its address waits (in_progress), and the TCP gateway sees a wake under way', async () => {
    const { markCreating, creatingDone } = await import('../../services/executor/busy')
    const { wakeInProgress } = await import('../../services/wake')
    dirs = ['p9m-cr']
    vi.mocked(listManagedContainers).mockResolvedValue([])
    vi.mocked(composeUp).mockReset(); vi.mocked(composeStart).mockReset()
    markCreating('p9m-cr')
    try {
      expect(await wakeByHost('cr-web.lvh.me')).toMatchObject({ result: 'in_progress', name: 'p9m-cr' })
      expect(await wakeInProgress('p9m-cr')).toBe(true)
      expect(composeUp).not.toHaveBeenCalled()
      expect(composeStart).not.toHaveBeenCalled()
    } finally { creatingDone('p9m-cr') }
    expect(await wakeInProgress('p9m-cr')).toBe(false)
  })
})

describe("p9m's own session probe never wakes a sandbox", () => {
  it('<raw>-p9m-wake.<domain> of a stopped sandbox: in progress, nothing started', async () => {
    const { reserveWake } = await import('../../services/quota')
    vi.mocked(reserveWake).mockClear()
    dirs = ['p9m-pw']
    vi.mocked(listManagedContainers).mockResolvedValue([sandboxMeta({ name: 'p9m-pw', owner: 'u@x', template: 't', status: 'exited', container_id: 'x', created_at: '' })] as never)
    vi.mocked(composeStart).mockReset(); vi.mocked(composeUp).mockReset()
    expect(await wakeByHost('pw-p9m-wake.lvh.me')).toEqual({ result: 'in_progress', name: 'p9m-pw' })
    expect(composeStart).not.toHaveBeenCalled()
    expect(reserveWake).not.toHaveBeenCalled()
  })
})

// After a start p9m opens the sandbox's Sablier session for up to 2.5 min. A request that reaches its router after the
// sandbox was stopped makes Sablier start it again: a stop must end that.
describe('wakeByHost and a delete', () => {
  it('a sandbox being deleted is not woken: its address is not found', async () => {
    dirs = ['p9m-a']
    vi.mocked(listManagedContainers).mockResolvedValue([])
    vi.mocked(composeUp).mockClear()
    let finish!: (archive: string) => void
    const deleted = removeOnce('p9m-a', () => new Promise(r => { finish = r }))
    expect(await wakeByHost('a-web.lvh.me')).toEqual({ result: 'not_found' })
    expect(composeUp).not.toHaveBeenCalled()
    finish('')
    await deleted
  })
})

describe('primeSablierSession and a stop', () => {
  const waiting = () => Array.from({ length: 30 }, () => ({ status: 200, body: '<main data-p9m-waiting>' }))

  it('gives up once the sandbox is stopped, and sends nothing after the stop', { timeout: 10000 }, async () => {
    httpCalls.length = 0
    httpAnswers = waiting() // its router is not there yet
    const primed = primeSablierSession('p9m-st1', 30, 50)
    await vi.waitFor(() => expect(httpCalls.length).toBeGreaterThanOrEqual(2))
    await cancelSablierPrime('p9m-st1')
    const sent = httpCalls.length
    expect(await primed).toBe(false)
    await new Promise(r => setTimeout(r, 200))
    expect(httpCalls).toHaveLength(sent)
    httpAnswers = []
  })

  it('waits for the request in flight, so none reaches the router once the stop goes on', { timeout: 10000 }, async () => {
    httpCalls.length = 0
    httpAnswers = waiting()
    httpAnswered = 0
    const primed = primeSablierSession('p9m-st2', 30, 0)
    await vi.waitFor(() => expect(httpCalls.length).toBeGreaterThanOrEqual(1))
    await cancelSablierPrime('p9m-st2')
    expect(httpAnswered).toBe(httpCalls.length) // every request sent has its answer
    expect(await primed).toBe(false)
    httpAnswers = []
  })

  it('a probe that begins while the stop goes on sends nothing', { timeout: 10000 }, async () => {
    await cancelSablierPrime('p9m-st4')
    httpCalls.length = 0
    httpAnswers = [] // its router still there: a request would open a session, and Sablier would start it again
    expect(await primeSablierSession('p9m-st4', 3, 10)).toBe(false)
    expect(httpCalls).toHaveLength(0)
    sablierStopDone('p9m-st4')
  })

  it('a stop of the whole server: the probes of every sandbox end before it, and none begins until it is over', { timeout: 10000 }, async () => {
    httpCalls.length = 0; httpAnswers = waiting(); httpAnswered = 0
    const primed = primeSablierSession('p9m-st5', 30, 50)
    await vi.waitFor(() => expect(httpCalls.length).toBeGreaterThanOrEqual(1))
    let sent = 0
    await expect(withoutAnyProbe(async () => {
      sent = httpCalls.length
      expect(httpAnswered).toBe(sent)
      expect(sablierStopping('p9m-st6')).toBe(true)
      expect(await primeSablierSession('p9m-st6', 3, 10)).toBe(false)
      throw new Error('the pause failed')
    })).rejects.toThrow('the pause failed')
    expect(await primed).toBe(false)
    expect(httpCalls).toHaveLength(sent)
    expect(sablierStopping('p9m-st6')).toBe(false)
    httpAnswers = []
    expect(await primeSablierSession('p9m-st6', 3, 10)).toBe(true)
  })

  it('a start after the stop opens the session again', { timeout: 10000 }, async () => {
    await cancelSablierPrime('p9m-st3')
    sablierStopDone('p9m-st3')
    httpAnswers = [] // frps answers 404: through the sandbox router
    expect(await primeSablierSession('p9m-st3', 3, 10)).toBe(true)
  })
})
