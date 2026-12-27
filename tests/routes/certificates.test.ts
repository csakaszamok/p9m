import { describe, it, expect, vi, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
vi.stubEnv('SESSION_SECRET', 'certificate-routes')
vi.stubEnv('USER_CONSOLE', 'advanced')
process.env.LOGIN_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-certroutes-'))

const { default: list } = await import('../../routes/certificates/GET')
const { default: make } = await import('../../routes/certificates/POST')
const { default: revoke } = await import('../../routes/certificates/[id]/DELETE')
const { default: page } = await import('../../routes/settings/certificates/GET')
const { createSession } = await import('../../services/session')
const { createToken } = await import('../../services/tokens')

const ANN = 'ann@example.com'
const admin = { authorization: 'Bearer admin-secret' }
const ann = () => ({ cookie: `p9m_session=${createSession(ANN, 'user')}`, origin: 'http://p9m.lvh.me' })
const req = (method: string, p: string, headers: Record<string, string>, body?: unknown) =>
  new Request(`http://p9m.lvh.me${p}`, { method, headers: { host: 'p9m.lvh.me', 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) })
const ids = async (h: Record<string, string>) => (await (await list(req('GET', '/certificates', h))).json()).map((c: { id: string }) => c.id)

describe('/certificates', () => {
  beforeEach(() => fs.rmSync(path.join(process.env.LOGIN_DATA_DIR!, 'certificates.json'), { force: true }))

  it("the admin makes one's, the user sees and revokes it; the file and its password come once, and no cache keeps them", async () => {
    const res = await make(req('POST', '/certificates', admin, { name: 'phone', owner: ANN }))
    expect(res.status).toBe(201)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const made = await res.json()
    expect(made).toMatchObject({ owner: ANN, name: 'phone', revoked_at: null, password: expect.any(String), file: expect.stringMatching(/^MII/) })
    const [row] = await (await list(req('GET', '/certificates', ann()))).json()
    expect(Object.keys(row).sort()).toEqual(['created_at', 'expires_at', 'id', 'name', 'owner', 'revoked_at'])
    const gone = await revoke(req('DELETE', `/certificates/${made.id}`, ann()))
    expect([gone.status, await gone.json()]).toEqual([200, { revoked: made.id }])
    expect((await revoke(req('DELETE', '/certificates/nope', admin))).status).toBe(404)
  })

  it("a user in the console: one's own only", async () => {
    const own = await (await make(req('POST', '/certificates', ann(), { name: 'laptop' }))).json()
    const theirs = await (await make(req('POST', '/certificates', admin, { name: 'pc' }))).json()
    expect(await ids(ann())).toEqual([own.id])
    expect(await ids(admin)).toEqual([own.id, theirs.id])
    expect((await make(req('POST', '/certificates', ann(), { name: 'x', owner: 'bob@example.com' }))).status).toBe(403)
    expect((await revoke(req('DELETE', `/certificates/${theirs.id}`, ann()))).status).toBe(404)
  })

  it('no sign-in, a token, a bad body: refused, and nothing is made', async () => {
    const token = createToken(ANN, 't', '90d').token
    expect((await make(req('POST', '/certificates', {}, { name: 'x' }))).status).toBe(401)
    expect((await make(req('POST', '/certificates', { authorization: `Bearer ${token}` }, { name: 'x' }))).status).toBe(403)
    for (const body of [{}, { name: 5 }, { name: '' }, { name: 'x'.repeat(41) }, { name: 'x'.repeat(5000) }, { name: 'x', owner: '' }, { name: 'x', owner: 5 }, { name: 'x', owner: 'nobody' }]) {
      const res = await make(req('POST', '/certificates', admin, body))
      expect(res.status, JSON.stringify(body).slice(0, 60)).toBe(400)
      expect((await res.json()).error).toMatch(/name must|owner/)
    }
    expect(await ids(admin)).toEqual([])
  })

  it('the page says that nothing asks for one yet', async () => {
    const html = await (await page(req('GET', '/settings/certificates', { cookie: `p9m_session=${createSession('admin', 'admin')}` }))).text()
    expect(html).toContain('data-view="certificates"')
    expect(html).toContain('does not ask for one yet')
    expect(html).toContain('data-confirm-dialog')
  })
})
