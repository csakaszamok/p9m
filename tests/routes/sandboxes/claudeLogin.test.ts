import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
vi.mock('../../../services/sandbox', () => ({
  sandboxService: {
    getSandbox: vi.fn(async (_caller: unknown, n: string) => {
      if (n === 'p9m-a' || n === 'p9m-vm') return { name: n, owner: 'u@example.com', status: 'running' }
      if (n === 'p9m-zz') return { name: n, owner: 'u@example.com', status: 'exited' }
      if (n === 'p9m-b') return { name: n, owner: 'other@example.com', status: 'running' }
      throw new Error(`Sandbox not found: ${n}`)
    }),
  },
}))
vi.mock('../../../services/tokens', () => ({
  resolveToken: vi.fn((t: string) => t === 'p9m_u' ? { owner: 'u@example.com', sandbox: null } : t === 'p9m_scoped' ? { owner: 'u@example.com', sandbox: 'p9m-a' } : null),
}))
vi.mock('../../../services/capabilities', () => ({ hasDocker: vi.fn((n: string) => n !== 'p9m-vm') }))
const state = { stored: false, checked_at: '2026-12-17T10:00:00.000Z' }
vi.mock('../../../services/executor/claudeLogin', () => ({ removeClaudeLogin: vi.fn(async () => state) }))
const { removeClaudeLogin } = await import('../../../services/executor/claudeLogin')
const { default: del } = await import('../../../routes/sandboxes/[name]/claude-login/DELETE')
const req = (n: string, token?: string) => new Request(`http://localhost/sandboxes/${n}/claude-login`, { method: 'DELETE', headers: token ? { Authorization: `Bearer ${token}` } : {} })

describe('DELETE /sandboxes/:name/claude-login', () => {
  beforeEach(() => { vi.mocked(removeClaudeLogin).mockClear() })

  it('removes it and returns what is there now (owner, the sandbox\'s token, admin)', async () => {
    for (const t of ['p9m_u', 'p9m_scoped', 'admin-secret']) {
      const res = await del(req('p9m-a', t))
      expect(res.status, t).toBe(200)
      expect(await res.json()).toEqual({ claude_login: state })
      expect(removeClaudeLogin).toHaveBeenLastCalledWith('p9m-a')
    }
  })

  it('401 without sign-in, 404 for someone else\'s or a missing sandbox', async () => {
    expect((await del(req('p9m-a'))).status).toBe(401)
    expect((await del(req('p9m-b', 'p9m_u'))).status).toBe(404)
    expect((await del(req('p9m-nope', 'p9m_u'))).status).toBe(404)
    expect(removeClaudeLogin).not.toHaveBeenCalled()
  })

  it('409 for a sandbox that is not running, and nothing is run in it', async () => {
    const res = await del(req('p9m-zz', 'p9m_u'))
    expect(res.status).toBe(409)
    expect((await res.json()).error).toBe('not running: start it first')
    expect(removeClaudeLogin).not.toHaveBeenCalled()
  })

  it('409 for a sandbox without Docker', async () => {
    const res = await del(req('p9m-vm', 'p9m_u'))
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'this sandbox runs no Docker' })
  })

  it('502 when it could not be removed', async () => {
    vi.mocked(removeClaudeLogin).mockRejectedValueOnce(new Error('the login could not be removed: try again'))
    const res = await del(req('p9m-a', 'p9m_u'))
    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({ error: 'the login could not be removed: try again' })
  })
})
