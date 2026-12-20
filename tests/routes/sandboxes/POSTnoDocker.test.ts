import { describe, it, expect, vi } from 'vitest'

// A runtime that runs no Docker (capabilities.docker false) takes only a template without services
vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
vi.stubEnv('ALLOWED_RUNTIMES', 'all')

vi.mock('../../../services/quota', () => ({ reserveSandboxSlot: vi.fn(async () => ({ ok: true, release: vi.fn() })) }))
vi.mock('../../../services/sandbox', () => ({
  sandboxService: {
    createSandbox: vi.fn(async (_caller: unknown, { rawName: name }: { rawName: string }) => ({ name, docker_host: '', ca_cert: '', client_cert: '', client_key: '' })),
    suggestName: vi.fn(async () => 'k3x9q2'),
  }
}))
vi.mock('../../../services/tokens', () => ({ resolveToken: vi.fn(() => null), addCreatedSandbox: vi.fn() }))
vi.mock('../../../services/docker', () => ({ hostResources: vi.fn(async () => ({ cpus: 20, memory: 32 * 1024 ** 3 })), dockerRuntimes: vi.fn(async () => ['runc', 'sysbox-runc']), dockerHostInfo: vi.fn(async () => ({ OperatingSystem: 'Ubuntu 24.04', KernelVersion: '6.8.0' })) }))
vi.mock('../../../services/sysboxVersion', async importActual => ({ ...await importActual<typeof import('../../../services/sysboxVersion')>(), sysboxVersion: vi.fn(async () => [0, 7, 1]) }))
vi.mock('../../../services/templateLoader', () => {
  const all = [{ name: 'starter', compose: { services: { web: {} } } }, { name: 'empty', compose: {} }]
  return { listTemplates: () => all, loadTemplate: (n: string) => all.find(t => t.name === n) }
})
vi.mock('../../../services/runtimeLoader', async importActual => {
  const actual = await importActual<typeof import('../../../services/runtimeLoader')>()
  const runtimes: Record<string, { docker: boolean; apps: 'labels' | 'declared' }> = { sysbox: { docker: true, apps: 'labels' }, vm: { docker: false, apps: 'declared' } }
  const load = (n: string) => ({ name: n, description: n, capabilities: runtimes[n], docker_compose: { services: { sandbox: { runtime: 'sysbox-runc' } } } })
  return { ...actual, listRuntimes: () => Object.keys(runtimes).map(load), loadRuntime: load }
})

const { default: handler } = await import('../../../routes/sandboxes/POST')
const { sandboxService } = await import('../../../services/sandbox')
const post = (body: unknown) => handler(new Request('http://localhost/sandboxes', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-secret' }, body: JSON.stringify(body) }))

describe('POST /sandboxes on a runtime that runs no Docker', () => {
  it('a template with services: 400, the sandbox is not made', async () => {
    vi.mocked(sandboxService.createSandbox).mockClear()
    const res = await post({ name: 'vm1', runtime: 'vm', template: 'starter' })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('this runtime runs no Docker: only the empty template')
    expect(sandboxService.createSandbox).not.toHaveBeenCalled()
  })
  it('the empty template: made', async () => {
    const res = await post({ name: 'vm2', runtime: 'vm', template: 'empty' })
    expect(res.status).toBe(201)
  })
  it('a Docker runtime still takes a template with services', async () => {
    const res = await post({ name: 'sb1', runtime: 'sysbox', template: 'starter' })
    expect(res.status).toBe(201)
  })
})
