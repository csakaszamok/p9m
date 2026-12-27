import { describe, it, expect, vi } from 'vitest'

vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
vi.mock('../../../services/tokens', () => ({ resolveToken: vi.fn((t: string) => t === 'p9m_scoped' ? { owner: 'u@x', sandbox: 'p9m-a' } : t === 'p9m_u' ? { owner: 'u@x', sandbox: null } : null) }))
let host: { defaultRuntime: string; os: { OperatingSystem: string }; runtimes: string[] } | Error
vi.mock('../../../services/hostInfo', () => ({ hostInfo: vi.fn(async () => { if (host instanceof Error) throw host; return host }) }))
vi.mock('../../../services/summary', () => ({ summaryFor: vi.fn(async (p: { sub: string; role: string }) => ({ who: p.sub, role: p.role })) }))

const { default: get } = await import('../../../routes/sandboxes/summary/GET')
const req = (t?: string) => new Request('http://localhost/sandboxes/summary', { headers: t ? { Authorization: `Bearer ${t}` } : {} })

describe('GET /sandboxes/summary', () => {
  const linux = { defaultRuntime: 'sysbox', os: { OperatingSystem: 'Ubuntu 24.04' }, runtimes: ['runc', 'sysbox-runc'] }
  const of = async (t: string) => (await get(req(t))).json()
  it('the admin of a Linux server without gVisor is told what to install; a user is not', async () => {
    host = linux
    expect((await of('admin-secret')).runtime_hint).toContain('scripts/install-gvisor.sh')
    expect(await of('p9m_u')).not.toHaveProperty('runtime_hint')
  })
  it('an admin whose ALLOWED_RUNTIMES leaves gvisor out chose that: nothing on the Overview', async () => {
    host = linux
    vi.stubEnv('ALLOWED_RUNTIMES', 'sysbox')
    try { expect(await of('admin-secret')).toEqual({ who: 'admin', role: 'admin' }) } finally { vi.stubEnv('ALLOWED_RUNTIMES', '') }
  })
  it('on gVisor, and where the host cannot be asked: the summary without the line', async () => {
    for (const h of [{ ...linux, defaultRuntime: 'gvisor' }, new Error('no Docker')]) {
      host = h
      expect(await of('admin-secret')).toEqual({ who: 'admin', role: 'admin' })
    }
  })
  it("the caller's summary: a user's own, the admin's of the server", async () => {
    expect(await (await get(req('p9m_u'))).json()).toEqual({ who: 'u@x', role: 'user' })
    expect((await (await get(req('admin-secret'))).json()).role).toBe('admin')
  })
  it('401 without a token; 403 with a token limited to one sandbox', async () => {
    expect((await get(req())).status).toBe(401)
    expect((await get(req('p9m_scoped'))).status).toBe(403)
  })
})
