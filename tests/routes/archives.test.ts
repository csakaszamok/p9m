import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ExecutorError } from '../../services/executor/errors'
import { createSession } from '../../services/session'

vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
vi.stubEnv('SESSION_SECRET', 'archive-routes')
vi.stubEnv('USER_CONSOLE', 'true')
vi.mock('../../services/tokens', () => ({ resolveToken: vi.fn((t: string) => t === 'p9m_user' ? { owner: 'ann@example.com' } : null) }))
const order: string[] = []
vi.mock('../../services/registryScans', () => ({ forgetNamespace: vi.fn((raw: string) => { order.push(`scans ${raw}`) }) }))
const { default: list } = await import('../../routes/archives/GET')
const { default: del } = await import('../../routes/archives/[id]/DELETE')
const { default: page } = await import('../../routes/archived/GET')
const { setExecutorForTests } = await import('../../services/executor/index')

const ID = 'p9m-shop-2026-12-01T10-20-30-400Z'
let answer: unknown, calls: unknown[][] = []
beforeEach(() => {
  order.length = 0; calls = []
  answer = { name: 'p9m-shop', owner: 'ann@example.com', size: 5, images: false, backups: 0 }
  setExecutorForTests({ call: async (c: { sub: string }, op: string, args: unknown) => { calls.push([c.sub, op, args]); if (answer instanceof Error) throw answer; return answer } } as never)
})
afterEach(() => setExecutorForTests(null))
const ann = () => ({ cookie: `p9m_session=${createSession('ann@example.com', 'user')}`, origin: 'http://p9m.lvh.me' })
const req = (method: string, path: string, headers: Record<string, string>, body?: unknown) =>
  new Request(`http://p9m.lvh.me${path}`, { method, headers: { host: 'p9m.lvh.me', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) })
const drop = async (body: unknown, headers = ann(), id = ID) => { const r = await del(req('DELETE', `/archives/${encodeURIComponent(id)}`, headers as Record<string, string>, body)); return [r.status, await r.json()] }

describe('/archives', () => {
  it('a user signed in in the console sees theirs, as the executor lists them; nobody without signing in', async () => {
    answer = [{ id: ID }]
    const r = await list(req('GET', '/archives', ann()))
    expect([r.status, r.headers.get('cache-control'), await r.json()]).toEqual([200, 'no-store', { archives: [{ id: ID }] }])
    expect(calls).toEqual([['ann@example.com', 'archive.list', {}]])
    expect((await list(req('GET', '/archives', {}))).status).toBe(401)
  })
  it('deletes one: only what was ticked goes along, and the scans of its images are forgotten with them', async () => {
    expect(await drop({ name: 'shop', images: false })).toEqual([200, { deleted: ID, images: false, backups: 0 }])
    answer = { ...answer as object, images: true, backups: 2 }
    expect(await drop({ name: 'shop', images: true, backups: true })).toEqual([200, { deleted: ID, images: true, backups: 2 }])
    expect(calls.map(c => c[2])).toEqual([{ id: ID, typed: 'shop' }, { id: ID, typed: 'shop', images: true, backups: true }])
    expect(order).toEqual(['scans shop'])
  })
  it('never with an access token, nor without a name', async () => {
    expect((await drop({ name: 'shop' }, { Authorization: 'Bearer p9m_user' } as never))[0]).toBe(403)
    for (const body of [undefined, {}, { name: 5 }, { name: 'shop', images: 'yes' }]) expect((await drop(body))[0]).toBe(400)
    expect(calls).toEqual([])
  })
  it("the executor's refusals reach whoever asked; images that went before a failure are forgotten", async () => {
    for (const status of [400, 404, 409] as const) {
      answer = new ExecutorError(status, 'why')
      expect(await drop({ name: 'shop' })).toEqual([status, { error: 'why' }])
    }
    expect(order).toEqual([])
    answer = Object.assign(new Error('disk'), { imagesGone: true })
    await expect(drop({ name: 'shop', images: true })).rejects.toThrow('disk')
    expect(order).toEqual(['scans shop'])
  })
  it('the page', async () => {
    const html = await (await page(req('GET', '/archived', ann()))).text()
    expect(html).toContain('data-archive-rows')
    expect(html).toContain('None goes by itself.') // no ARCHIVE_KEEP
    expect(html).toMatch(/<a class="rail-item active" href="\/archived" aria-current="page"/)
  })
})
