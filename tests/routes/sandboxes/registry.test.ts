import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'

vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
vi.mock('../../../services/sandbox', () => ({ sandboxService: { getSandbox: vi.fn(async (_caller: unknown, n: string) => {
  if (n === 'p9m-shop') return { name: n, owner: 'u@example.com', status: 'running' }
  if (n === 'p9m-other') return { name: n, owner: 'x@example.com', status: 'running' }
  throw new Error(`Sandbox not found: ${n}`)
}) } }))
vi.mock('../../../services/tokens', () => ({ resolveToken: vi.fn((t: string) => t === 'p9m_scoped' ? { owner: 'u@example.com', sandbox: 'p9m-shop' } : null) }))
vi.mock('../../../services/registryScans', () => ({
  reposOf: vi.fn(() => ['shop/todo']),
  versionsOf: vi.fn(() => [{ digest: 'sha256:a', state: 'flagged', tags: ['2'], pushed_at: 'x', findings: [{ file: 'app/.env', rule: 'env-file', sample: '' }] }]),
  forgetVersion: vi.fn(),
}))
const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(null, { status: 202 }))
vi.stubGlobal('fetch', fetchMock)
const S = await import('../../../services/registryScans')
const { default: get } = await import('../../../routes/sandboxes/[name]/registry/GET')
const { default: del } = await import('../../../routes/sandboxes/[name]/registry/[app]/[digest]/DELETE')
const { setExecutorForTests } = await import('../../../services/executor/index')
const tokens = vi.fn(async (_caller: unknown, _op: string, args: { want: Array<{ repo: string; actions: string[] }> }): Promise<unknown> =>
  ({ token: 'signed', who: 'owner', access: args.want.map(w => ({ type: 'repository', name: w.repo, actions: w.actions })) }))
beforeEach(() => { tokens.mockClear(); setExecutorForTests({ call: tokens } as never) })
afterEach(() => setExecutorForTests(null))
const h = { Authorization: 'Bearer p9m_scoped' }

describe('sandbox registry', () => {
  it('lists its repos and versions with scan results', async () => {
    const body = await (await get(new Request('http://localhost/sandboxes/p9m-shop/registry', { headers: h }))).json()
    expect(body.repos).toEqual([{ repo: 'shop/todo', versions: [expect.objectContaining({ digest: 'sha256:a', state: 'flagged' })] }])
    expect(body.registry).toBe('registry.lvh.me')
  })
  it('says how much of its limit they take; without that when it cannot be counted', async () => {
    const list = async () => (await get(new Request('http://localhost/sandboxes/p9m-shop/registry', { headers: h }))).json()
    const usage = { used: 5, loose: 1, limit: 10, full: null }
    tokens.mockResolvedValueOnce(usage)
    expect((await list()).usage).toEqual(usage)
    expect(tokens.mock.calls).toEqual([[expect.objectContaining({ sub: 'u@example.com', sandbox: 'p9m-shop' }), 'registry.usage', { name: 'p9m-shop' }]])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    tokens.mockRejectedValueOnce(new Error('not mounted'))
    expect(await list()).toMatchObject({ usage: null, repos: [{ repo: 'shop/todo' }] })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('p9m-shop'), 'not mounted')
    warn.mockRestore()
  })
  it('deletes a version in the registry and forgets it', async () => {
    const res = await del(new Request('http://localhost/sandboxes/p9m-shop/registry/todo/sha256:a', { method: 'DELETE', headers: h }))
    expect(res.status).toBe(200)
    expect(String(fetchMock.mock.calls[0][0])).toMatch(/\/v2\/shop\/todo\/manifests\/sha256:a$/)
    expect(S.forgetVersion).toHaveBeenCalledWith('shop/todo', 'sha256:a')
  })
  it('with a token the executor gave for the caller\'s own proof and that one repository', async () => {
    fetchMock.mockClear()
    await del(new Request('http://localhost/sandboxes/p9m-shop/registry/todo/sha256:a', { method: 'DELETE', headers: h }))
    expect(tokens.mock.calls).toEqual([[expect.objectContaining({ sub: 'u@example.com', role: 'user', sandbox: 'p9m-shop' }), 'registry.token', { want: [{ repo: 'shop/todo', actions: ['pull', 'delete'] }] }]])
    expect(fetchMock.mock.calls.length).toBeGreaterThan(0)
    for (const [, init] of fetchMock.mock.calls) expect((init!.headers as Record<string, string>).Authorization).toBe('Bearer signed')
  })
  it('nothing is sent to the registry, and nothing forgotten, when the executor does not give it', async () => {
    fetchMock.mockClear(); vi.mocked(S.forgetVersion).mockClear()
    tokens.mockResolvedValueOnce({ token: 'signed', who: 'owner', access: [{ type: 'repository', name: 'shop/todo', actions: ['pull'] }] })
    expect((await del(new Request('http://localhost/sandboxes/p9m-shop/registry/todo/sha256:a', { method: 'DELETE', headers: h }))).status).toBe(502)
    tokens.mockRejectedValueOnce(new Error('p9m-executor: down'))
    await expect(del(new Request('http://localhost/sandboxes/p9m-shop/registry/todo/sha256:a', { method: 'DELETE', headers: h }))).rejects.toThrow('down')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(S.forgetVersion).not.toHaveBeenCalled()
  })
  it('404 for an unknown version, and for another sandbox', async () => {
    vi.mocked(S.versionsOf).mockReturnValueOnce([])
    expect((await del(new Request('http://localhost/sandboxes/p9m-shop/registry/nope/sha256:a', { method: 'DELETE', headers: h }))).status).toBe(404)
    expect((await get(new Request('http://localhost/sandboxes/p9m-other/registry', { headers: h }))).status).toBe(404)
  })
})

describe('sandbox registry, review fixes', () => {
  it('deletes a version of a nested repo (shop/team/api), and the platform manifests of an index', async () => {
    vi.mocked(S.versionsOf).mockReturnValue([{ digest: 'sha256:idx', state: 'flagged', tags: ['1'], pushed_at: 'x', findings: [] }] as never)
    fetchMock.mockReset()
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'GET') return new Response(JSON.stringify({ manifests: [{ digest: 'sha256:amd64' }, { digest: 'sha256:arm64' }] }))
      return new Response(null, { status: 202 })
    })
    const res = await del(new Request('http://localhost/sandboxes/p9m-shop/registry/team%2Fapi/sha256:idx', { method: 'DELETE', headers: h }))
    expect(res.status).toBe(200)
    const deletes = fetchMock.mock.calls.filter(c => c[1]?.method === 'DELETE').map(c => String(c[0]).replace(/^.*\/v2\//, ''))
    expect(deletes).toEqual(['shop/team/api/manifests/sha256:amd64', 'shop/team/api/manifests/sha256:arm64', 'shop/team/api/manifests/sha256:idx'])
  })
  it('a malformed escape is a 404, not a crash', async () => {
    expect((await del(new Request('http://localhost/sandboxes/p9m-shop/registry/%E0/sha256:a', { method: 'DELETE', headers: h }))).status).toBe(404)
  })
})
