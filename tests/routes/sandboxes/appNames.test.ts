import { describe, it, expect, vi, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

vi.stubEnv('SESSION_SECRET', 'test-secret')
vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
vi.stubEnv('HOST_DOMAIN', 'example.com')

const sandboxes = [
  { name: 'p9m-a1', owner: 'alice@example.com', status: 'running' },
  { name: 'p9m-shop', owner: 'bob@example.com', status: 'running' },
]
vi.mock('../../../services/sandbox', () => ({
  sandboxService: {
    getSandbox: vi.fn(async (_caller: unknown, name: string) => {
      const s = sandboxes.find(x => x.name === name)
      if (!s) throw new Error(`Sandbox not found: ${name}`)
      return s
    }),
  },
}))
vi.mock('../../../services/tokens', () => ({
  resolveToken: vi.fn((t: string) => t === 'p9m_alice' ? { owner: 'alice@example.com', sandbox: null } : t === 'p9m_scoped' ? { owner: 'alice@example.com', sandbox: 'p9m-a1' } : null),
}))
// Each sandbox's directory is a temp dir
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-appnames-route-'))
const dirOf = (n: string) => { const d = path.join(root, n); fs.mkdirSync(d, { recursive: true }); return d }
vi.mock('../../../services/sandboxPaths', async orig => ({
  ...(await orig<typeof import('../../../services/sandboxPaths')>()),
  sandboxDir: (n: string) => sandboxes.some(s => s.name === n) ? dirOf(n) : null,
  listSandboxDirs: () => sandboxes.map(s => ({ name: s.name, owner: s.owner, dir: dirOf(s.name), legacy: false })),
  allSandboxDirs: () => sandboxes.map(s => ({ name: s.name, dir: dirOf(s.name), nobodys: false })),
}))
const { default: put } = await import('../../../routes/sandboxes/[name]/app-names/PUT')
const { readGrants } = await import('../../../services/appNames')

const req = (name: string, token: string | null, body: unknown) => new Request(`http://p9m.example.com/sandboxes/${name}/app-names`, {
  method: 'PUT', headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' }, body: JSON.stringify(body),
})

describe('PUT /sandboxes/<name>/app-names', () => {
  beforeEach(() => { fs.rmSync(root, { recursive: true, force: true }); fs.mkdirSync(root) })
  it('the admin sets them', async () => {
    const r = await put(req('p9m-a1', 'admin-secret', { names: ['AAA', 'aaa-*'] }))
    expect(r.status).toBe(200)
    expect(await r.json()).toEqual({ name: 'p9m-a1', app_names: ['aaa', 'aaa-*'] })
    expect(readGrants('p9m-a1')).toEqual(['aaa', 'aaa-*'])
  })
  it('the owner and a sandbox token may not', async () => {
    for (const t of ['p9m_alice', 'p9m_scoped']) expect((await put(req('p9m-a1', t, { names: ['aaa'] }))).status, t).toBe(403)
    expect(readGrants('p9m-a1')).toEqual([])
  })
  it('a bad entry: 400 naming it, nothing written', async () => {
    const r = await put(req('p9m-a1', 'admin-secret', { names: ['zzz', 'shop-web'] }))
    expect(r.status).toBe(400)
    expect((await r.json()).error).toContain('shop-web')
    expect(readGrants('p9m-a1')).toEqual([])
  })
  it("another sandbox's grant: 400", async () => {
    await put(req('p9m-shop', 'admin-secret', { names: ['bbb-*'] }))
    expect((await put(req('p9m-a1', 'admin-secret', { names: ['bbb-x'] }))).status).toBe(400)
  })
  it('two saves of the same name at the same moment: the first has it, the second is refused', async () => {
    const r = await Promise.all(['p9m-shop', 'p9m-a1'].map(n => put(req(n, 'admin-secret', { names: ['bbb'] }))))
    expect(r.map(x => x.status).sort()).toEqual([200, 400])
    expect([readGrants('p9m-shop'), readGrants('p9m-a1')].filter(g => g.length)).toEqual([['bbb']])
  })
  it("inside the sandbox's own prefix: 400 (its own router would answer there); its bare raw name is fine", async () => {
    for (const n of ['a1-*', 'a1-x']) expect((await put(req('p9m-a1', 'admin-secret', { names: [n] }))).status, n).toBe(400)
    expect((await put(req('p9m-a1', 'admin-secret', { names: ['a1'] }))).status).toBe(200)
  })
  it('not a list of strings: 400; an unknown sandbox: 404', async () => {
    expect((await put(req('p9m-a1', 'admin-secret', { names: 'aaa' }))).status).toBe(400)
    expect((await put(req('p9m-zz', 'admin-secret', { names: ['aaa'] }))).status).toBe(404)
  })
})
