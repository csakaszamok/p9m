import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { ExecutorError } from '../../../services/executor/errors'

vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
vi.mock('../../../services/tokens', () => ({ resolveToken: vi.fn((t: string) => t === 'p9m_user' ? { owner: 'u@example.com' } : t === 'p9m_scoped' ? { owner: 'admin', sandbox: 'p9m-shop' } : null) }))
const order: string[] = []
vi.mock('../../../services/registryScans', () => ({ forgetNamespace: vi.fn((raw: string) => { order.push(`scans ${raw}`) }) }))
const { default: list } = await import('../../../routes/names/GET')
const { default: free } = await import('../../../routes/names/[name]/DELETE')
const { setExecutorForTests } = await import('../../../services/executor/index')
const NAMES = [{ name: 'shop', owner: 'a@x.test', removed_at: '2026-12-01T00:00:00.000Z', images: true }]
let fails: Record<string, Error> = {}
beforeEach(() => {
  order.length = 0; fails = {}
  setExecutorForTests({ call: async (_c: unknown, op: string, args: { raw?: string }) => {
    order.push(args.raw ? `${op} ${args.raw}` : op)
    if (fails[op]) throw fails[op]
    return op === 'names.removed' ? NAMES : undefined
  } } as never)
})
afterEach(() => setExecutorForTests(null))
const as = (token: string) => ({ Authorization: `Bearer ${token}` })
const del = (name: string, token = 'admin-secret') => free(new Request(`http://localhost/names/${encodeURIComponent(name)}`, { method: 'DELETE', headers: as(token) }))

describe('the names of removed sandboxes', () => {
  it('the admin lists them; nobody else, nor a token of theirs for one sandbox', async () => {
    const get = (h: Record<string, string>) => list(new Request('http://localhost/names', { headers: h }))
    expect(await (await get(as('admin-secret'))).json()).toEqual({ names: NAMES })
    for (const t of ['p9m_user', 'p9m_scoped']) {
      expect((await get(as(t))).status, t).toBe(403)
      expect((await del('shop', t)).status, t).toBe(403)
    }
    expect((await get({})).status).toBe(401)
    expect(order).toEqual(['names.removed'])
  })
  it("freeing one: its images, then the scans' records, then the name", async () => {
    const res = await del('shop')
    expect([res.status, await res.json()]).toEqual([200, { freed: 'shop' }])
    expect(order).toEqual(['names.clear shop', 'scans shop', 'names.forget shop'])
  })
  it('refused by the executor: its answer, and nothing is forgotten', async () => {
    fails['names.clear'] = new ExecutorError(409, 'there is a sandbox of this name: delete it first')
    const res = await del('shop')
    expect([res.status, await res.json()]).toEqual([409, { error: 'there is a sandbox of this name: delete it first' }])
    expect(order).toEqual(['names.clear shop'])
  })
  it('what is no name reaches nobody', async () => {
    for (const n of ['../x', 'UPPER', 'a/b']) expect((await del(n)).status, n).toBe(404)
    expect(order).toEqual([])
  })
})
