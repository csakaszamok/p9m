import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'

vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
// Every runtime, as in development (the default, sysbox only, has its own test)
vi.stubEnv('ALLOWED_RUNTIMES', 'all')
vi.mock('../../services/tokens', () => ({ resolveToken: vi.fn(() => null) }))
const FILES = [{ name: 'sysbox', description: 'Sysbox', docker_compose: {}, daemon_json: { tls: true } }, { name: 'qemu', description: 'QEMU', docker_compose: {} }, { name: 'vm', description: 'VM (no Docker)', docker_compose: {}, capabilities: { docker: false, apps: 'declared' } }]
let files: object[] = FILES
// Only gvisor asks Docker for an OCI runtime here: the others are never missing for want of one
vi.mock('../../services/runtimeLoader', () => ({
  listRuntimes: () => files,
  readRuntime: (name: string) => ({ docker_compose: { services: { sandbox: name === 'gvisor' ? { runtime: 'gvisor' } : {} } } }),
}))
let ociRuntimes: string[] = []
/** What Docker says its host is; an Error: it cannot be asked */
let os: string | Error = 'Ubuntu 24.04'
vi.mock('../../services/docker', async original => ({
  ...await original<object>(),
  dockerRuntimes: vi.fn(async () => ociRuntimes),
  dockerHostInfo: vi.fn(async () => { if (os instanceof Error) throw os; return { OperatingSystem: os } }),
}))
vi.mock('../../services/gvisorVersion', async original => ({ ...await original<object>(), gvisorVersion: vi.fn(async () => null) }))
let desktopWindows = false
let kvm: string | null = null
vi.mock('../../services/qemuHost', () => ({
  KVM_UNCHECKED: 'cannot check KVM right now', onDockerDesktopWindows: vi.fn(async () => desktopWindows), kvmProblem: vi.fn(async () => kvm),
  onDockerDesktop: vi.fn(async () => { if (os instanceof Error) throw os; return os === 'Docker Desktop' }),
}))
vi.mock('../../services/templateLoader', () => ({
  listTemplates: () => [{ name: 'starter', description: 'Portainer', compose: {}, before_script: 'secret' }, { name: 'tcp-demo', description: 'TCP demo', compose: {} }, { name: 'empty', description: 'Empty', compose: {} },
    // Only for a create with a host folder, which the forms and lists that read this have not
    { name: 'workspace', description: 'A folder', compose: {}, needs_mount: '/mnt/workspace' }],
  loadTemplate: (name: string) => {
    if (name !== 'starter') throw new Error(`Template not found: ${name}`)
    return { name: 'starter', description: 'Portainer', compose: {} }
  },
  loadTemplateText: (name: string) => {
    if (name !== 'starter') throw new Error(`Template not found: ${name}`)
    return '# starter\nservices: {}\n'
  },
}))

const { default: runtimes, openapi } = await import('../../routes/runtimes/GET')
const { _resetDefaultRuntime } = await import('../../services/defaultRuntime')
const { default: templates } = await import('../../routes/templates/GET')
const { default: templateOne } = await import('../../routes/templates/[name]/GET')
const req = (path: string, auth: string | null = 'Bearer admin-secret') =>
  new Request(`http://localhost${path}`, { headers: auth ? { Authorization: auth } : {} })

describe('GET /runtimes and GET /templates', () => {
  it('list name, description and which one is the default (nothing else)', async () => {
    expect(await (await runtimes(req('/runtimes'))).json()).toEqual([
      { name: 'sysbox', description: 'Sysbox', default: true, missing: null, docker: true, instant: false, beta: false },
      { name: 'vm', description: 'VM (no Docker)', default: false, missing: null, docker: false, instant: false, beta: false },
    ])
    expect(await (await templates(req('/templates'))).json()).toEqual([
      { name: 'starter', description: 'Portainer', default: false, missing: null },
      { name: 'tcp-demo', description: 'TCP demo', default: false, missing: null },
      { name: 'empty', description: 'Empty', default: true, missing: null },
    ])
  })

  it('say instant for the default runtime only, and only while sandboxes of it are kept ready', async () => {
    const { executor } = await import('../../services/executor')
    const real = executor().call.bind(executor())
    const spy = vi.spyOn(executor(), 'call').mockImplementation((async (caller: never, op: never, args: { want?: string[] }) =>
      args.want?.includes('instant') ? { ...await real(caller, op, args as never) as object, instant: true } : real(caller, op, args as never)) as never)
    try {
      expect((await (await runtimes(req('/runtimes'))).json()).map((r: { name: string; instant: boolean }) => [r.name, r.instant])).toEqual([['sysbox', true], ['vm', false]])
    } finally { spy.mockRestore() }
  })

  it('follow DEFAULT_RUNTIME / DEFAULT_TEMPLATE', async () => {
    vi.stubEnv('DEFAULT_RUNTIME', 'sysbox')
    vi.stubEnv('DEFAULT_TEMPLATE', 'tcp-demo')
    try {
      expect((await (await runtimes(req('/runtimes'))).json()).find((r: { default: boolean }) => r.default).name).toBe('sysbox')
      expect((await (await templates(req('/templates'))).json()).find((t: { default: boolean }) => t.default).name).toBe('tcp-demo')
    } finally { delete process.env.DEFAULT_RUNTIME; delete process.env.DEFAULT_TEMPLATE }
  })

  it('list only the runtimes in ALLOWED_RUNTIMES', async () => {
    vi.stubEnv('DEFAULT_RUNTIME', 'sysbox')
    vi.stubEnv('ALLOWED_RUNTIMES', 'sysbox')
    try {
      expect((await (await runtimes(req('/runtimes'))).json()).map((r: { name: string }) => r.name)).toEqual(['sysbox'])
    } finally { vi.stubEnv('ALLOWED_RUNTIMES', 'all'); vi.stubEnv('DEFAULT_RUNTIME', '') }
  })

  it('qemu is not listed on a host that is not Docker Desktop for Windows, unless ALLOWED_RUNTIMES names it (the default list, empty as compose passes it, does not)', async () => {
    try {
      vi.stubEnv('ALLOWED_RUNTIMES', '')
      expect((await (await runtimes(req('/runtimes'))).json()).map((r: { name: string }) => r.name)).toEqual(['sysbox'])
      vi.stubEnv('ALLOWED_RUNTIMES', 'sysbox,qemu')
      expect((await (await runtimes(req('/runtimes'))).json()).map((r: { name: string }) => r.name)).toEqual(['sysbox', 'qemu'])
    } finally { vi.stubEnv('ALLOWED_RUNTIMES', 'all') }
  })

  it('each runtime says why it cannot run here (missing), qemu on Docker Desktop for Windows without KVM too', async () => {
    desktopWindows = true; kvm = 'no /dev/kvm'
    try {
      const qemu = (await (await runtimes(req('/runtimes'))).json()).find((r: { name: string }) => r.name === 'qemu')
      expect(qemu.missing).toMatch(/^KVM is not available in Docker Desktop/)
      kvm = null
      expect((await (await runtimes(req('/runtimes'))).json()).find((r: { name: string }) => r.name === 'qemu').missing).toBeNull()
    } finally { desktopWindows = false; kvm = null }
  })

  it('require authentication', async () => {
    expect((await runtimes(req('/runtimes', null))).status).toBe(401)
    expect((await templates(req('/templates', null))).status).toBe(401)
  })
})

describe('GET /runtimes: beta marks, and gvisor', () => {
  type Listed = { name: string; beta: boolean; missing: string | null }
  const list = async (): Promise<Listed[]> => (await runtimes(req('/runtimes'))).json()
  const names = async () => (await list()).map(r => r.name)
  const gvisor = async () => (await list()).find(r => r.name === 'gvisor')

  beforeEach(() => {
    files = ['sysbox', 'sysbox-vm', 'kata', 'qemu', 'gvisor'].map(name => ({ name, description: name, docker_compose: {} }))
    ociRuntimes = []
    os = 'Ubuntu 24.04'
    _resetDefaultRuntime()
    // The default list, as compose passes it
    vi.stubEnv('ALLOWED_RUNTIMES', '')
  })
  afterAll(() => { files = FILES; vi.stubEnv('ALLOWED_RUNTIMES', 'all') })

  it('kata and qemu are beta, gvisor and the sysbox ones are not, and the schema has the field', async () => {
    // qemu is listed on a Windows desktop, or when named
    vi.stubEnv('ALLOWED_RUNTIMES', 'sysbox,sysbox-vm,kata,qemu,gvisor')
    ociRuntimes = ['gvisor']
    expect((await list()).map(r => [r.name, r.beta])).toEqual([['sysbox', false], ['sysbox-vm', false], ['kata', true], ['qemu', true], ['gvisor', false]])
    expect(openapi.responses[200].content['application/json'].schema.items.properties).toHaveProperty('beta', { type: 'boolean' })
  })

  it('a Linux server without gVisor does not list it', async () => {
    expect(await names()).toEqual(['sysbox', 'sysbox-vm'])
    // `all` names no runtime
    vi.stubEnv('ALLOWED_RUNTIMES', 'all')
    expect(await names()).toEqual(['sysbox', 'sysbox-vm', 'kata'])
  })

  it('gvisor is listed where it can run', async () => {
    ociRuntimes = ['runc', 'gvisor']
    expect(await gvisor()).toMatchObject({ missing: null })
  })

  it('on Docker Desktop it is listed with why it cannot run', async () => {
    os = 'Docker Desktop'
    expect((await gvisor())?.missing).toMatch(/^gVisor is not set up in this Docker Desktop/)
  })

  it('named by ALLOWED_RUNTIMES, it is listed with why it cannot run', async () => {
    vi.stubEnv('ALLOWED_RUNTIMES', 'sysbox,gVisor')
    expect((await gvisor())?.missing).toMatch(/^gVisor is not installed/)
  })

  it('a host that cannot be asked: not listed, and the rest still is', async () => {
    os = new Error('Docker did not say what host this is: try again in a minute')
    expect(await names()).toEqual(['sysbox', 'sysbox-vm'])
    // An operator who named it hears why
    vi.stubEnv('ALLOWED_RUNTIMES', 'sysbox,gvisor')
    expect((await gvisor())?.missing).toBe('Docker did not say what host this is: try again in a minute')
  })
})

describe('GET /runtimes: its default', () => {
  type Listed = { name: string; default: boolean; instant: boolean; missing: string | null }
  const list = async (): Promise<Listed[]> => {
    const res = await runtimes(req('/runtimes'))
    expect(res.status).toBe(200)
    return res.json()
  }

  beforeEach(() => {
    files = ['sysbox', 'sysbox-vm', 'gvisor'].map(name => ({ name, description: name, docker_compose: {} }))
    ociRuntimes = []
    os = 'Ubuntu 24.04'
    _resetDefaultRuntime()
    vi.stubEnv('ALLOWED_RUNTIMES', '')
  })
  afterEach(() => { vi.stubEnv('DEFAULT_RUNTIME', ''); vi.stubEnv('P9M_GVISOR_SERVICE', '') })
  afterAll(() => { files = FILES; vi.stubEnv('ALLOWED_RUNTIMES', 'all') })

  it('DEFAULT_RUNTIME=gvisor where it cannot run: listed all the same, as the default, with why', async () => {
    vi.stubEnv('DEFAULT_RUNTIME', 'gvisor')
    expect((await list()).find(r => r.name === 'gvisor')).toMatchObject({ default: true, missing: expect.stringMatching(/^gVisor is not installed/) })
    // auto picks sysbox there: still hidden
    vi.stubEnv('DEFAULT_RUNTIME', 'auto')
    expect((await list()).map(r => [r.name, r.default])).toEqual([['sysbox', true], ['sysbox-vm', false]])
  })

  it('a default that cannot be told yet (p9m-gvisor, and Docker names no system): the list comes, with none marked', async () => {
    vi.stubEnv('P9M_GVISOR_SERVICE', 'on')
    os = new Error('Docker did not say what host this is: try again in a minute')
    expect((await list()).map(r => [r.name, r.default, r.instant])).toEqual([['sysbox', false, false], ['sysbox-vm', false, false]])
  })
})

describe('GET /templates/:name', () => {
  it('gives the compose text as written', async () => {
    expect(await (await templateOne(req('/templates/starter'))).json())
      .toEqual({ name: 'starter', description: 'Portainer', default: false, compose: '# starter\nservices: {}\n' })
  })
  it('404s an unknown template and 401s without a login', async () => {
    const res = await templateOne(req('/templates/nope'))
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'Template not found' })
    const removed = await templateOne(req('/templates/dind-standard'))
    expect([removed.status, (await removed.json()).error]).toEqual([404, expect.stringContaining('take portainer instead')])
    expect((await templateOne(req('/templates/starter', null))).status).toBe(401)
  })
})
