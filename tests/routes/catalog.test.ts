import { describe, it, expect, vi } from 'vitest'

vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
// Every runtime, as in development (the default, sysbox only, has its own test)
vi.stubEnv('ALLOWED_RUNTIMES', 'all')
vi.mock('../../services/tokens', () => ({ resolveToken: vi.fn(() => null) }))
vi.mock('../../services/runtimeLoader', () => ({
  listRuntimes: () => [{ name: 'sysbox', description: 'Sysbox', docker_compose: {}, daemon_json: { tls: true } }, { name: 'qemu', description: 'QEMU', docker_compose: {} }, { name: 'vm', description: 'VM (no Docker)', docker_compose: {}, capabilities: { docker: false, apps: 'declared' } }]
}))
let desktopWindows = false
let kvm: string | null = null
vi.mock('../../services/qemuHost', () => ({ KVM_UNCHECKED: 'cannot check KVM right now', onDockerDesktopWindows: vi.fn(async () => desktopWindows), kvmProblem: vi.fn(async () => kvm) }))
vi.mock('../../services/templateLoader', () => ({
  listTemplates: () => [{ name: 'starter', description: 'Portainer', compose: {}, before_script: 'secret' }, { name: 'tcp-demo', description: 'TCP demo', compose: {} }, { name: 'empty', description: 'Empty', compose: {} }],
  loadTemplate: (name: string) => {
    if (name !== 'starter') throw new Error(`Template not found: ${name}`)
    return { name: 'starter', description: 'Portainer', compose: {} }
  },
  loadTemplateText: (name: string) => {
    if (name !== 'starter') throw new Error(`Template not found: ${name}`)
    return '# starter\nservices: {}\n'
  },
}))

const { default: runtimes } = await import('../../routes/runtimes/GET')
const { default: templates } = await import('../../routes/templates/GET')
const { default: templateOne } = await import('../../routes/templates/[name]/GET')
const req = (path: string, auth: string | null = 'Bearer admin-secret') =>
  new Request(`http://localhost${path}`, { headers: auth ? { Authorization: auth } : {} })

describe('GET /runtimes and GET /templates', () => {
  it('list name, description and which one is the default (nothing else)', async () => {
    expect(await (await runtimes(req('/runtimes'))).json()).toEqual([
      { name: 'sysbox', description: 'Sysbox', default: true, missing: null, docker: true, instant: false },
      { name: 'vm', description: 'VM (no Docker)', default: false, missing: null, docker: false, instant: false },
    ])
    expect(await (await templates(req('/templates'))).json()).toEqual([
      { name: 'starter', description: 'Portainer', default: false },
      { name: 'tcp-demo', description: 'TCP demo', default: false },
      { name: 'empty', description: 'Empty', default: true },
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

describe('GET /templates/:name', () => {
  it('gives the compose text as written', async () => {
    expect(await (await templateOne(req('/templates/starter'))).json())
      .toEqual({ name: 'starter', description: 'Portainer', default: false, compose: '# starter\nservices: {}\n' })
  })
  it('404s an unknown template and 401s without a login', async () => {
    const res = await templateOne(req('/templates/nope'))
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'Template not found' })
    expect((await templateOne(req('/templates/starter', null))).status).toBe(401)
  })
})
