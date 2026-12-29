import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

// RSA keys are made here, slowly on a busy machine
vi.setConfig({ testTimeout: 30_000 })
vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
vi.stubEnv('SESSION_SECRET', 'certificate-routes')
vi.stubEnv('USER_CONSOLE', 'advanced')
process.env.LOGIN_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-certroutes-'))
process.env.TRAEFIK_DYNAMIC_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-certdyn-'))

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
    expect(made).toMatchObject({ owner: ANN, name: 'phone', revoked_at: null, password: expect.any(String), file: expect.stringMatching(/^MII/), pem: expect.stringContaining('PRIVATE KEY-----') })
    const [row] = await (await list(req('GET', '/certificates', ann()))).json()
    expect(Object.keys(row).sort()).toEqual(['created_at', 'expires_at', 'id', 'name', 'owner', 'program', 'revoked_at', 'sandbox'])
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

  it("for the apps of one sandbox: only of one's own, and the admin's is its owner's", async () => {
    const { sandboxService } = await import('../../services/sandbox')
    const owners: Record<string, string> = { 'p9m-shop': ANN, 'p9m-bobs': 'bob@example.com' }
    const meta = vi.spyOn(sandboxService, 'sandboxMeta').mockImplementation(async (_p, name) => {
      if (!owners[name]) throw new Error('none')
      return { name, owner: owners[name] } as never
    })
    try {
      const at = (h: Record<string, string>, body: object) => make(req('POST', '/certificates', h, { name: 'customer', ...body }))
      const mine = await (await at(ann(), { sandbox: 'p9m-shop' })).json(), admins = await (await at(admin, { sandbox: 'p9m-shop' })).json()
      expect([mine, admins]).toMatchObject([{ owner: ANN, sandbox: 'p9m-shop' }, { owner: ANN, sandbox: 'p9m-shop' }])
      expect(mine.program).toBe(false)
      const agent = await (await at(ann(), { sandbox: 'p9m-shop', program: true })).json()
      expect(agent).toMatchObject({ owner: ANN, sandbox: 'p9m-shop', program: true })
      // Never one for everything in its place
      for (const b of [{ program: true }, { program: true, sandbox: null }, { program: 'true', sandbox: 'p9m-shop' }, { program: null, sandbox: 'p9m-shop' }]) expect((await at(ann(), b)).status, JSON.stringify(b)).toBe(400)
      expect(await ids(ann())).toEqual([mine.id, admins.id, agent.id])
      for (const s of ['p9m-bobs', 'p9m-none', '../x']) expect((await at(ann(), { sandbox: s })).status, s).toBe(404)
      for (const b of [{ sandbox: 5 }, { sandbox: 'p9m-shop', owner: ANN }]) expect((await at(admin, b)).status).toBe(400)
      expect(await ids(admin)).toHaveLength(3)
    } finally { meta.mockRestore() }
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

  it('the page has the list and the switch', async () => {
    const html = await (await page(req('GET', '/settings/certificates', { cookie: `p9m_session=${createSession('admin', 'admin')}` }))).text()
    expect(html).toContain('data-view="certificates"')
    expect(html).toContain('<fieldset data-certificate-levels>')
    expect(html).toContain('data-confirm-dialog')
  })
})

describe('/certificates/invitations and /invite', async () => {
  const { default: invite } = await import('../../routes/certificates/invitations/POST')
  const { default: open } = await import('../../routes/certificates/invitations/GET')
  const { default: cancel } = await import('../../routes/certificates/invitations/[id]/DELETE')
  const { default: invitePage } = await import('../../routes/invite/GET')
  const { default: look } = await import('../../routes/invite/look/POST')
  const { default: use } = await import('../../routes/invite/POST')
  const code = (url: string) => new URL(url).hash.slice(1)
  const ask = (handler: typeof use, c: unknown) => handler(req('POST', '/invite', {}, { code: c }))
  beforeEach(() => { fs.rmSync(path.join(process.env.LOGIN_DATA_DIR!, 'certificates.json'), { force: true }); vi.stubEnv('PUBLIC_URL', 'https://p9m.lvh.me'); vi.stubEnv('USER_HOST', 'sbx.lvh.me') })
  afterEach(() => { vi.stubEnv('PUBLIC_URL', undefined); vi.stubEnv('USER_HOST', undefined) })
  // Over HTTPS the cookie has another name
  const ann = () => ({ cookie: `__Host-p9m_session=${createSession(ANN, 'user')}`, origin: 'https://p9m.lvh.me' })

  it('a link that gives the certificate once, to a browser that nobody is signed in with', async () => {
    const res = await invite(req('POST', '/certificates/invitations', admin, { name: 'phone', owner: ANN }))
    expect([res.status, res.headers.get('cache-control')]).toEqual([201, 'no-store'])
    const made = await res.json()
    // The code is after the #, where no server sees it, and the list never has it
    expect(made.url).toMatch(/^https:\/\/sbx\.lvh\.me\/invite#[A-Za-z0-9_-]{43}$/)
    const [row] = await (await open(req('GET', '/certificates/invitations', ann()))).json()
    expect(Object.keys(row).sort()).toEqual(['created_at', 'expires_at', 'id', 'name', 'owner', 'program', 'sandbox'])
    for (let i = 0; i < 2; i++) expect(await (await ask(look, code(made.url))).json()).toEqual({ owner: ANN, name: 'phone', sandbox: null, program: false, expires_at: made.expires_at, opens: 'https://sbx.lvh.me' })
    const got = await ask(use, code(made.url))
    expect([got.status, got.headers.get('cache-control')]).toEqual([201, 'no-store'])
    expect(await got.json()).toEqual({ owner: ANN, name: 'phone', sandbox: null, program: false, opens: 'https://sbx.lvh.me', password: expect.any(String), file: expect.stringMatching(/^MII/), pem: expect.stringMatching(/^-----BEGIN CERTIFICATE-----[^]*PRIVATE KEY-----\s*$/) })
    expect((await ask(use, code(made.url))).status).toBe(410)
    expect((await ask(look, code(made.url))).status).toBe(410)
    expect(await ids(ann())).toHaveLength(1)
  })

  it("the admin's own link is at the admin's address; a user's own is theirs to make and to cancel", async () => {
    expect((await (await invite(req('POST', '/certificates/invitations', admin, { name: 'pc' }))).json()).url).toMatch(/^https:\/\/p9m\.lvh\.me\/invite#/)
    const mine = await (await invite(req('POST', '/certificates/invitations', ann(), { name: 'phone' }))).json()
    expect((await (await open(req('GET', '/certificates/invitations', ann()))).json()).map((i: { id: string }) => i.id)).toEqual([mine.id])
    expect((await cancel(req('DELETE', `/certificates/invitations/${mine.id}`, ann()))).status).toBe(200)
    expect((await cancel(req('DELETE', `/certificates/invitations/${mine.id}`, ann()))).status).toBe(404)
    expect((await ask(use, code(mine.url))).status).toBe(410)
  })

  it('refused: no sign-in, a token, another user, no HTTPS, and whatever is no code', async () => {
    const token = createToken(ANN, 't', '90d').token
    const status = async (h: Record<string, string>, body: unknown = { name: 'x' }) => (await invite(req('POST', '/certificates/invitations', h, body))).status
    expect([await status({}), await status({ authorization: `Bearer ${token}` }), await status(ann(), { name: 'x', owner: 'bob@example.com' }), await status(admin, { name: '' })]).toEqual([401, 403, 403, 400])
    vi.stubEnv('PUBLIC_URL', 'http://p9m.lvh.me')
    expect(await status(admin)).toBe(409)
    for (const c of [undefined, null, 5, '', 'x', 'x'.repeat(43), 'x'.repeat(5000)]) for (const h of [look, use]) expect((await ask(h, c)).status, String(c).slice(0, 50)).toBe(410)
    expect((await use(new Request('http://p9m.lvh.me/invite', { method: 'POST', body: 'null' }))).status).toBe(410)
    expect(await ids(admin)).toEqual([])
  })

  it('the page is the same for everybody, with the steps for each device', async () => {
    const res = await invitePage(req('GET', '/invite', {}))
    const html = await res.text()
    expect(res.status).toBe(200)
    for (const d of ['iphone', 'android', 'windows', 'mac']) expect(html).toContain(`data-steps="${d}"`)
  })
})

describe('/certificates/required', async () => {
  const { default: get } = await import('../../routes/certificates/required/GET')
  const { default: put } = await import('../../routes/certificates/required/PUT')
  const { default: loginPage } = await import('../../routes/login/GET')
  const { withLogin } = await import('../../services/login/context')
  const host = await import('../../services/hostInfo')
  const { forge } = { forge: (await import('node-forge')).default }
  const root = () => ({ cookie: `p9m_session=${createSession('admin', 'admin')}`, origin: 'http://p9m.lvh.me' })
  /** As server.ts: with the certificate that Traefik passed on */
  const seen = (h: Record<string, string>, certificate: string | undefined, fn: () => Promise<Response>) =>
    withLogin({ ...(h.cookie ? { session: h.cookie.split('=')[1] } : {}), ...(h.authorization ? { authorization: h.authorization } : {}), ...(certificate ? { certificate } : {}) }, fn)
  const certificateFor = async (owner?: string) => {
    const m = await (await make(req('POST', '/certificates', admin, { name: 'pc', ...(owner ? { owner } : {}) }))).json()
    const p12 = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(Buffer.from(m.file, 'base64').toString('binary')), m.password)
    const cert = p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag]![0].cert!
    return Buffer.from(forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes(), 'binary').toString('base64')
  }
  const turn = (h: Record<string, string>, required: unknown, certificate?: string) => seen(h, certificate, () => put(req('PUT', '/certificates/required', h, { required })))

  it('on with the certificate, off again; then the sign-in page asks for one, and shows nothing else', async () => {
    fs.rmSync(path.join(process.env.LOGIN_DATA_DIR!, 'certificates.json'), { force: true })
    expect((await turn(root(), true)).status).toBe(409)
    const mine = await certificateFor(), anns = await certificateFor(ANN)
    const h = root()
    expect(await (await seen(h, mine, () => get(req('GET', '/certificates/required', h)))).json()).toEqual({ required: false, strict: false, shown: true, certificate: { name: 'pc', expires_at: expect.any(String) } })
    // Another user's, or none: nothing about it
    for (const c of [anns, undefined]) expect(await (await seen(h, c, () => get(req('GET', '/certificates/required', h)))).json()).toEqual({ required: false, strict: false, shown: false, certificate: null })
    expect((await turn(root(), true, anns)).status).toBe(409)
    expect((await turn(root(), 'yes', mine)).status).toBe(400)
    expect((await turn(admin, true, mine)).status).toBe(403)
    expect((await turn(ann(), true, anns)).status).toBe(403)
    const text = async (c?: string) => (await seen({}, c, () => loginPage(req('GET', '/login', {})))).text()
    expect(await text()).not.toContain('asks for a certificate')
    const http = await turn(root(), true, mine)
    expect([http.status, (await http.json()).error]).toEqual([409, expect.stringContaining('PUBLIC_URL')])
    vi.stubEnv('PUBLIC_URL', 'https://p9m.lvh.me')
    const https = (h: Record<string, string>) => ({ ...h, cookie: `__Host-${h.cookie}`, origin: 'https://p9m.lvh.me' })
    const { certificatesAsked, syncConsoleTls } = await import('../../services/consoleTls')
    await syncConsoleTls()
    const { default: app } = await import('../../routes/auth/app/GET')
    const visit = (c?: string) => seen({}, c, () => app(req('GET', '/auth/app', { 'x-forwarded-host': 'nobody.lvh.me' })))
    expect([certificatesAsked(), (await visit()).status]).toEqual([false, 404])
    expect((await turn(https(root()), true, mine)).status).toBe(200)
    expect([certificatesAsked(), fs.readFileSync(path.join(process.env.TRAEFIK_DYNAMIC_DIR!, 'console.yml'), 'utf8')]).toEqual([true, expect.stringContaining('    default:')])
    const refused = await visit()
    expect([refused.status, await refused.text()]).toEqual([403, expect.stringContaining('asks for a certificate')])
    expect((await visit(anns)).status).toBe(404)
    const page = await text()
    expect(page).toContain('This server asks for a certificate')
    expect(page).not.toMatch(/<form|auth\/oidc|class="places/)
    // With one: whose it is, as nobody else can sign in with it
    expect(await text(anns)).not.toContain('asks for a certificate')
    expect(await text(anns)).toContain(`the certificate of <strong>${ANN}</strong>`)
    // Strict: only with the switch, as a session with its certificate, and told apart in the answer
    const strictly = (body: unknown, c?: string) => { const h = https(root()); return seen(h, c, () => put(req('PUT', '/certificates/required', h, body))) }
    for (const bad of [{ required: false, strict: true }, { required: true, strict: 'yes' }]) expect((await strictly(bad, mine)).status).toBe(400)
    expect((await strictly({ required: true, strict: true })).status).toBe(401)
    // Not while there is a way past Traefik, or while that is not known
    const ports = vi.spyOn(host, 'hostInfo').mockResolvedValueOnce({ openPorts: ['0.0.0.0:8081 (p9m)'] } as never).mockRejectedValueOnce(new Error('no Docker')).mockResolvedValue({ openPorts: [] } as never)
    const open = await strictly({ required: true, strict: true }, mine), unknown = await strictly({ required: true, strict: true }, mine)
    expect([open.status, (await open.json()).error]).toEqual([409, expect.stringMatching(/0\.0\.0\.0:8081 \(p9m\).*P9M_API_BIND=127\.0\.0\.1/)])
    expect([unknown.status, (await unknown.json()).error]).toEqual([503, expect.stringContaining('no Docker')])
    const tight = await strictly({ required: true, strict: true }, mine)
    ports.mockRestore()
    expect([tight.status, await tight.json()]).toEqual([200, { required: true, strict: true }])
    const written = () => fs.readFileSync(path.join(process.env.TRAEFIK_DYNAMIC_DIR!, 'console.yml'), 'utf8')
    expect(written()).toContain('RequireAndVerifyClientCert')
    const now = https(root())
    expect(await (await seen(now, mine, () => get(req('GET', '/certificates/required', now)))).json()).toMatchObject({ required: true, strict: true, shown: true })
    expect(await (await strictly({ required: true }, mine)).json()).toEqual({ required: true, strict: false })
    expect(written()).not.toContain('RequireAndVerifyClientCert')
    expect((await turn(https(root()), false)).status).toBe(401)
    expect((await turn(https(root()), false, mine)).status).toBe(200)
    expect([certificatesAsked(), (await visit()).status]).toEqual([false, 404])
  })
})
