import { describe, it, expect, vi } from 'vitest'

vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
vi.mock('../../../services/sandbox', () => ({
  sandboxService: {
    getSandbox: vi.fn(async (_caller: unknown, n: string) => ({
      name: n, owner: 'admin', status: n === 'p9m-up' ? 'running' : 'exited', template: 't', created_at: '', extras: {},
      tunnel_urls: n === 'p9m-up' ? ['up-inner-web-port8080.lvh.me'] : ['down-inner-web-port8080.lvh.me'],
      ...(n === 'p9m-up' ? {} : { app_services: { 'down-inner-web-port8080.lvh.me': 'web' } }),
    })),
  },
}))
vi.mock('../../../services/sleepTimes', () => ({ sleepTimes: vi.fn(async () => ({})) }))
vi.mock('../../../services/sleepSettings', () => ({ sleepSettingsOf: vi.fn(() => ({})) }))
vi.mock('../../../services/tcpNames', () => ({
  // The claude-code container (p9m.hidden): routed, but no row in the console
  publicTcpPorts: vi.fn(async () => [{ host: 'up-db-tcp.lvh.me', port: 5432, privatePort: 5432 }, { host: 'up-claude-tcp.lvh.me', port: 22122, privatePort: 22, hidden: true }]),
  rememberedTcpPorts: vi.fn((n: string) => n === 'p9m-down' ? [{ host: 'down-db-tcp.lvh.me', port: 5432, privatePort: 5432, user: 'postgres' }, { host: 'down-claude-tcp.lvh.me', port: 22122, privatePort: 22, hidden: true }] : null),
}))
vi.mock('../../../services/sandboxSsh', () => ({ sshKeyCount: vi.fn(() => 0), hasGeneratedKey: vi.fn(() => false), sshHostKeys: vi.fn(() => []) }))
vi.mock('../../../services/resourceSettings', () => ({ limitsOf: vi.fn(() => null) }))
vi.mock('../../../services/usageSampler', () => ({ usageOf: vi.fn(() => null) }))
vi.mock('../../../services/diskUsage', () => ({ diskOf: vi.fn(() => null) }))
vi.mock('../../../services/appLinks', () => ({
  appLinksForView: vi.fn(async () => ({ links: [{ url: 'up-inner-web-port8080.lvh.me', port: 8080, service: 'web' }], stale: false })),
  // What it had when it last ran: its p9m.access
  rememberedApps: vi.fn((n: string) => n === 'p9m-down' ? [{ url: 'down-inner-web-port8080.lvh.me', port: 8080, service: 'web', project: 'inner', access: 'owner' }] : null),
}))
vi.mock('../../../services/appProbe', async () => ({
  allowFields: (await vi.importActual<typeof import('../../../services/appProbe')>('../../../services/appProbe')).allowFields,
  appStatuses: vi.fn(async (_n: string, links: Array<{ url: string; port: number }>) => links.map(l => ({ ...l, answers: false }))),
}))
vi.mock('../../../services/appNames', async orig => ({ ...(await orig<typeof import('../../../services/appNames')>()), readGrants: vi.fn((n: string) => n === 'p9m-up' ? ['shop', 'shop-*'] : []) }))
vi.mock('../../../services/hub/list', () => ({
  // A running sandbox is read live (refreshHub), so the marker is right without anyone opening the Hub
  refreshHub: vi.fn(async (n: string) => n === 'p9m-up'
    ? { apps: [{ id: 'up-inner-web-port8080.lvh.me', url: 'http://up-inner-web-port8080.lvh.me', title: 'Web', description: '', service: 'web', updated_at: '' }], unlinked: ['worker'] }
    : null),
  rememberedHub: vi.fn((n: string) => n === 'p9m-up' ? null : n === 'p9m-up-never'
    ? { apps: [{ id: 'up-inner-web-port8080.lvh.me', url: 'http://up-inner-web-port8080.lvh.me', title: 'Web', description: '', service: 'web', updated_at: '' }], unlinked: ['worker'] }
    : null),
}))
vi.mock('../../../services/lastRunning', () => ({
  lastRunningOf: vi.fn(async (_n: string, status: string) => status === 'running' ? { at: null, estimated: false } : { at: '2026-09-01T08:00:00.000Z', estimated: true }),
}))
vi.mock('../../../services/hostMounts', () => ({
  mountsOf: vi.fn((n: string) => n === 'p9m-up' ? [{ host: '/srv/shared', target: '/mnt/shared', readonly: true }] : []),
  hostMountRoots: vi.fn(() => ['/srv/shared']),
}))
vi.mock('../../../services/claudeCode', () => ({
  claudeCodeInfo: vi.fn((n: string) => n === 'p9m-up' ? { address: 'up-claude-tcp.lvh.me:443', user: 'agent', host_keys: ['ssh-ed25519 AAAA'] } : null),
}))
vi.mock('../../../services/capabilities', async orig => ({ ...(await orig<typeof import('../../../services/capabilities')>()), hasDocker: vi.fn((n: string) => n !== 'p9m-vm') }))
vi.mock('../../../services/claudeLogin', () => ({
  claudeLoginOf: vi.fn((n: string) => n === 'p9m-down' || n === 'p9m-up' ? { stored: true, checked_at: '2026-12-17T10:00:00.000Z' } : null),
}))
// A check that never ends: the record does not wait for it
vi.mock('../../../services/executor/claudeLogin', () => ({ refreshClaudeLogin: vi.fn(() => new Promise(() => {})) }))
vi.mock('../../../services/sandboxFs', async orig => ({ ...(await orig<object>()), readSandboxFileIfAny: (_dir: string, f: string) => ({ 'certs/client/ca.pem': 'CA PEM', 'certs/client/cert.pem': 'CERT PEM', 'certs/client/key.pem': 'KEY PEM' })[f] ?? null }))
let ca: string | null = null
vi.mock('../../../services/consoleTls', async orig => ({ ...(await orig<object>()), strictCa: () => ca }))
const { appStatuses } = await import('../../../services/appProbe')
const { refreshClaudeLogin } = await import('../../../services/executor/claudeLogin')
const { sandboxService } = await import('../../../services/sandbox')
const { default: get } = await import('../../../routes/sandboxes/[name]/GET')
const req = (n: string) => new Request(`http://localhost/sandboxes/${n}`, { headers: { Authorization: 'Bearer admin-secret' } })

describe('GET /sandboxes/:name apps', () => {
  it('a running sandbox: each link with whether its app answers', async () => {
    const body = await (await get(req('p9m-up'))).json()
    expect(body.apps).toEqual([{ url: 'up-inner-web-port8080.lvh.me', port: 8080, service: 'web', answers: false }])
    expect(body.tunnel_urls).toEqual(['up-inner-web-port8080.lvh.me'])
  })

  it('a sandbox that is not running: links unmeasured, and nothing is probed', async () => {
    vi.mocked(appStatuses).mockClear()
    const body = await (await get(req('p9m-down'))).json()
    expect(body.apps).toEqual([{ url: 'down-inner-web-port8080.lvh.me', port: null, service: 'web', answers: null, project: 'inner', access: 'owner' }])
    expect(body).not.toHaveProperty('app_services')
    expect(appStatuses).not.toHaveBeenCalled()
  })

  // A connection wakes it, so its TCP addresses are shown asleep too: those it had when it last ran
  it('a sandbox that is not running: the TCP addresses it had when it last ran', async () => {
    const body = await (await get(req('p9m-down'))).json()
    expect(body.tcp_addresses).toEqual([{ address: 'down-db-tcp.lvh.me:443', port: 5432, user: 'postgres' }])
    expect(body.tcp_urls).toEqual(['down-db-tcp.lvh.me:443'])
  })

  it('a hidden container\'s TCP address (the claude-code container) is not listed, running or not', async () => {
    const up = await (await get(req('p9m-up'))).json()
    expect(up.tcp_addresses).toEqual([{ address: 'up-db-tcp.lvh.me:443', port: 5432 }])
    expect(up.tcp_urls).toEqual(['up-db-tcp.lvh.me:443'])
    const down = await (await get(req('p9m-down'))).json()
    expect(JSON.stringify(down)).not.toContain('down-claude-tcp')
  })
})

describe('GET /sandboxes/:name with other public ports', () => {
  it('every address in it has its port, and the names the services keep have not', async () => {
    for (const [k, v] of Object.entries({ HTTP_PORT: '8080', HTTPS_PORT: '8443', HUB_ENABLED: 'true', PUBLIC_URL: 'http://p9m.lvh.me:8080' })) vi.stubEnv(k, v)
    try {
      vi.mocked(sandboxService.getSandbox).mockResolvedValueOnce({ name: 'p9m-up', owner: 'admin', status: 'running', ssh: true, tunnel_urls: ['up-inner-web-port8080.lvh.me', 'up-portainer.lvh.me'],
        extras: { portainer_url: 'http://up-portainer.lvh.me', portainer_password: 'pw' } } as never)
      const up = await (await get(req('p9m-up'))).json()
      expect(up.tunnel_urls).toEqual(['up-inner-web-port8080.lvh.me:8080', 'up-portainer.lvh.me:8080'])
      expect(up.apps.map((a: { url: string }) => a.url)).toEqual(['up-inner-web-port8080.lvh.me:8080'])
      expect(up.hub).toMatchObject({ url: 'http://hub.lvh.me:8080', published: ['up-inner-web-port8080.lvh.me:8080'] })
      expect(up.extras).toEqual({ portainer_url: 'http://up-portainer.lvh.me:8080', portainer_password: 'pw' })
      expect(up.tcp_urls).toEqual(['up-db-tcp.lvh.me:8443'])
      expect(up.tcp_addresses).toEqual([{ address: 'up-db-tcp.lvh.me:8443', port: 5432 }])
      expect(up.ssh.address).toBe('up-shell-tcp.lvh.me:8443')
      expect(up.docker_access).toMatchObject({ host: 'up-docker.lvh.me', port: 8443 })
      expect(up.lock_page).toMatch(/^http:\/\/[a-z0-9.]+:8080\//)
      expect(vi.mocked(appStatuses).mock.lastCall![1]).toEqual([expect.objectContaining({ url: 'up-inner-web-port8080.lvh.me' })])
      // Asleep: what its services and their access were is looked up by the name
      const down = await (await get(req('p9m-down'))).json()
      expect(down.apps).toEqual([{ url: 'down-inner-web-port8080.lvh.me:8080', port: null, service: 'web', answers: null, project: 'inner', access: 'owner' }])
      expect(down.tcp_urls).toEqual(['down-db-tcp.lvh.me:8443'])
      vi.stubEnv('PUBLIC_URL', 'https://p9m.lvh.me:8443')
      expect((await (await get(req('p9m-down'))).json()).tunnel_urls).toEqual(['down-inner-web-port8080.lvh.me:8443'])
    } finally { for (const k of ['HTTP_PORT', 'HTTPS_PORT', 'HUB_ENABLED', 'PUBLIC_URL']) vi.stubEnv(k, undefined) }
  })
  it("the names an admin granted too (also)", async () => {
    vi.stubEnv('HTTP_PORT', '8080')
    try {
      vi.mocked(appStatuses).mockResolvedValueOnce([{ url: 'up-inner-web-port8080.lvh.me', port: 8080, service: 'web', answers: true, also: ['shop.lvh.me'] }] as never)
      expect((await (await get(req('p9m-up'))).json()).apps[0]).toMatchObject({ url: 'up-inner-web-port8080.lvh.me:8080', also: ['shop.lvh.me:8080'] })
    } finally { vi.stubEnv('HTTP_PORT', undefined) }
  })
  it('where nobody gets in without a client certificate: the Docker address that takes one, and no keys', async () => {
    ca = 'the CA'
    try {
      expect((await (await get(req('p9m-up'))).json()).docker_access).toEqual({ host: 'up-docker-tcp.lvh.me', state: 'ready', certificate: true })
      expect((await (await get(req('p9m-down'))).json()).docker_access).toMatchObject({ host: 'down-docker-tcp.lvh.me', certificate: true, hint: expect.stringContaining('does not wake it') })
      const res = await get(new Request('http://localhost/sandboxes/p9m-up?include_keys=true', { headers: { Authorization: 'Bearer admin-secret' } })), text = await res.text()
      expect([res.status, JSON.parse(text)]).toEqual([409, { error: expect.stringContaining('Connect a project') }])
    } finally { ca = null }
  })
  it('the usual ports: docker_access has no port field', async () => {
    expect((await (await get(req('p9m-up'))).json()).docker_access).not.toHaveProperty('port')
  })
})

describe('GET /sandboxes/:name claude_code', () => {
  it('its address, user and host keys from claudeCodeInfo; null while its files are not there', async () => {
    expect((await (await get(req('p9m-up'))).json()).claude_code).toEqual({ address: 'up-claude-tcp.lvh.me:443', user: 'agent', host_keys: ['ssh-ed25519 AAAA'] })
    expect((await (await get(req('p9m-down'))).json()).claude_code).toBeNull()
  })
})

describe('GET /sandboxes/:name while it is being created', () => {
  it('says creating, not what its half-made containers say (asleep, deep sleep)', async () => {
    const { markCreating, creatingDone } = await import('../../../services/executor/busy')
    markCreating('p9m-down')
    try {
      expect((await (await get(req('p9m-down'))).json()).status).toBe('creating')
      expect((await (await get(req('p9m-up'))).json()).status).not.toBe('creating')
    } finally { creatingDone('p9m-down') }
  })
})

describe('GET /sandboxes/:name hub', () => {
  it('says which apps are on the Hub and which published ones have no web address', async () => {
    vi.stubEnv('HUB_ENABLED', 'true')
    const body = await (await get(req('p9m-up'))).json()
    expect(body.hub).toEqual({ enabled: true, url: 'http://hub.lvh.me', published: ['up-inner-web-port8080.lvh.me'], unlinked: ['worker'], bad_image: [], owner_only: [] })
    vi.stubEnv('HUB_ENABLED', 'false')
    expect((await (await get(req('p9m-down'))).json()).hub).toEqual({ enabled: false, url: null, published: [], unlinked: [], bad_image: [], owner_only: [] })
  })
})

describe('GET /sandboxes/:name last running', () => {
  it('says when a sandbox that is not running last ran (and whether that is an estimate); nothing while it runs', async () => {
    const down = await (await get(req('p9m-down'))).json()
    expect(down).toMatchObject({ last_running_at: '2026-09-01T08:00:00.000Z', last_running_estimated: true })
    const up = await (await get(req('p9m-up'))).json()
    expect(up).toMatchObject({ last_running_at: null, last_running_estimated: false })
  })
  // The private key must not pass through an agent's model (it goes into its context and transcript)
  it('the Docker keys only when asked for (include_keys=true)', async () => {
    const plain = await (await get(req('p9m-up'))).json()
    expect(plain).not.toHaveProperty('client_key')
    expect(plain).not.toHaveProperty('client_cert')
    expect(plain).not.toHaveProperty('ca_cert')
    expect(plain.docker_access).toBeDefined()
    const keys = await (await get(new Request('http://localhost/sandboxes/p9m-up?include_keys=true', { headers: { Authorization: 'Bearer admin-secret' } }))).json()
    expect(keys).toMatchObject({ ca_cert: 'CA PEM', client_cert: 'CERT PEM', client_key: 'KEY PEM' })
  })
})

describe('GET /sandboxes/:name mounts', () => {
  it('the host folders mounted into it; the admin also gets the roots that may be mounted', async () => {
    const up = await (await get(req('p9m-up'))).json()
    expect(up.mounts).toEqual([{ host: '/srv/shared', target: '/mnt/shared', readonly: true }])
    expect(up.host_mount_roots).toEqual(['/srv/shared'])
    expect((await (await get(req('p9m-down'))).json()).mounts).toEqual([])
  })
})


describe('GET /sandboxes/:name app names', () => {
  it('the app names granted to it', async () => {
    expect((await (await get(req('p9m-up'))).json()).app_names).toEqual(['shop', 'shop-*'])
    expect((await (await get(req('p9m-down'))).json()).app_names).toEqual([])
  })
})

describe('GET /sandboxes/:name claude_login', () => {
  it('running: the kept state, without waiting for the check it starts', async () => {
    vi.mocked(refreshClaudeLogin).mockClear()
    const body = await (await get(req('p9m-up'))).json()
    expect(body.claude_login).toEqual({ stored: true, checked_at: '2026-12-17T10:00:00.000Z' })
    await vi.waitFor(() => expect(refreshClaudeLogin).toHaveBeenCalledWith('p9m-up'))
  })

  it('asleep: the kept state, and no check', async () => {
    vi.mocked(refreshClaudeLogin).mockClear()
    const body = await (await get(req('p9m-down'))).json()
    expect(body.claude_login.stored).toBe(true)
    expect(refreshClaudeLogin).not.toHaveBeenCalled()
  })

  it('running without Docker: null, and no check', async () => {
    vi.mocked(refreshClaudeLogin).mockClear()
    vi.mocked(sandboxService.getSandbox).mockResolvedValueOnce({ name: 'p9m-vm', owner: 'admin', status: 'running', tunnel_urls: [], extras: {} } as never)
    const body = await (await get(req('p9m-vm'))).json()
    expect(body.claude_login).toBeNull()
    expect(refreshClaudeLogin).not.toHaveBeenCalled()
  })
})

describe('GET /sandboxes/:name wake_s', () => {
  it('the mean of its last wakes, from sleep and from deep sleep apart; none before one was measured', async () => {
    const { recordWake, forgetWakeTimes } = await import('../../../services/wakeTimes')
    expect((await (await get(req('p9m-down'))).json()).wake_s).toBeUndefined()
    recordWake('p9m-down', 'sleep', 6000)
    recordWake('p9m-down', 'sleep', 8000)
    expect((await (await get(req('p9m-down'))).json()).wake_s).toEqual({ sleep: 7 })
    recordWake('p9m-down', 'deep_sleep', 40000)
    expect((await (await get(req('p9m-down'))).json()).wake_s).toEqual({ sleep: 7, deep_sleep: 40 })
    forgetWakeTimes('p9m-down')
  })
})
