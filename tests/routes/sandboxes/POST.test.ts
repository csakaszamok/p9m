import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'

vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
// Every runtime, as in development (the default, sysbox only, has its own test)
vi.stubEnv('ALLOWED_RUNTIMES', 'all')

const release = vi.fn()
let ca: string | null = null
vi.mock('../../../services/consoleTls', async orig => ({ ...(await orig<object>()), strictCa: () => ca }))
vi.mock('../../../services/quota', () => ({ reserveSandboxSlot: vi.fn(async () => ({ ok: true, release })) }))
vi.mock('../../../services/sandbox', () => ({
  sandboxService: {
    // The executor names it
    createSandbox: vi.fn(async () => ({ name: 'k3x9q2', docker_host: 'tcp://1.2.3.4:32001', ca_cert: 'ca', client_cert: 'cc', client_key: 'ck' })),
  }
}))
vi.mock('../../../services/tokens', () => ({
  resolveToken: vi.fn((t: string) => t === 'p9m_user' ? { id: 't0', owner: 'u@example.com', sandbox: null } : t === 'p9m_creator' ? { id: 't1', owner: 'u@example.com', sandbox: null, creator: [] } : t === 'p9m_full' ? { id: 't2', owner: 'u@example.com', sandbox: null, creator: Array.from({ length: 3000 }, (_, i) => `p9m-s${i}`) } : null),
}))
// A Linux host with sysbox by default: DEFAULT_RUNTIME=auto gives sysbox
const WITH_SYSBOX = ['runc', 'sysbox-runc']
let hostRuntimes = WITH_SYSBOX
vi.mock('../../../services/sysboxVersion', async importActual => ({ ...await importActual<typeof import('../../../services/sysboxVersion')>(), sysboxVersion: vi.fn(async () => [0, 7, 1]) }))
vi.mock('../../../services/docker', () => ({ hostResources: vi.fn(async () => ({ cpus: 20, memory: 32 * 1024 ** 3 })), dockerRuntimes: vi.fn(async () => hostRuntimes), dockerHostInfo: vi.fn(async () => ({ OperatingSystem: 'Ubuntu 24.04', KernelVersion: '6.8.0' })) }))
vi.mock('../../../services/templateLoader', () => {
  const all = [
    { name: 'starter', compose: { services: { portainer: {} } } },
    { name: 'tcp-demo', compose: { services: { db: {} } } },
    { name: 'empty', compose: {} },
    { name: 'workspace', needs_mount: '/mnt/workspace', compose: { services: { workspace: {} } } },
  ]
  return { listTemplates: () => all, loadTemplate: (n: string) => all.find(t => t.name === n) }
})
// Docker Desktop for Windows with KVM only where a test says so (qemu otherwise is refused as the wrong host)
let desktopWindows = false
vi.mock('../../../services/qemuHost', () => ({ KVM_UNCHECKED: 'cannot check KVM right now', onDockerDesktop: vi.fn(async () => desktopWindows), onDockerDesktopWindows: vi.fn(async () => desktopWindows), kvmProblem: vi.fn(async () => null) }))
vi.mock('../../../services/runtimeLoader', () => ({
  listRuntimes: () => [{ name: 'kata' }, { name: 'sysbox' }, { name: 'qemu' }],
  oldRuntime: (n: string) => n === 'mine' ? 'The runtime mine is written for a Purgatorium before 0.26' : undefined,
  readRuntime: (n: string) => {
    const runtime = n === 'sysbox' ? 'sysbox-runc' : n === 'kata' ? 'kata' : undefined
    return { name: n, docker_compose: { services: { sandbox: { ...(runtime ? { runtime } : {}), volumes: ['docker_data:/var/lib/docker'] } } } }
  }
}))

const { default: handler } = await import('../../../routes/sandboxes/POST')
const { sandboxService } = await import('../../../services/sandbox')
const { reserveSandboxSlot } = await import('../../../services/quota')
const { LoginDownError } = await import('../../../services/login/client')

describe('POST /sandboxes', () => {
  function jsonReq(body: unknown, auth: string | null = 'Bearer admin-secret') {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (auth) headers.Authorization = auth
    return new Request('http://localhost/sandboxes', { method: 'POST', headers, body: JSON.stringify(body) })
  }

  it('where nobody gets in without a client certificate the answer has no Docker keys, for the admin and for a token', async () => {
    const keys = async (auth: string) => { const res = await handler(jsonReq({}, auth)); return [res.status, Object.keys(await res.json()).filter(k => /cert|key/.test(k))] }
    expect(await keys('Bearer admin-secret')).toEqual([201, ['ca_cert', 'client_cert', 'client_key']])
    ca = 'the CA'
    try { for (const auth of ['Bearer admin-secret', 'Bearer p9m_user', 'Bearer p9m_creator']) expect(await keys(auth), auth).toEqual([201, []]) } finally { ca = null }
  })

  it('with other public ports the new sandbox\'s addresses have them; the registry\'s name, used inside it, has not', async () => {
    const made = { name: 'k3x9q2', docker_host: '', registry_url: 'registry.lvh.me', tunnel_urls: ['k3x9q2-portainer.lvh.me'], extras: { portainer_url: 'http://k3x9q2-portainer.lvh.me', portainer_password: 'pw' } }
    vi.stubEnv('HTTP_PORT', '8080')
    try {
      vi.mocked(sandboxService.createSandbox).mockResolvedValueOnce(made as never)
      expect(await (await handler(jsonReq({}))).json()).toEqual({ ...made, tunnel_urls: ['k3x9q2-portainer.lvh.me:8080'], extras: { portainer_url: 'http://k3x9q2-portainer.lvh.me:8080', portainer_password: 'pw' } })
    } finally { vi.stubEnv('HTTP_PORT', undefined) }
  })

  it('returns 201 with docker_host and the name the server gave', async () => {
    const res = await handler(jsonReq({}))
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.name).toBe('k3x9q2')
    expect(body.docker_host).toBe('tcp://1.2.3.4:32001')
    expect(vi.mocked(sandboxService.createSandbox).mock.lastCall?.[1]).not.toHaveProperty('rawName')
  })

  it('a title is checked before anything is made, and written once it is; one that could not be written leaves the sandbox made', async () => {
    const { executor, setExecutorForTests } = await import('../../../services/executor')
    const real = executor()
    const write = vi.fn(async (_args: unknown) => ({ title: 'Shop' }))
    const call = (p: never, op: never, args: never) => op === 'sandbox.setTitle' ? write(args) : real.call(p, op, args)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    setExecutorForTests({ call } as never)
    vi.mocked(sandboxService.createSandbox).mockClear()
    try {
      for (const title of ['a\nb', 'x'.repeat(61), 5]) expect((await handler(jsonReq({ title }))).status, String(title)).toBe(400)
      expect(sandboxService.createSandbox).not.toHaveBeenCalled()
      expect(await (await handler(jsonReq({ title: ' Shop ' }))).json()).toMatchObject({ title: 'Shop' })
      expect(write.mock.calls).toEqual([[{ name: 'k3x9q2', title: 'Shop' }]])
      write.mockRejectedValue(new Error('disk full'))
      const res = await handler(jsonReq({ title: 'Shop' }))
      expect([res.status, 'title' in await res.json()]).toEqual([201, false])
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/its title could not be written: disk full/))
    } finally { setExecutorForTests(real); warn.mockRestore() }
  })

  // restore-backups.mjs after a lost server: on the script socket, with the admin's proof, as the web marks it
  const asScript = async (body: unknown) => {
    const { withLogin } = await import('../../../services/login/context')
    const said = { sub: 'admin', role: 'admin', via: 'admin-token', iat: Math.floor(Date.now() / 1000) }
    const scriptProof = `${JSON.stringify(said)}.${Buffer.alloc(64).toString('base64url')}`
    return withLogin({ scriptProof }, () => handler(jsonReq(body, null)))
  }

  it("the admin's restore of a lost server gives the name the backup has, checked as before", async () => {
    vi.mocked(sandboxService.createSandbox).mockClear()
    expect((await asScript({ name: 'shop' })).status).toBe(201)
    expect(vi.mocked(sandboxService.createSandbox).mock.lastCall?.[1]).toHaveProperty('rawName', 'shop')
    for (const name of ['Not A Name', '../x', '', 7, null]) expect((await asScript({ name })).status, String(name)).toBe(400)
    expect(sandboxService.createSandbox).toHaveBeenCalledTimes(1)
  })

  it('a name is refused, not ignored, and nothing is made', async () => {
    const { reserveSandboxSlot } = await import('../../../services/quota')
    vi.mocked(sandboxService.createSandbox).mockClear()
    vi.mocked(reserveSandboxSlot).mockClear()
    for (const name of ['alice', '', 7, null]) {
      for (const auth of ['Bearer admin-secret', 'Bearer p9m_user', 'Bearer p9m_creator']) {
        const res = await handler(jsonReq({ name }, auth))
        expect([res.status, (await res.json()).error], `${name} ${auth}`).toEqual([400, 'name is not taken any more: the server names a new sandbox, so leave name out; the answer has it'])
      }
    }
    expect(sandboxService.createSandbox).not.toHaveBeenCalled()
    expect(reserveSandboxSlot).not.toHaveBeenCalled()
  })

  it('none free, or taken three times: 503, asked for once', async () => {
    vi.mocked(sandboxService.createSandbox).mockClear()
    vi.mocked(sandboxService.createSandbox).mockRejectedValueOnce(new Error('No free sandbox name was found'))
    const res = await handler(jsonReq({}))
    expect(res.status).toBe(503)
    expect(sandboxService.createSandbox).toHaveBeenCalledTimes(1)
  })

  it('returns 503 when port range exhausted', async () => {
    vi.mocked(sandboxService.createSandbox).mockRejectedValueOnce(new Error('No free ports available in template range'))
    expect((await handler(jsonReq({}))).status).toBe(503)
  })

  it('GET /metrics counts a create that failed, not one that was refused', async () => {
    const { counterFamilies } = await import('../../../services/metrics/counters')
    const failed = () => counterFamilies().find(f => f.name === 'p9m_sandbox_creates_failed_total')!.samples[0].value
    const before = failed()
    for (const err of [Object.assign(new Error('of another user'), { code: 'NAME_OWNED' }), new Error('p9m-x already exists'), Object.assign(new Error('put one to sleep first'), { code: 'LIMIT' })]) {
      vi.mocked(sandboxService.createSandbox).mockRejectedValueOnce(err)
      await handler(jsonReq({}))
    }
    expect(failed()).toBe(before)
    for (const why of ['No free ports available in template range', 'compose up failed']) {
      vi.mocked(sandboxService.createSandbox).mockRejectedValueOnce(new Error(why))
      await handler(jsonReq({}))
    }
    expect(failed()).toBe(before + 2)
  })

  // A Kata sandbox needs its own /28: none left is a full server, not a fault
  it('returns 503 when the subnet pool is exhausted', async () => {
    vi.mocked(sandboxService.createSandbox).mockRejectedValueOnce(new Error('No free subnet in SANDBOX_SUBNET_POOL'))
    const res = await handler(jsonReq({}))
    expect(res.status).toBe(503)
    expect((await res.json()).error).toBe('No free subnet in SANDBOX_SUBNET_POOL')
  })

  // I2: the egress firewall wanted but not ready: never made without its gateway, and not a fault
  it('returns 503 while the egress firewall is wanted but not ready', async () => {
    vi.mocked(sandboxService.createSandbox).mockRejectedValueOnce(new Error("Purgatorium's egress firewall is still starting: try again in a minute"))
    const res = await handler(jsonReq({}))
    expect(res.status).toBe(503)
    expect((await res.json()).error).toMatch(/egress firewall is still starting/)
  })

  it('sleep limits: a user may not create above them (the admin may)', async () => {
    vi.stubEnv('SANDBOX_MAX_IDLE_TIMEOUT', '2h')
    try {
      const over = await handler(jsonReq({ idle_timeout: 'off' }, 'Bearer p9m_user'))
      expect(over.status).toBe(400)
      expect((await over.json()).error).toMatch(/never is not allowed on this server: at most 2h/)
      expect((await handler(jsonReq({ idle_timeout: 'off' }))).status).toBe(201)
    } finally { vi.unstubAllEnvs(); vi.stubEnv('ADMIN_TOKEN', 'admin-secret'); vi.stubEnv('ALLOWED_RUNTIMES', 'all') }
  })

  it('a creator token whose list is full: 409, nothing made (it could not reach one more)', async () => {
    vi.mocked(sandboxService.createSandbox).mockClear()
    const res = await handler(jsonReq({ template: 'empty' }, 'Bearer p9m_full'))
    expect(res.status).toBe(409)
    expect((await res.json()).error).toContain('list of sandboxes is full')
    expect(sandboxService.createSandbox).not.toHaveBeenCalled()
  })

  it('the login service down: thrown on for the 503', async () => {
    vi.mocked(sandboxService.createSandbox).mockRejectedValueOnce(new LoginDownError())
    await expect(handler(jsonReq({}))).rejects.toBeInstanceOf(LoginDownError)
  })

  it('a creator token makes one as anybody does', async () => {
    expect((await handler(jsonReq({ template: 'empty' }, 'Bearer p9m_creator'))).status).toBe(201)
  })

  it('passes a valid idle_timeout through to the service', async () => {
    const res = await handler(jsonReq({ idle_timeout: '15m' }))
    expect(res.status).toBe(201)
    expect(vi.mocked(sandboxService.createSandbox)).toHaveBeenLastCalledWith(expect.anything(), { innerStack: false, idleTimeout: '15m', deepSleepAfter: undefined, owner: 'admin', template: 'empty', runtime: 'sysbox', sshKeys: undefined, limits: { cpus: 2, memory: 4 * 1024 ** 3 } })
  })

  it('accepts 0 or off (never) for both, passing off to the service', async () => {
    for (const v of ['0', 'off', 0]) {
      const res = await handler(jsonReq({ idle_timeout: v, deep_sleep_after: v }))
      expect(res.status).toBe(201)
      expect(vi.mocked(sandboxService.createSandbox)).toHaveBeenLastCalledWith(expect.anything(), { innerStack: false, idleTimeout: 'off', deepSleepAfter: 'off', owner: 'admin', template: 'empty', runtime: 'sysbox', sshKeys: undefined, limits: { cpus: 2, memory: 4 * 1024 ** 3 } })
    }
  })

  it('rejects an idle_timeout that is not a simple duration', async () => {
    for (const idle_timeout of ['15', '1m\n  evil: x', '1.5h', 15]) {
      const res = await handler(jsonReq({ idle_timeout }))
      expect(res.status).toBe(400)
    }
  })

  it('passes a valid deep_sleep_after through to the service', async () => {
    for (const deep_sleep_after of ['12h', '7d', 'off']) {
      const res = await handler(jsonReq({ deep_sleep_after }))
      expect(res.status).toBe(201)
      expect(vi.mocked(sandboxService.createSandbox)).toHaveBeenLastCalledWith(expect.anything(), { innerStack: false, idleTimeout: undefined, deepSleepAfter: deep_sleep_after, owner: 'admin', template: 'empty', runtime: 'sysbox', sshKeys: undefined, limits: { cpus: 2, memory: 4 * 1024 ** 3 } })
    }
  })

  it('rejects a malformed deep_sleep_after', async () => {
    for (const deep_sleep_after of ['30s', '7', '1.5d', 'never', '7d\n  evil: x', 7]) {
      const res = await handler(jsonReq({ deep_sleep_after }))
      expect(res.status).toBe(400)
    }
  })

  it('rejects the removed ttl parameter and points to idle_timeout', async () => {
    const res = await handler(jsonReq({ ttl: 3600 }))
    expect(res.status).toBe(400)
    expect((await res.json()).error).toContain('idle_timeout')
  })

  it('passes the runtime and the template through to the service', async () => {
    const { _resetDefaultRuntime } = await import('../../../services/defaultRuntime')
    _resetDefaultRuntime(); hostRuntimes = WITH_SYSBOX
    const res = await handler(jsonReq({ runtime: 'sysbox', template: 'tcp-demo' }))
    _resetDefaultRuntime()
    expect(res.status).toBe(201)
    expect(vi.mocked(sandboxService.createSandbox)).toHaveBeenLastCalledWith(expect.anything(), { innerStack: true, idleTimeout: undefined, deepSleepAfter: undefined, owner: 'admin', template: 'tcp-demo', runtime: 'sysbox', sshKeys: undefined, limits: { cpus: 2, memory: 4 * 1024 ** 3 } })
  })

  it('fills in DEFAULT_RUNTIME / DEFAULT_TEMPLATE, else auto (sysbox) and empty', async () => {
    await handler(jsonReq({}))
    expect(vi.mocked(sandboxService.createSandbox)).toHaveBeenLastCalledWith(expect.anything(), { innerStack: false, idleTimeout: undefined, deepSleepAfter: undefined, owner: 'admin', template: 'empty', runtime: 'sysbox', sshKeys: undefined, limits: { cpus: 2, memory: 4 * 1024 ** 3 } })
    vi.stubEnv('DEFAULT_RUNTIME', 'sysbox')
    vi.stubEnv('DEFAULT_TEMPLATE', 'tcp-demo')
    const { _resetDefaultRuntime } = await import('../../../services/defaultRuntime')
    _resetDefaultRuntime()
    try {
      await handler(jsonReq({}))
      expect(vi.mocked(sandboxService.createSandbox)).toHaveBeenLastCalledWith(expect.anything(), { innerStack: true, idleTimeout: undefined, deepSleepAfter: undefined, owner: 'admin', template: 'tcp-demo', runtime: 'sysbox', sshKeys: undefined, limits: { cpus: 2, memory: 4 * 1024 ** 3 } })
    } finally { delete process.env.DEFAULT_RUNTIME; delete process.env.DEFAULT_TEMPLATE; _resetDefaultRuntime() }
  })

  it('rejects an unknown template with 400, with a starter stack or without', async () => {
    for (const more of [{}, { create_inner_stack: false }]) {
      const res = await handler(jsonReq({ template: 'unknown-template', ...more }))
      expect(res.status).toBe(400)
      expect((await res.json()).error).toBe('Unknown template')
    }
  })

  it('a removed template is refused with what to take instead: nobody gets an empty sandbox for its stack', async () => {
    vi.mocked(sandboxService.createSandbox).mockClear()
    for (const template of ['dind-standard', 'sysbox-sandbox']) {
      const res = await handler(jsonReq({ template }))
      expect(res.status, template).toBe(400)
      expect((await res.json()).error).toMatch(new RegExp(`the template ${template} was removed: take portainer instead`))
    }
    expect(sandboxService.createSandbox).not.toHaveBeenCalled()
  })

  it('without its starter stack (a copy, a restore: the stack comes with the data) a removed one counts as empty', async () => {
    const res = await handler(jsonReq({ template: 'dind-standard', create_inner_stack: false }))
    expect(res.status).toBe(201)
    expect(vi.mocked(sandboxService.createSandbox)).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ template: 'empty', innerStack: false }))
  })

  it('says why a runtime written for an older release cannot be used', async () => {
    const res = await handler(jsonReq({ runtime: 'mine' }))
    expect([res.status, (await res.json()).error]).toEqual([400, 'The runtime mine is written for a Purgatorium before 0.26'])
  })

  it('rejects an unknown runtime (the removed dind) with 400', async () => {
    const res = await handler(jsonReq({ runtime: 'dind' }))
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('Unknown runtime')
  })

  it('without ALLOWED_RUNTIMES: kata is not allowed, and on a host without sysbox a create says to install sysbox', async () => {
    vi.mocked(sandboxService.createSandbox).mockClear()
    vi.stubEnv('ALLOWED_RUNTIMES', '')
    const { _resetDefaultRuntime } = await import('../../../services/defaultRuntime')
    _resetDefaultRuntime(); hostRuntimes = ['runc']
    try {
      const kata = await handler(jsonReq({ runtime: 'kata' }))
      expect(kata.status).toBe(400)
      expect((await kata.json()).error).toMatch(/kata is not allowed on this server/)
      const def = await handler(jsonReq({}))
      expect(def.status).toBe(400)
      expect((await def.json()).error).toMatch(/neither gVisor nor sysbox is installed on this host.*install-gvisor\.sh.*or install sysbox/)
      expect(sandboxService.createSandbox).not.toHaveBeenCalled()
    } finally { vi.stubEnv('ALLOWED_RUNTIMES', 'all'); _resetDefaultRuntime(); hostRuntimes = WITH_SYSBOX }
  })

  it('a Docker that does not list its runtimes: a create without a runtime is a 503 to try again, nothing created', async () => {
    const { _resetDefaultRuntime } = await import('../../../services/defaultRuntime')
    const { dockerRuntimes } = await import('../../../services/docker')
    _resetDefaultRuntime()
    vi.mocked(sandboxService.createSandbox).mockClear()
    vi.mocked(dockerRuntimes).mockRejectedValueOnce(new Error('connect ENOENT'))
    // Thrown: services/webAnswer.ts makes the answer of it, as of a host Docker does not name yet
    await expect(handler(jsonReq({}))).rejects.toMatchObject({ status: 503, message: expect.stringMatching(/try again in a minute/) })
    expect(sandboxService.createSandbox).not.toHaveBeenCalled()
    _resetDefaultRuntime()
  })

  it('a runtime not in ALLOWED_RUNTIMES: 400, nothing created (the default too, saying so)', async () => {
    vi.mocked(sandboxService.createSandbox).mockClear()
    vi.stubEnv('ALLOWED_RUNTIMES', 'sysbox')
    vi.stubEnv('DEFAULT_RUNTIME', 'qemu')
    try {
      const res = await handler(jsonReq({ runtime: 'qemu' }))
      expect(res.status).toBe(400)
      expect((await res.json()).error).toMatch(/qemu is not allowed on this server/)
      const def = await handler(jsonReq({}))
      expect(def.status).toBe(400)
      expect((await def.json()).error).toMatch(/the default runtime \(qemu\) is not allowed/)
      expect(sandboxService.createSandbox).not.toHaveBeenCalled()
    } finally { vi.stubEnv('ALLOWED_RUNTIMES', 'all'); vi.stubEnv('DEFAULT_RUNTIME', '') }
  })

  it('rejects a non-string runtime or template with 400', async () => {
    expect((await handler(jsonReq({ runtime: 1 }))).status).toBe(400)
    expect((await handler(jsonReq({ template: ['starter'] }))).status).toBe(400)
  })

  it('a stale DEFAULT_TEMPLATE that names a removed template: 400, with what to set', async () => {
    vi.stubEnv('DEFAULT_TEMPLATE', 'dind-standard')
    try {
      for (const body of [{}, { create_inner_stack: false }]) {
        const res = await handler(jsonReq(body))
        expect(res.status).toBe(400)
        expect((await res.json()).error).toMatch(/DEFAULT_TEMPLATE in .env names dind-standard.*administrator.*portainer/)
      }
      vi.stubEnv('DEFAULT_TEMPLATE', 'never-was')
      expect((await (await handler(jsonReq({}))).json()).error).toBe('Unknown template')
    } finally { delete process.env.DEFAULT_TEMPLATE }
  })

  it('refuses a compose text: a sandbox starts with its template as it is', async () => {
    vi.mocked(sandboxService.createSandbox).mockClear()
    for (const compose of ['services:\n  web:\n    image: nginx\n', '', 7]) {
      const res = await handler(jsonReq({ template: 'starter', compose }))
      expect(res.status).toBe(400)
      expect((await res.json()).error).toMatch(/^compose was removed: a sandbox starts with its template's stack as it is/)
    }
    expect(sandboxService.createSandbox).not.toHaveBeenCalled()
  })

  it('a template without services (empty): a sandbox without a starter stack', async () => {
    vi.mocked(sandboxService.createSandbox).mockClear()
    expect((await handler(jsonReq({ template: 'empty' }))).status).toBe(201)
    expect(vi.mocked(sandboxService.createSandbox).mock.lastCall?.[1].innerStack).toBe(false)
    expect((await handler(jsonReq({ template: 'empty', create_inner_stack: false }))).status).toBe(201)
    expect(vi.mocked(sandboxService.createSandbox).mock.lastCall?.[1].innerStack).toBe(false)
  })


  it('passes extra SSH keys (normalized) through, and refuses bad ones with their index', async () => {
    const key = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILQbLq+klAOn7bvdZ+bf7t83dWYc3AfKM/YVFsjF6tLa agent'
    const res = await handler(jsonReq({ ssh_keys: [`  ${key}\r\n`] }))
    expect(res.status).toBe(201)
    expect(vi.mocked(sandboxService.createSandbox)).toHaveBeenLastCalledWith(expect.anything(), { innerStack: false, idleTimeout: undefined, deepSleepAfter: undefined, owner: 'admin', template: 'empty', runtime: 'sysbox', sshKeys: [key], limits: { cpus: 2, memory: 4 * 1024 ** 3 } })
    for (const [ssh_keys, error] of [
      ['x', 'ssh_keys must be a list of public keys'],
      [[key, 7], 'ssh_keys must be a list of public keys'],
      [Array(11).fill(key), 'at most 10 ssh_keys'],
      [[key, 'ssh-dss AAAA'], 'ssh_keys[1]: unsupported key type ssh-dss: use ssh-ed25519, ssh-rsa or ecdsa'],
    ] as const) {
      const r = await handler(jsonReq({ ssh_keys }))
      expect(r.status).toBe(400)
      expect((await r.json()).error).toBe(error)
    }
  })

  it('takes cpus and memory within the ceiling, and refuses a user over it', async () => {
    await handler(jsonReq({ cpus: 3, memory: '6g' }))
    expect(vi.mocked(sandboxService.createSandbox).mock.lastCall![1].limits).toEqual({ cpus: 3, memory: 6 * 1024 ** 3 })
    const over = await handler(jsonReq({ cpus: 6 }, 'Bearer p9m_user'))
    expect(over.status).toBe(403)
    expect((await over.json()).error).toBe('at most 4 CPUs for a sandbox: ask the administrator for more')
  })

  it('a qemu sandbox below 832 MB: 400 saying why, nothing created; the default SANDBOX_MEMORY too', async () => {
    desktopWindows = true
    try {
      const msg = 'a qemu sandbox needs at least 832 MB of memory: 512 MB for its VM and 320 MB for QEMU'
      vi.mocked(sandboxService.createSandbox).mockClear()
      const small = await handler(jsonReq({ runtime: 'qemu', memory: '512m' }))
      expect(small.status).toBe(400)
      expect((await small.json()).error).toBe(msg)
      vi.stubEnv('SANDBOX_MEMORY', '768m')
      const byDefault = await handler(jsonReq({ runtime: 'qemu' }))
      expect(byDefault.status).toBe(400)
      expect((await byDefault.json()).error).toBe(msg)
      // Other runtimes keep the 64m floor
      expect((await handler(jsonReq({ runtime: 'sysbox' }))).status).toBe(201)
      vi.stubEnv('SANDBOX_MEMORY', '')
      expect(sandboxService.createSandbox).toHaveBeenCalledTimes(1)
      expect((await handler(jsonReq({ runtime: 'qemu', memory: '832m' }))).status).toBe(201)
      expect(vi.mocked(sandboxService.createSandbox).mock.lastCall![1].limits).toEqual({ cpus: 2, memory: 832 * 1024 ** 2 })
    } finally { desktopWindows = false; vi.stubEnv('SANDBOX_MEMORY', '') }
  })

  it('requires authentication', async () => {
    const res = await handler(jsonReq({}, null))
    expect(res.status).toBe(401)
  })

  it('refuses with 409 when the caller reached the quota, creating nothing', async () => {
    const { reserveSandboxSlot } = await import('../../../services/quota')
    vi.mocked(reserveSandboxSlot).mockResolvedValueOnce({ ok: false, limit: 2, scope: 'running' })
    vi.mocked(sandboxService.createSandbox).mockClear()
    const res = await handler(jsonReq({}))
    expect(res.status).toBe(409)
    expect((await res.json()).error).toBe('2 running sandboxes allowed: put one to sleep first (Sleep in its panel), then create a new one.')
    expect(sandboxService.createSandbox).not.toHaveBeenCalled()
  })

  it('refuses with 409 at the running limit: a new sandbox runs', async () => {
    const { reserveSandboxSlot } = await import('../../../services/quota')
    vi.mocked(reserveSandboxSlot).mockResolvedValueOnce({ ok: false, limit: 1, scope: 'running' })
    const res = await handler(jsonReq({}))
    expect(res.status).toBe(409)
    expect((await res.json()).error).toBe('1 running sandbox allowed: put one to sleep first (Sleep in its panel), then create a new one.')
  })

  it('refuses with 409 above the guarantee when the server has no room to spare, saying why', async () => {
    const { reserveSandboxSlot } = await import('../../../services/quota')
    vi.mocked(reserveSandboxSlot).mockResolvedValueOnce({ ok: false, limit: 3, scope: 'room', message: '3 running sandboxes guaranteed; more only while the server has room…' })
    const res = await handler(jsonReq({}))
    expect(res.status).toBe(409)
    expect((await res.json()).error).toBe('3 running sandboxes guaranteed; more only while the server has room…')
  })

  it('releases the quota reservation whether the create succeeds or fails', async () => {
    release.mockClear()
    await handler(jsonReq({}))
    expect(release).toHaveBeenCalledTimes(1)
    release.mockClear()
    vi.mocked(sandboxService.createSandbox).mockRejectedValueOnce(new Error('boom'))
    await handler(jsonReq({}))
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('sysbox asked for on a host without sysbox-runc: 400, nothing created', async () => {
    const { _resetDefaultRuntime } = await import('../../../services/defaultRuntime')
    _resetDefaultRuntime(); hostRuntimes = ['runc']
    vi.mocked(sandboxService.createSandbox).mockClear()
    const res = await handler(jsonReq({ runtime: 'sysbox' }))
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(/neither gVisor nor sysbox is installed on this host/)
    expect(sandboxService.createSandbox).not.toHaveBeenCalled()
    _resetDefaultRuntime(); hostRuntimes = WITH_SYSBOX
  })
})

describe('POST /sandboxes with an owner', () => {
  const req = (body: unknown, auth: string) => new Request('http://localhost/sandboxes', { method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const ownerOfLastCreate = () => vi.mocked(sandboxService.createSandbox).mock.lastCall?.[1].owner

  it('the admin can make a sandbox for someone who can sign in', async () => {
    vi.stubEnv('OIDC_ALLOWED_EMAILS', 'alice@example.com')
    expect((await handler(req({ owner: 'alice@example.com' }, 'Bearer admin-secret'))).status).toBe(201)
    expect(ownerOfLastCreate()).toBe('alice@example.com')
    vi.unstubAllEnvs(); vi.stubEnv('ADMIN_TOKEN', 'admin-secret'); vi.stubEnv('ALLOWED_RUNTIMES', 'all')
  })
  it('but not for someone who cannot', async () => {
    vi.stubEnv('OIDC_ALLOWED_EMAILS', 'alice@example.com')
    expect((await handler(req({ owner: 'mallory@example.com' }, 'Bearer admin-secret'))).status).toBe(400)
    vi.unstubAllEnvs(); vi.stubEnv('ADMIN_TOKEN', 'admin-secret'); vi.stubEnv('ALLOWED_RUNTIMES', 'all')
  })
  it('a user cannot name another owner', async () => {
    expect((await handler(req({ owner: 'alice@example.com' }, 'Bearer p9m_user'))).status).toBe(403)
  })
})

describe('POST /sandboxes with a disk limit', () => {
  const post = async (body: unknown, auth = 'Bearer admin-secret') => {
    const res = await handler(new Request('http://localhost/sandboxes', { method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' }, body: JSON.stringify(body) }))
    return { status: res.status, error: (await res.json()).error as string | undefined }
  }
  beforeEach(() => { vi.mocked(sandboxService.createSandbox).mockClear() })
  it("the admin's, before it first starts", async () => {
    expect((await post({ disk: '50g' })).status).toBe(201)
    expect(vi.mocked(sandboxService.createSandbox).mock.lastCall?.[1]).toMatchObject({ disk: 50 * 1024 ** 3 })
    expect((await post({})).status).toBe(201)
    expect(vi.mocked(sandboxService.createSandbox).mock.lastCall?.[1]).not.toHaveProperty('disk')
    for (const disk of ['1m', 'x', 5, null]) expect(await post({ disk }), String(disk)).toEqual({ status: 400, error: 'disk must look like 20g, at least 1g' })
  })
  it('nobody else sets one', async () => {
    for (const auth of ['Bearer p9m_user', 'Bearer p9m_creator']) expect(await post({ disk: '50g' }, auth)).toEqual({ status: 403, error: 'only the administrator can set a disk limit' })
    expect(sandboxService.createSandbox).not.toHaveBeenCalled()
  })
})

describe('POST /sandboxes with host folders', () => {
  const FOLDER = { host: '/srv/shared/shop', target: '/mnt/workspace', readonly: false }
  const post = async (body: unknown, auth = 'Bearer admin-secret') => {
    const res = await handler(new Request('http://localhost/sandboxes', { method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' }, body: JSON.stringify(body) }))
    return { status: res.status, error: (await res.json()).error as string | undefined }
  }
  const mountsMade = () => vi.mocked(sandboxService.createSandbox).mock.lastCall?.[1].mounts
  beforeEach(() => { vi.stubEnv('HOST_MOUNT_ROOTS', '/srv/shared,/data'); vi.mocked(sandboxService.createSandbox).mockClear(); vi.mocked(reserveSandboxSlot).mockClear() })
  afterEach(() => { vi.stubEnv('HOST_MOUNT_ROOTS', undefined) })

  it('the admin gives them with the create, each with its defaults', async () => {
    expect((await post({ template: 'workspace', mounts: [FOLDER, { host: '/data/', readonly: true }] })).status).toBe(201)
    expect(mountsMade()).toEqual([FOLDER, { host: '/data', target: '/mnt/data', readonly: true }])
    expect((await post({})).status).toBe(201)
    expect(vi.mocked(sandboxService.createSandbox).mock.lastCall?.[1]).not.toHaveProperty('mounts')
  })
  it('nobody else does, not with an empty list either', async () => {
    for (const auth of ['Bearer p9m_user', 'Bearer p9m_creator']) for (const mounts of [[FOLDER], [], null, 'x']) {
      expect(await post({ mounts }, auth), `${auth} ${JSON.stringify(mounts)}`).toEqual({ status: 403, error: 'only the administrator can mount host folders' })
    }
    expect(sandboxService.createSandbox).not.toHaveBeenCalled()
  })
  it('what a user sends there is refused before it is read, whatever it holds', async () => {
    const no = { status: 403, error: 'only the administrator can mount host folders' }
    expect(await post({ mounts: [{ host: { toString: 1 } }] }, 'Bearer p9m_user')).toEqual(no)
    expect(await post({ mounts: [{ host: '/a', target: { toString: 1 } }] }, 'Bearer p9m_user')).toEqual(no)
    expect(await post({ mounts: [{ host: { toString: 1 } }] })).toMatchObject({ status: 400 })
  })
  it.each([
    ['no list', { host: '/srv/shared' }, /^mounts must be a list/],
    ['no list', null, /^mounts must be a list/],
    ['too many', Array.from({ length: 51 }, (_, i) => ({ host: '/data', target: `/mnt/${i}` })), /^at most 50 mounts/],
    ['nothing in it', [null], /^mounts\[0\]: Body must be a JSON object/],
    ['outside the roots', [FOLDER, { host: '/etc' }], /^mounts\[1\]: \/etc is not under HOST_MOUNT_ROOTS/],
    ['beside a root', [{ host: '/srv/shared2' }], /is not under/],
    ['.. in it', [{ host: '/srv/shared/../../etc' }], /absolute path/],
    ['a variable', [{ host: '/srv/shared/$HOME' }], /absolute path/],
    ['a system folder', [{ ...FOLDER, target: '/etc/cron.d' }], /system directory/],
    ["over the sandbox's own data", [{ ...FOLDER, target: '/var/lib/docker/x' }], /own mount/],
    ['two at one place', [FOLDER, { host: '/data', target: '/mnt/workspace/' }], /^mounts\[1\]: .*already mounted/],
    ['read-only as a word', [{ ...FOLDER, readonly: 'yes' }], /true or false/],
  ])('%s: 400, nothing made', async (_what, mounts, why) => {
    const r = await post({ mounts })
    expect(r).toEqual({ status: 400, error: expect.stringMatching(why) })
    expect(sandboxService.createSandbox).not.toHaveBeenCalled()
    expect(reserveSandboxSlot).not.toHaveBeenCalled()
  })
  it('off on this server, or / named there: 409 with what to do, as for a mount added later', async () => {
    vi.stubEnv('HOST_MOUNT_ROOTS', '')
    expect(await post({ mounts: [FOLDER] })).toEqual({ status: 409, error: expect.stringMatching(/^host mounts are off on this server/) })
    vi.stubEnv('HOST_MOUNT_ROOTS', '/')
    expect(await post({ mounts: [FOLDER] })).toEqual({ status: 409, error: expect.stringMatching(/the whole host/) })
    expect(sandboxService.createSandbox).not.toHaveBeenCalled()
  })
  it("a template that needs one there: 400 without it, whoever asks", async () => {
    for (const [body, auth] of [[{}, 'admin-secret'], [{}, 'p9m_user'], [{ mounts: [{ ...FOLDER, target: '/mnt/other' }] }, 'admin-secret']] as const) {
      expect(await post({ template: 'workspace', ...body }, `Bearer ${auth}`)).toEqual({ status: 400, error: expect.stringMatching(/^the template workspace needs a host folder on \/mnt\/workspace/) })
    }
    expect(sandboxService.createSandbox).not.toHaveBeenCalled()
  })
  // Neither a copy (clone-sandbox.mjs) nor a backup has the host folder: they make no stack, and the admin mounts one again
  it('but a copy and a restore, which make no stack, come without', async () => {
    expect((await post({ template: 'workspace', create_inner_stack: false })).status).toBe(201)
    const { createSandboxRequest } = await import('../../../services/sandboxCreate')
    const res = await createSandboxRequest({ sub: 'u@example.com', role: 'user', via: 'session' } as never, { name: 'shop', template: 'workspace', runtime: 'sysbox', create_inner_stack: false }, { restoreJob: 'job' })
    expect(res.status).toBe(201)
  })
  it('what the executor says of the folder is the answer', async () => {
    const { MountError } = await import('../../../services/hostMounts')
    vi.mocked(sandboxService.createSandbox).mockRejectedValueOnce(new MountError('the host folder /data/x does not exist', 400))
    expect(await post({ mounts: [{ host: '/data/x' }] })).toEqual({ status: 400, error: 'the host folder /data/x does not exist' })
  })
})
