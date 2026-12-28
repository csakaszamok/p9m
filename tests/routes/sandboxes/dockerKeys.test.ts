import { describe, it, expect, vi } from 'vitest'
import { otherHttpsPort } from '../../../services/publicPorts'

vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
vi.mock('../../../services/sandbox', () => ({ sandboxService: { rotateDockerKeys: vi.fn(async () => {}), getSandbox: vi.fn(async (_caller: unknown, n: string) => {
  if (n === 'p9m-a') return { name: n, owner: 'u@example.com', status: 'running' }
  if (n === 'p9m-b') return { name: n, owner: 'other@example.com', status: 'running' }
  if (n === 'p9m-deep') return { name: n, owner: 'u@example.com', status: 'deep_sleep' }
  throw new Error(`Sandbox not found: ${n}`)
}) } }))
vi.mock('../../../services/tokens', () => ({
  resolveToken: vi.fn((t: string) => t === 'p9m_u' ? { owner: 'u@example.com', sandbox: null } : t === 'p9m_scoped' ? { owner: 'u@example.com', sandbox: 'p9m-a' } : null),
}))
let ca: string | null = null
vi.mock('../../../services/consoleTls', async orig => ({ ...(await orig<object>()), strictCa: () => ca }))
vi.mock('../../../services/dockerAccess', () => ({ dockerAccessInfo: () => ({ host: 'a-docker.lvh.me', ...otherHttpsPort(), state: 'needs-certs' }) }))
const { sandboxService } = await import('../../../services/sandbox')
const rotate = vi.mocked(sandboxService.rotateDockerKeys)
const { default: post } = await import('../../../routes/sandboxes/[name]/docker-keys/POST')
const req = (n: string, t?: string) => new Request(`http://localhost/sandboxes/${n}/docker-keys`, { method: 'POST', headers: t ? { Authorization: `Bearer ${t}` } : {} })

describe('POST /sandboxes/:name/docker-keys', () => {
  it('regenerates for the owner and the admin', async () => {
    for (const t of ['p9m_u', 'admin-secret']) {
      const res = await post(req('p9m-a', t))
      expect(res.status, t).toBe(200)
      expect(await res.json()).toEqual({ name: 'p9m-a', docker_access: { host: 'a-docker.lvh.me', state: 'needs-certs' } })
    }
    expect(rotate).toHaveBeenLastCalledWith(expect.objectContaining({ role: 'admin' }), 'p9m-a', true)
  })
  it('with another public https port it says which', async () => {
    vi.stubEnv('HTTPS_PORT', '8443')
    try { expect((await (await post(req('p9m-a', 'p9m_u'))).json()).docker_access).toEqual({ host: 'a-docker.lvh.me', port: 8443, state: 'needs-certs' }) } finally { vi.stubEnv('HTTPS_PORT', undefined) }
  })
  it('where nobody gets in without a client certificate: the address that takes one, whatever its own certificate names', async () => {
    ca = 'the CA'
    try { expect((await (await post(req('p9m-a', 'p9m_u'))).json()).docker_access).toEqual({ host: 'a-docker-tcp.lvh.me', state: 'ready', certificate: true }) } finally { ca = null }
  })
  it('a token scoped to the sandbox may not (403); no sign-in 401; someone else\'s 404', async () => {
    expect((await post(req('p9m-a', 'p9m_scoped'))).status).toBe(403)
    expect((await post(req('p9m-a'))).status).toBe(401)
    expect((await post(req('p9m-b', 'p9m_u'))).status).toBe(404)
  })
})

describe('POST /sandboxes/:name/docker-keys, review fixes', () => {
  it('a restart that fails is reported: the certificates are new, the sandbox needs a restart', async () => {
    rotate.mockRejectedValueOnce(new Error('compose start failed'))
    const res = await post(req('p9m-a', 'p9m_u'))
    expect(res.status).toBe(500)
    expect((await res.json()).error).toBe('new certificates are in place, but the restart failed (compose start failed): restart the sandbox')
  })
  it('a sandbox in deep sleep gets its certificates without a restart (they load when it wakes)', async () => {
    rotate.mockClear()
    expect((await post(req('p9m-deep', 'p9m_u'))).status).toBe(200)
    expect(rotate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sub: 'u@example.com' }), 'p9m-deep', false)
  })
})
