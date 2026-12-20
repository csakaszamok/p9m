import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.stubEnv('SESSION_SECRET', 'test-secret')
vi.stubEnv('ADMIN_TOKEN', 'admin-secret')

const sandboxes = [
  { name: 'p9m-a1', owner: 'alice@example.com', status: 'running', template: 't', container_id: '1', created_at: '', tunnel_urls: [], ssh: true },
  { name: 'p9m-a2', owner: 'alice@example.com', status: 'running', template: 't', container_id: '3', created_at: '', tunnel_urls: [] },
  { name: 'p9m-b1', owner: 'bob@example.com', status: 'running', template: 't', container_id: '2', created_at: '', tunnel_urls: [] }
]

vi.mock('../../../services/sandbox', () => ({
  sandboxService: {
    // As the service: only the sandboxes `only` lets through
    listSandboxes: vi.fn(async (_caller: unknown, only: (s: typeof sandboxes[number]) => boolean = () => true) => sandboxes.filter(only)),
    getSandbox: vi.fn(async (_caller: unknown, name: string) => {
      const s = sandboxes.find(x => x.name === name)
      if (!s) throw new Error(`Sandbox not found: ${name}`)
      return { ...s, ca_cert: '', client_cert: '', client_key: '', extras: {} }
    }),
    refreshStatus: vi.fn(async (name: string) => ({ name })),
    stopSandbox: vi.fn(async () => {}),
    startSandbox: vi.fn(async () => {}),
    restartSandbox: vi.fn(async () => {}),
    deepSleep: vi.fn(async () => {}),
    archiveSandbox: vi.fn(async () => '/opt/archive/x')
  }
}))
vi.mock('../../../services/resourceSettings', () => ({ limitsOf: vi.fn(() => ({ cpus: 2, memory: 4 * 1024 ** 3 })) }))
vi.mock('../../../services/usageSampler', () => ({ usageOf: vi.fn(() => ({ cpu: 0.5, memory: 1024, memory_limit: 4096 })) }))
vi.mock('../../../services/sandboxSsh', () => ({ sshKeyCount: vi.fn(() => 2), hasGeneratedKey: vi.fn(() => true), sshHostKeys: vi.fn(() => ['ssh-ed25519 AAAA']) }))
vi.mock('../../../services/tcpNames', () => ({
  publicTcpPorts: vi.fn(async (name: string) => [{ host: `${name}-db-port5432-tcp.lvh.me`, port: 15432, privatePort: 5432, user: 'app' }])
}))
vi.mock('../../../services/composeView', () => ({
  starterStack: vi.fn((name: string) => `services: # ${name}\n  portainer: {}`)
}))
vi.mock('../../../services/tokens', () => ({
  resolveToken: vi.fn((t: string) =>
    // A user works with a token: a user's sign-in reaches no API
    t === 'p9m_alice' ? { owner: 'alice@example.com', sandbox: null }
    : t === 'p9m_a1' ? { owner: 'alice@example.com', sandbox: 'p9m-a1' }
    // alice's token for a name that is now bob's (her sandbox was deleted, bob took the name)
    : t === 'p9m_b1' ? { owner: 'alice@example.com', sandbox: 'p9m-b1' }
    : null)
}))
vi.mock('../../../services/sleepTimes', () => ({
  sleepTimes: vi.fn(async () => ({ stops_at: '2026-09-27T13:30:00.000Z', deep_sleep_at: null, deep_sleep_after: '7d' })),
  sleepTimesMany: vi.fn(async (names: string[]) => new Map(names.map(n => [n, { stops_at: null, deep_sleep_at: `${n}-deep`, deep_sleep_after: '7d' }])))
}))

const { sandboxService } = await import('../../../services/sandbox')
const list = (await import('../../../routes/sandboxes/GET')).default
const get = (await import('../../../routes/sandboxes/[name]/GET')).default
const del = (await import('../../../routes/sandboxes/[name]/DELETE')).default
const stop = (await import('../../../routes/sandboxes/[name]/stop/POST')).default
const start = (await import('../../../routes/sandboxes/[name]/start/POST')).default
const restart = (await import('../../../routes/sandboxes/[name]/restart/POST')).default
const deepSleep = (await import('../../../routes/sandboxes/[name]/deep-sleep/POST')).default
const compose = (await import('../../../routes/sandboxes/[name]/compose/GET')).default

const alice = { authorization: 'Bearer p9m_alice', host: 'p9m.lvh.me' }
const r = (path: string, method = 'GET', headers: Record<string, string> = alice) =>
  new Request(`http://p9m.lvh.me${path}`, { method, headers })

describe('sandbox ownership', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it('lists only the caller’s sandboxes; the admin sees all', async () => {
    expect((await (await list(r('/sandboxes'))).json()).map((s: { name: string }) => s.name)).toEqual(['p9m-a1', 'p9m-a2'])
    const all = await list(r('/sandboxes', 'GET', { authorization: 'Bearer admin-secret' }))
    expect((await all.json()).length).toBe(3)
  })

  it('adds sleep times to each listed row, asking only about the caller’s own sandboxes', async () => {
    const { sleepTimesMany } = await import('../../../services/sleepTimes')
    vi.mocked(sleepTimesMany).mockClear()
    const rows = await (await list(r('/sandboxes'))).json()
    expect(rows).toEqual([
      expect.objectContaining({ name: 'p9m-a1', stops_at: null, deep_sleep_at: 'p9m-a1-deep', deep_sleep_after: '7d', idle_timeout: null }),
      expect.objectContaining({ name: 'p9m-a2' }),
    ])
    expect(sleepTimesMany).toHaveBeenCalledWith(['p9m-a1', 'p9m-a2'])
  })

  it('answers 404 for someone else’s sandbox on every route, without acting', async () => {
    expect((await get(r('/sandboxes/p9m-b1'))).status).toBe(404)
    expect((await del(r('/sandboxes/p9m-b1', 'DELETE'))).status).toBe(404)
    expect((await stop(r('/sandboxes/p9m-b1/stop', 'POST'))).status).toBe(404)
    expect((await start(r('/sandboxes/p9m-b1/start', 'POST'))).status).toBe(404)
    expect((await restart(r('/sandboxes/p9m-b1/restart', 'POST'))).status).toBe(404)
    expect(sandboxService.archiveSandbox).not.toHaveBeenCalled()
    expect(sandboxService.stopSandbox).not.toHaveBeenCalled()
  })

  it('includes the sleep countdown in the owner’s sandbox details, and asks nothing for a foreign one', async () => {
    const { sleepTimes } = await import('../../../services/sleepTimes')
    const body = await (await get(r('/sandboxes/p9m-a1'))).json()
    expect(body).toMatchObject({ name: 'p9m-a1', stops_at: '2026-09-27T13:30:00.000Z', deep_sleep_at: null, deep_sleep_after: '7d' })
    vi.mocked(sleepTimes).mockClear()
    expect((await get(r('/sandboxes/p9m-b1'))).status).toBe(404)
    expect(sleepTimes).not.toHaveBeenCalled()
  })

  it("links the owner's own pages: its lock and its outgoing traffic, on the users' address", async () => {
    const body = await (await get(r('/sandboxes/p9m-a1'))).json()
    expect(body.lock_page).toMatch(/\/sandboxes\/p9m-a1\/lock-page$/)
    expect(body.egress_page).toBe(body.lock_page.replace(/lock-page$/, 'egress-page'))
  })
  it('lists the TLS TCP addresses of a running sandbox', async () => {
    const body = await (await get(r('/sandboxes/p9m-a1'))).json()
    expect(body.tcp_urls).toEqual(['p9m-a1-db-port5432-tcp.lvh.me:443'])
    expect(body.tcp_addresses).toEqual([{ address: 'p9m-a1-db-port5432-tcp.lvh.me:443', port: 5432, user: 'app' }])
    expect(body.limits).toEqual({ cpus: 2, memory: 4 * 1024 ** 3 })
    expect(body.usage).toEqual({ cpu: 0.5, memory: 1024, memory_limit: 4096 })
  })

  it('gives the SSH address of a sandbox created with SSH, and null for one created before', async () => {
    const body = await (await get(r('/sandboxes/p9m-a1'))).json()
    expect(body.ssh).toEqual({ address: 'a1-shell-tcp.lvh.me:443', user: 'root', keys: 2, generated_key: true, host_keys: ['ssh-ed25519 AAAA'] })
    expect((await (await get(r('/sandboxes/p9m-a2'))).json()).ssh).toBeNull()
  })

  // The rest is in backups.test.ts
  it('the record\'s backup field: only while backups are on on the server', async () => {
    expect(await (await get(r('/sandboxes/p9m-a1'))).json()).not.toHaveProperty('backup')
    vi.stubEnv('BACKUP_REPOSITORY', '/srv/backups')
    vi.stubEnv('BACKUP_PASSWORD', 'p')
    try { expect((await (await get(r('/sandboxes/p9m-a1'))).json()).backup).toEqual({ enabled: false, last_success: null, problem: null, note: null }) } finally {
      vi.stubEnv('BACKUP_REPOSITORY', '')
      vi.stubEnv('BACKUP_PASSWORD', '')
    }
  })

  it('lets the owner act on their own sandbox', async () => {
    expect((await stop(r('/sandboxes/p9m-a1/stop', 'POST'))).status).toBe(200)
    expect(sandboxService.stopSandbox).toHaveBeenCalledWith(expect.objectContaining({ sub: 'alice@example.com' }), 'p9m-a1')
  })

  it('401s anonymous callers', async () => {
    expect((await list(r('/sandboxes', 'GET', {}))).status).toBe(401)
    expect((await get(r('/sandboxes/p9m-a1', 'GET', {}))).status).toBe(401)
  })
})

describe('sandbox-scoped token', () => {
  beforeEach(() => { vi.clearAllMocks() })
  const a1 = { authorization: 'Bearer p9m_a1', host: 'p9m.lvh.me' }

  it('lists and opens only its own sandbox, even though the owner has more', async () => {
    expect((await (await list(r('/sandboxes', 'GET', a1))).json()).map((s: { name: string }) => s.name)).toEqual(['p9m-a1'])
    expect((await get(r('/sandboxes/p9m-a1', 'GET', a1))).status).toBe(200)
    expect((await get(r('/sandboxes/p9m-a2', 'GET', a1))).status).toBe(404)
    expect((await stop(r('/sandboxes/p9m-a2/stop', 'POST', a1))).status).toBe(404)
    expect(sandboxService.stopSandbox).not.toHaveBeenCalled()
  })

  it('can start, stop and restart its sandbox but not delete it', async () => {
    expect((await stop(r('/sandboxes/p9m-a1/stop', 'POST', a1))).status).toBe(200)
    expect((await start(r('/sandboxes/p9m-a1/start', 'POST', a1))).status).toBe(200)
    expect((await restart(r('/sandboxes/p9m-a1/restart', 'POST', a1))).status).toBe(200)
    expect((await del(r('/sandboxes/p9m-a1', 'DELETE', a1))).status).toBe(403)
    expect(sandboxService.archiveSandbox).not.toHaveBeenCalled()
  })

  it('does not reach another user’s sandbox that took the same name', async () => {
    const b1 = { authorization: 'Bearer p9m_b1', host: 'p9m.lvh.me' }
    expect((await get(r('/sandboxes/p9m-b1', 'GET', b1))).status).toBe(404)
    expect(await (await list(r('/sandboxes', 'GET', b1))).json()).toEqual([])
  })
})

describe('POST /sandboxes/:name/deep-sleep', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it('puts the owner’s sandbox into deep sleep', async () => {
    const res = await deepSleep(r('/sandboxes/p9m-a1/deep-sleep', 'POST'))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: 'deep_sleep', name: 'p9m-a1' })
    expect(sandboxService.deepSleep).toHaveBeenCalledWith(expect.objectContaining({ sub: 'alice@example.com' }), 'p9m-a1')
  })

  it('404s someone else’s sandbox without acting, and 401s anonymous callers', async () => {
    expect((await deepSleep(r('/sandboxes/p9m-b1/deep-sleep', 'POST'))).status).toBe(404)
    expect((await deepSleep(r('/sandboxes/p9m-a1/deep-sleep', 'POST', {}))).status).toBe(401)
    expect(sandboxService.deepSleep).not.toHaveBeenCalled()
  })

  it('a token limited to the sandbox may do it', async () => {
    const a1 = { authorization: 'Bearer p9m_a1', host: 'p9m.lvh.me' }
    expect((await deepSleep(r('/sandboxes/p9m-a1/deep-sleep', 'POST', a1))).status).toBe(200)
    expect((await deepSleep(r('/sandboxes/p9m-a2/deep-sleep', 'POST', a1))).status).toBe(404)
  })
})

describe('GET /sandboxes/:name/compose', () => {
  it('gives the owner the starter stack deployed into the sandbox, and nothing of the sandbox’s own compose file', async () => {
    const res = await compose(r('/sandboxes/p9m-a1/compose'))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ starter: 'services: # p9m-a1\n  portainer: {}' })
  })

  it('404s someone else’s sandbox and 401s anonymous callers', async () => {
    expect((await compose(r('/sandboxes/p9m-b1/compose'))).status).toBe(404)
    expect((await compose(r('/sandboxes/p9m-a1/compose', 'GET', {}))).status).toBe(401)
  })

  it('a token limited to the sandbox may read it, but not another sandbox’s', async () => {
    const a1 = { authorization: 'Bearer p9m_a1', host: 'p9m.lvh.me' }
    expect((await compose(r('/sandboxes/p9m-a1/compose', 'GET', a1))).status).toBe(200)
    expect((await compose(r('/sandboxes/p9m-a2/compose', 'GET', a1))).status).toBe(404)
  })
})
