import { describe, it, expect, vi, beforeEach } from 'vitest'

// The routes that need a sandbox's inner Docker answer 409 for one that runs none, after the owner check
vi.stubEnv('ADMIN_TOKEN', 'admin-secret')

let docker = true
vi.mock('../../services/capabilities', () => ({ hasDocker: vi.fn(() => docker) }))
vi.mock('../../services/access', () => ({
  getOwnedSandbox: vi.fn(async (_p: unknown, name: string) => {
    if (name === 'p9m-stranger') throw new Error(`Sandbox not found: ${name}`)
    return { name, owner: 'admin', status: 'running' }
  }),
}))
vi.mock('../../services/dockerAccess', () => ({
  dockerAccessState: vi.fn(() => 'ready'), dockerHostName: vi.fn(() => 'x-docker.lvh.me'), dockerAccessInfo: vi.fn(() => ({})),
}))
vi.mock('../../services/sandbox', async orig => {
  const real = await orig<typeof import('../../services/sandbox')>()
  return { ...real, sandboxService: { ...real.sandboxService, rotateDockerKeys: vi.fn(async () => {}) } }
})
vi.mock('../../services/agentExport', () => ({ prepareExport: vi.fn(() => () => [{ path: 'p9m/p9m.env', data: 'X=1' }]) }))
vi.mock('../../services/tokens', () => ({ createToken: vi.fn(() => ({ token: 'p9m_t', info: { id: 't1' } })) }))
vi.mock('../../services/portainerToken', () => ({ portainerAccess: vi.fn(async () => ({ skipped: 'none' })) }))
vi.mock('../../services/projectLink', () => ({
  readDockerKeys: vi.fn(() => ({ ca_cert: 'a', client_cert: 'b', client_key: 'c' })), checkDockerKeys: vi.fn(),
  issueProjectLink: vi.fn(() => 'link'), sandboxOfOwner: vi.fn(() => ({ owner: 'admin', created: null })), projectLinkAnswer: vi.fn(() => ({ url: 'u' })),
}))
vi.mock('../../services/claudeCode', () => ({ claudeCodeInfo: vi.fn(() => ({ address: 'a', user: 'agent', host_keys: [] })) }))
vi.mock('../../services/claudeCodeUp', () => ({ claudeCodeUp: vi.fn(async () => ({})), errorTail: vi.fn(() => '') }))
vi.mock('../../services/sandboxContainers', () => ({ sandboxContainers: vi.fn(async () => ({ rows: [] })) }))
vi.mock('../../services/sandboxVolumes', () => ({ sandboxVolumes: vi.fn(async () => ({ rows: [] })) }))
vi.mock('../../services/sandboxLogs', () => ({
  acquireViewer: vi.fn(() => () => {}), innerLogSource: vi.fn(), sseLogStream: vi.fn(() => new ReadableStream({ start: c => c.close() })),
}))

type Handler = (r: Request) => Promise<Response>
const HANDLERS: Record<string, Handler> = {
  'docker-keys/POST.ts': (await import('../../routes/sandboxes/[name]/docker-keys/POST')).default,
  'export/POST.ts': (await import('../../routes/sandboxes/[name]/export/POST')).default,
  'project-link/POST.ts': (await import('../../routes/sandboxes/[name]/project-link/POST')).default,
  'claude-code/POST.ts': (await import('../../routes/sandboxes/[name]/claude-code/POST')).default,
  'containers/GET.ts': (await import('../../routes/sandboxes/[name]/containers/GET')).default,
  'volumes/GET.ts': (await import('../../routes/sandboxes/[name]/volumes/GET')).default,
  'logs/stream/GET.ts': (await import('../../routes/sandboxes/[name]/logs/stream/GET')).default,
  'GET.ts': (await import('../../routes/sandboxes/[name]/GET')).default,
}
const route = async (p: string) => HANDLERS[p]
const call = async (file: string, method: string, path: string, name = 'p9m-vm') => (await route(file))(new Request(`http://localhost/sandboxes/${name}${path}`, {
  method, headers: { Authorization: 'Bearer admin-secret', 'Content-Type': 'application/json' }, ...(method === 'POST' ? { body: '{}' } : {}),
}))
const ROUTES: [string, string, string][] = [
  ['docker-keys/POST.ts', 'POST', '/docker-keys'],
  ['export/POST.ts', 'POST', '/export'],
  ['project-link/POST.ts', 'POST', '/project-link'],
  ['claude-code/POST.ts', 'POST', '/claude-code'],
  ['containers/GET.ts', 'GET', '/containers'],
  ['volumes/GET.ts', 'GET', '/volumes'],
  ['logs/stream/GET.ts', 'GET', '/logs/stream'],
  ['GET.ts', 'GET', '?include_keys=true'],
]

describe('routes that need the sandbox Docker', () => {
  beforeEach(() => { docker = true })
  for (const [file, method, path] of ROUTES) {
    it(`${method} ${path}: 409 for a sandbox without Docker`, async () => {
      docker = false
      const res = await call(file, method, path)
      expect(res.status).toBe(409)
      expect(await res.json()).toEqual({ error: 'this sandbox runs no Docker' })
    })
    it(`${method} ${path}: a stranger still gets 404, not 409`, async () => {
      docker = false
      const res = await call(file, method, path, 'p9m-stranger')
      expect(res.status).toBe(404)
    })
    if (file !== 'GET.ts') it(`${method} ${path}: a Docker sandbox goes on as before`, async () => {
      const res = await call(file, method, path)
      expect(res.status).not.toBe(409)
    })
  }
})
