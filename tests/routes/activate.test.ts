import { describe, it, expect, vi, beforeEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { approvalOf } from '../helpers/approval'
import { createdCompose } from '../helpers/createdCompose'

vi.stubEnv('SESSION_SECRET', 'test-secret')
vi.stubEnv('PUBLIC_URL', 'https://p9m.example.com')
vi.stubEnv('SANDBOXES_DIR', fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-act-boxes-')))
vi.stubEnv('APP_ACCESS_KEY_FILE', path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-act-')), 'k'))

const sandboxes = [
  { name: 'p9m-shop', owner: 'alice@example.com', status: 'running' },
  { name: 'p9m-blog', owner: 'alice@example.com', status: 'running' },
  { name: 'p9m-off', owner: 'alice@example.com', status: 'deep_sleep' },
  { name: 'p9m-awake', owner: 'alice@example.com', status: 'running' },
  { name: 'p9m-secret', owner: 'bob@example.com', status: 'running' },
]
vi.mock('../../services/sandbox', () => ({
  sandboxService: {
    listSandboxStates: vi.fn(async () => sandboxes),
    getSandbox: vi.fn(async (_caller: unknown, n: string) => {
      const s = sandboxes.find(x => x.name === n)
      if (!s) throw new Error(`Sandbox not found: ${n}`)
      return s
    }),
    rotateDockerKeys: vi.fn(async () => {}),
  },
}))
vi.mock('../../services/dockerAccess', () => ({
  dockerAccessState: vi.fn((n: string) => n === 'p9m-off' || n === 'p9m-awake' ? 'needs-certs' : 'ready'),
  dockerHostName: vi.fn((n: string) => `${n}-docker.lvh.me`),
}))
// Every sandbox runs Docker unless a test says otherwise
let docker = true
vi.mock('../../services/capabilities', () => ({ hasDocker: vi.fn(() => docker) }))
vi.mock('../../services/sandboxCreate', () => ({
  createSandboxRequest: vi.fn(async () => Response.json({ name: 'p9m-k3x9q2' }, { status: 201 })),
}))

const { login, proverForTests, setLoginForTests } = await import('../../services/login/index')
const { dockerAccessState } = await import('../../services/dockerAccess')
const { createSession } = await import('../../services/session')
const { startDevice, deviceByUserCode, redeemDevice, _resetDevices } = await import('../../services/deviceAuth')
const { nextAfterSignIn } = await import('../../services/appAccess/start')
const { sandboxService } = await import('../../services/sandbox')
const rotate = vi.mocked(sandboxService.rotateDockerKeys)
const { createSandboxRequest } = await import('../../services/sandboxCreate')
const { default: get } = await import('../../routes/activate/GET')
const { default: post } = await import('../../routes/activate/POST')

const cookie = (sub: string, role: 'user' | 'admin' = 'user') => `__Host-p9m_session=${createSession(sub, role)}`
const page = (code: string | null, c?: string, ip?: string) =>
  get(new Request(`https://p9m.example.com/activate${code === null ? '' : `?code=${encodeURIComponent(code)}`}`, { headers: { ...(c ? { cookie: c } : {}), ...(ip ? { 'x-real-ip': ip } : {}) } }))
const send = (fields: Record<string, string>, c: string | undefined = cookie('alice@example.com'), origin = 'https://p9m.example.com') =>
  post(new Request('https://p9m.example.com/activate', {
    method: 'POST', body: new URLSearchParams(fields),
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin, ...(c ? { cookie: c } : {}) },
  }))
const statusOf = (userCode: string) => deviceByUserCode(userCode)?.status
/** The confirmation code an approval page shows */
const confirmOf = (html: string) => /class="user-code" data-confirm>([A-Z]{4}-[A-Z]{4})</.exec(html)?.[1] ?? ''

describe('/activate', () => {
  beforeEach(() => {
    _resetDevices()
    rotate.mockReset().mockResolvedValue(undefined)
    vi.mocked(createSandboxRequest).mockClear()
  })

  it('no session: to sign-in, and back to this code after it', async () => {
    const res = await page('bcdf-ghjk')
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('/login')
    const value = res.headers.get('set-cookie')!.split(';')[0].slice("__Host-p9m_next=".length)
    expect(nextAfterSignIn(new Request('https://p9m.example.com/', { headers: { cookie: `__Host-p9m_next=${value}` } }))).toBe('/activate?code=bcdf-ghjk')
  })

  it('with USER_HOST, on the admin\'s address: to the users\' one, with the code', async () => {
    vi.stubEnv('USER_HOST', 'sbx.example.com')
    try {
      const at = (host: string) => get(new Request(`https://${host}/activate?code=bcdf-ghjk`, { headers: { host, cookie: cookie('alice@example.com') } }))
      const res = await at('p9m.example.com')
      expect(res.status).toBe(303)
      expect(res.headers.get('location')).toBe('https://sbx.example.com/activate?code=bcdf-ghjk')
      // On the users' address it is the page itself (here: an unknown code)
      expect((await at('sbx.example.com')).headers.get('location')).toBeNull()
    } finally { vi.stubEnv('USER_HOST', 'off') }
  })

  it('a code for my sandbox: the code and the sandbox, nothing to pick', async () => {
    const { user_code } = startDevice({ sandbox: 'shop' })
    const res = await page(user_code.toLowerCase(), cookie('alice@example.com'))
    expect(res.status).toBe(200)
    expect(res.headers.get('x-frame-options')).toBe('DENY')
    const html = await res.text()
    expect(html).toContain('Connect Claude Code')
    expect(html).toContain(user_code)
    expect(html).toContain('<b>shop</b>')
    expect(html).not.toContain('<select')
    expect(html).not.toContain('name="sandbox"')
    expect(html).toMatch(/>Approve</)
    expect(html).toContain('>Deny<')
  })

  it('the page warns to approve only a code you started yourself', async () => {
    const { user_code } = startDevice({ sandbox: 'shop' })
    expect(await (await page(user_code, cookie('alice@example.com'))).text())
      .toContain('Approve only if you just ran /p9m:init yourself and Claude Code shows this same code. Never approve a code someone sent you.')
  })

  it('no sandbox in the request: a new one from the default template, nothing to pick', async () => {
    const { user_code } = startDevice()
    const html = await (await page(user_code, cookie('alice@example.com'))).text()
    expect(html).toContain('a new sandbox from the <b>empty</b> template')
    expect(html).toContain('>Create and approve<')
    // While it is created, the buttons give way to this (ui/activate.js)
    expect(html).toContain('<form method="post" action="/activate" data-activate>')
    expect(html).toContain('data-busy="Creating the sandbox…"')
    expect(html).toContain('<script src="/assets/activate.js" defer></script>')
    expect(html).not.toContain('<select')
    expect(html).not.toContain('p9m-shop')
  })

  it('a new sandbox from the template Claude Code asked for', async () => {
    const { user_code } = startDevice({ template: 'tcp-demo' })
    expect(await (await page(user_code, cookie('alice@example.com'))).text()).toContain('a new sandbox from the <b>tcp-demo</b> template')
  })

  it("someone else's sandbox, or none by that name: an error, never saying whether it exists", async () => {
    for (const name of ['p9m-secret', 'nope']) {
      const { user_code } = startDevice({ sandbox: name })
      const res = await page(user_code, cookie('alice@example.com'))
      // Not 404, which Traefik swaps for its own page
      expect(res.status).toBe(403)
      const html = await res.text()
      expect(html).toContain('You have no sandbox named')
      expect(html).not.toContain('>Approve<')
      expect(html).not.toContain('p9m-shop')
    }
  })

  it('the admin may approve a named sandbox of a user', async () => {
    const { user_code } = startDevice({ sandbox: 'shop' })
    expect(await (await page(user_code, cookie('admin', 'admin'))).text()).toContain('<b>shop</b>')
  })

  it('Docker access not ready: the button says it enables it; a restart only for one that is awake', async () => {
    const off = startDevice({ sandbox: 'off' })
    const offHtml = await (await page(off.user_code, cookie('alice@example.com'))).text()
    expect(offHtml).toContain('Enable Docker access and approve')
    expect(offHtml).toContain('data-busy="Turning on Docker access…"')
    expect(offHtml).not.toContain('restarts')
    const awake = startDevice({ sandbox: 'awake' })
    expect(await (await page(awake.user_code, cookie('alice@example.com'))).text()).toContain('The sandbox restarts')
  })

  it('asked for from another address than the browser: a warning; the same: none', async () => {
    const { user_code } = startDevice({ ip: '198.51.100.7' })
    const other = await (await page(user_code, cookie('alice@example.com'), '203.0.113.5')).text()
    expect(other).toContain("asked for from another address (198.51.100.7) than this browser's (203.0.113.5)")
    const same = await (await page(user_code, cookie('alice@example.com'), '198.51.100.7')).text()
    expect(same).not.toContain('another address')
  })

  it('unknown or missing code: 410 (not 404, which Traefik swaps for its own page), run /p9m:init again', async () => {
    for (const c of ['ZZZZ-ZZZZ', null]) {
      const res = await page(c, cookie('alice@example.com'))
      expect(res.status).toBe(410)
      expect(await res.text()).toContain('This code has expired or is unknown: run /p9m:init again.')
    }
  })

  it('escapes what the agent sent', async () => {
    const { user_code } = startDevice({ sandbox: '<script>x</script>' })
    const html = await (await page(user_code, cookie('alice@example.com'))).text()
    expect(html).not.toContain('<script>x')
  })

  it("POST approve someone else's sandbox: 403, still pending", async () => {
    const { user_code } = startDevice({ sandbox: 'p9m-secret' })
    const res = await send({ code: user_code, decision: 'approve' })
    expect(res.status).toBe(403)
    expect(statusOf(user_code)).toBe('pending')
  })

  it('POST approve my own: the confirmation code, which gets the link for it', async () => {
    const { device_code, user_code } = startDevice({ sandbox: 'shop' })
    const res = await send({ code: user_code, decision: 'approve' })
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain('Approved. Paste this code into Claude Code:')
    expect(html).toContain('Only into your own Claude Code')
    expect(html).toContain('<button type="button" data-copy-from="[data-confirm]">Copy</button>')
    const confirm = confirmOf(html)
    expect(confirm).toMatch(/^[A-Z]{4}-[A-Z]{4}$/)
    expect(redeemDevice(device_code, confirm)).toEqual({ status: 'approved', sandbox: 'p9m-shop', owner: 'alice@example.com', desktop: false, of: null, grant: expect.any(String), keys: expect.any(String) })
    expect(rotate).not.toHaveBeenCalled()
    expect(createSandboxRequest).not.toHaveBeenCalled()
  })

  it('a desktop code: its own sentence and warning, no /p9m:init; the other-address warning names the desktop setup', async () => {
    const { user_code } = startDevice({ desktop: true, ip: '198.51.100.7' })
    const html = await (await page(user_code, cookie('alice@example.com'), '203.0.113.5')).text()
    expect(html).toContain('The Claude desktop app on your computer asks to create sandboxes for you. It gets a token that reaches only the sandboxes it creates (90 days).')
    expect(html).toContain('Approve only if you just ran the Claude desktop setup yourself and it shows this same code. Never approve a code someone sent you.')
    expect(html).toContain('Deny it unless you ran the Claude desktop setup on another machine yourself.')
    expect(html).not.toContain('/p9m:init')
    expect(html).toMatch(/>Approve</)
    expect(html).not.toContain('Create and approve')
  })

  it('POST approve a desktop code: the confirmation code, no sandbox created, no Docker access', async () => {
    const { device_code, user_code } = startDevice({ desktop: true })
    const res = await send({ code: user_code, decision: 'approve' })
    expect(res.status).toBe(200)
    expect(redeemDevice(device_code, confirmOf(await res.text()))).toEqual({ status: 'approved', sandbox: null, owner: 'alice@example.com', desktop: true, of: null, grant: expect.any(String) })
    expect(createSandboxRequest).not.toHaveBeenCalled()
    expect(rotate).not.toHaveBeenCalled()
  })

  it('a desktop code for a sandbox of mine: it names it; for someone else\'s or none: refused, never saying which', async () => {
    const mine = startDevice({ desktop: true, sandbox: 'off' })
    const html = await (await page(mine.user_code, cookie('alice@example.com'))).text()
    expect(html).toContain('The Claude desktop app on your computer asks to open <b>off</b>: its token will reach this sandbox too, and its SSH key gets into it.')
    for (const name of ['secret', 'nothere']) {
      const other = startDevice({ desktop: true, sandbox: name })
      const res = await page(other.user_code, cookie('alice@example.com'))
      expect(res.status).toBe(403)
      expect(await res.text()).toContain(`You have no sandbox named ${name}.`)
    }
  })

  it('POST approve a desktop code for a sandbox: granted for me, Docker access left alone; someone else\'s refused', async () => {
    const { device_code, user_code } = startDevice({ desktop: true, sandbox: 'off' })
    const res = await send({ code: user_code, decision: 'approve' })
    expect(res.status).toBe(200)
    expect(redeemDevice(device_code, confirmOf(await res.text()))).toEqual({ status: 'approved', sandbox: 'p9m-off', owner: 'alice@example.com', desktop: true, of: null, grant: expect.any(String) })
    expect(rotate).not.toHaveBeenCalled()
    expect(createSandboxRequest).not.toHaveBeenCalled()
    const other = startDevice({ desktop: true, sandbox: 'secret' })
    const refused = await send({ code: other.user_code, decision: 'approve' })
    expect(refused.status).toBe(403)
    expect(statusOf(other.user_code)).toBe('pending')
  })

  it('POST approve a new sandbox: created as POST /sandboxes would, for me, with the template asked for', async () => {
    const { device_code, user_code } = startDevice({ template: 'tcp-demo' })
    const html = await (await send({ code: user_code, decision: 'approve' })).text()
    expect(createSandboxRequest).toHaveBeenCalledTimes(1)
    expect(vi.mocked(createSandboxRequest).mock.calls[0]).toEqual([{ sub: 'alice@example.com', role: 'user', via: 'session' }, { template: 'tcp-demo' }])
    expect(redeemDevice(device_code, confirmOf(html))).toEqual({ status: 'approved', sandbox: 'p9m-k3x9q2', owner: 'alice@example.com', desktop: false, of: null, grant: expect.any(String), keys: expect.any(String) })
  })

  it("the project folder's name: a new sandbox is made with it; one the user has gets it only when it has none", async () => {
    const { setExecutorForTests } = await import('../../services/executor')
    const call = vi.fn(async () => ({ title: 'My shop' }))
    setExecutorForTests({ call } as never)
    try {
      const { user_code } = startDevice({ title: 'My shop' })
      expect(await (await send({ code: user_code, decision: 'approve' })).text()).toMatch(/[A-Z0-9]/)
      expect(vi.mocked(createSandboxRequest).mock.calls[0][1]).toEqual({ title: 'My shop' })
      expect(call).not.toHaveBeenCalled()
      const mine = startDevice({ sandbox: sandboxes.find(s => s.owner === 'alice@example.com')!.name, title: 'My shop' })
      await send({ code: mine.user_code, decision: 'approve' })
      expect(call).toHaveBeenCalledWith(expect.objectContaining({ sub: 'alice@example.com' }), 'sandbox.setTitle', expect.objectContaining({ title: 'My shop', onlyIfNone: true }))
      // Not the title's fault: the project is tied all the same
      call.mockRejectedValueOnce(new Error('down'))
      const again = startDevice({ sandbox: sandboxes.find(s => s.owner === 'alice@example.com')!.name, title: 'My shop' })
      expect((await send({ code: again.user_code, decision: 'approve' })).status).toBe(200)
    } finally { setExecutorForTests(null) }
  })

  it('the audit log: the approver from the browser session, the sandbox, new when the approval created it', async () => {
    const { tempAuditLog } = await import('../helpers/auditLog')
    const log = tempAuditLog()
    try {
      await send({ code: startDevice({ template: 'tcp-demo' }).user_code, decision: 'approve' })
      await send({ code: startDevice({ sandbox: 'shop' }).user_code, decision: 'approve' })
      await send({ code: startDevice({ sandbox: 'shop' }).user_code, decision: 'deny' })
      const evs = await log.events()
      expect(evs.map(e => [e.action, e.outcome, e.actor, e.target, e.detail])).toEqual([
        ['device.approve', 'ok', { sub: 'alice@example.com', role: 'user', via: 'user-session' }, { kind: 'sandbox', name: 'p9m-k3x9q2' }, { decision: 'approve', desktop: false, new: true }],
        ['device.approve', 'ok', { sub: 'alice@example.com', role: 'user', via: 'user-session' }, { kind: 'sandbox', name: 'p9m-shop' }, { decision: 'approve', desktop: false }],
        ['device.approve', 'ok', { sub: 'alice@example.com', role: 'user', via: 'user-session' }, undefined, { decision: 'deny', desktop: false }],
      ])
    } finally { log.close() }
  })

  it('POST approve a new sandbox without a template: the default', async () => {
    const { user_code } = startDevice()
    await send({ code: user_code, decision: 'approve' })
    expect(vi.mocked(createSandboxRequest).mock.calls[0][1]).toEqual({})
  })

  it('the create fails (a limit): its error, still pending to try again', async () => {
    const { user_code } = startDevice()
    vi.mocked(createSandboxRequest).mockResolvedValueOnce(Response.json({ error: '1 running sandbox allowed: put one to sleep first' }, { status: 409 }))
    const res = await send({ code: user_code, decision: 'approve' })
    expect(res.status).toBe(409)
    expect(await res.text()).toContain('The sandbox could not be created: 1 running sandbox allowed')
    expect(statusOf(user_code)).toBe('pending')
  })

  it('a failure after the create: the next Approve goes on with the sandbox made, never a second one', async () => {
    const usual = { ...login(), proveNow: proverForTests()! }
    const made = { name: 'p9m-k3x9q2', owner: 'alice@example.com', status: 'running' }
    sandboxes.push(made)
    try {
      const fails: Array<() => void> = [
        () => setLoginForTests({ ...usual, call: (async (op: string, a: never) => { if (op === 'grant.make') { setLoginForTests(usual); throw new Error('not now') } return usual.call(op as never, a) }) as never }),
        () => { vi.mocked(dockerAccessState).mockReturnValueOnce('needs-certs'); rotate.mockRejectedValueOnce(new Error('busy')) },
      ]
      for (const fail of fails) {
        vi.mocked(createSandboxRequest).mockClear()
        const { device_code, user_code } = startDevice({ template: 'tcp-demo' })
        fail()
        expect(await send({ code: user_code, decision: 'approve' }).then(r => r.status, () => 500)).toBe(500)
        expect(statusOf(user_code)).toBe('pending')
        const res = await send({ code: user_code, decision: 'approve' })
        expect(res.status).toBe(200)
        expect(redeemDevice(device_code, confirmOf(await res.text()))).toMatchObject({ status: 'approved', sandbox: 'p9m-k3x9q2', owner: 'alice@example.com' })
        expect(createSandboxRequest).toHaveBeenCalledTimes(1)
      }
    } finally { sandboxes.splice(sandboxes.indexOf(made), 1); setLoginForTests(usual) }
  })

  it('a second click while the first still creates: told to wait, one create', async () => {
    const { user_code } = startDevice()
    let done!: () => void
    vi.mocked(createSandboxRequest).mockImplementationOnce(() => new Promise(r => { done = () => r(Response.json({ name: 'p9m-k3x9q2' }, { status: 201 })) }))
    const first = send({ code: user_code, decision: 'approve' })
    await vi.waitFor(() => expect(createSandboxRequest).toHaveBeenCalledTimes(1))
    const second = await send({ code: user_code, decision: 'approve' })
    expect(second.status).toBe(409)
    expect(await second.text()).toContain('being approved in another tab')
    done()
    expect(confirmOf(await (await first).text())).toMatch(/^[A-Z]{4}-[A-Z]{4}$/)
    expect(createSandboxRequest).toHaveBeenCalledTimes(1)
  })

  it('approve, then collect: a token for that sandbox and its owner; the code works once', async () => {
    const use = async (sub: string, role: 'user' | 'admin') => {
      const { device_code, user_code } = startDevice({ sandbox: 'shop' })
      const html = await (await send({ code: user_code, decision: 'approve' }, cookie(sub, role))).text()
      const r = redeemDevice(device_code, confirmOf(html))
      if (r.status !== 'approved') throw new Error(r.status)
      expect(await login().call('grant.use', { code: r.grant })).toMatchObject({ ok: true, info: { owner: 'alice@example.com', sandbox: 'p9m-shop' }, principal: { sub: 'alice@example.com', role: 'user', sandbox: 'p9m-shop' } })
      expect(await login().call('grant.use', { code: r.grant })).toEqual({ ok: false })
      // And its Docker keys, once, as the owner
      expect(await login().call('grant.keys', { code: r.keys! })).toMatchObject({ ok: true, principal: { sub: 'alice@example.com', role: 'user', sandbox: 'p9m-shop' } })
      expect(await login().call('grant.keys', { code: r.keys! })).toEqual({ ok: false })
    }
    await use('alice@example.com', 'user')
    // The admin approves a user's sandbox: the token is the user's
    await use('admin', 'admin')
  })

  it('the approval, and the link it gives, say which sandbox of the name it was', async () => {
    const { default: collect } = await import('../../routes/device/token/POST')
    const { stillTheOne, takeProjectLink } = await import('../../services/projectLink')
    const { forgetSandboxDir } = await import('../../services/sandboxPaths')
    const dir = path.join(process.env.SANDBOXES_DIR!, 'alice', 'p9m-shop')
    const is = (owner: string, created = '2026-12-22T10:00:00.000Z') => {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'docker-compose.yml'), createdCompose('p9m-shop', owner, created))
      forgetSandboxDir()
    }
    const collected = (device_code: string, code: string) => collect(new Request('https://p9m.example.com/device/token', { method: 'POST', body: JSON.stringify({ device_code, code }) }))
    is('alice@example.com')
    const shop = sandboxes.find(s => s.name === 'p9m-shop')!
    try {
      const { device_code, user_code } = startDevice({ sandbox: 'shop' })
      const code = confirmOf(await (await send({ code: user_code, decision: 'approve' })).text())
      // Another one of that name before the code is handed in: the link is for the one that was approved
      is('bob@example.com', '2026-12-22T10:01:00.000Z')
      const { url } = await (await collected(device_code, code)).json()
      const link = takeProjectLink(url.split('/').pop())!
      expect(link).toMatchObject({ sandbox: 'p9m-shop', of: { owner: 'alice@example.com', created: '2026-12-22T10:00:00.000Z' } })
      expect(stillTheOne('p9m-shop', link.of)).toBe(false)

      // Another user's by the time of the approval itself: nothing to hand out
      const late = startDevice({ sandbox: 'shop' })
      expect((await collected(late.device_code, confirmOf(await (await send({ code: late.user_code, decision: 'approve' })).text()))).status).toBe(410)

      // A $ in the owner's address is $$ in the file: the same sandbox, and the grant is for the owner
      shop.owner = 'al$ice@example.com'
      is(shop.owner)
      for (const [desktop, owner] of [[false, shop.owner], [true, 'admin']] as const) {
        const d = startDevice({ sandbox: 'shop', desktop })
        const r = redeemDevice(d.device_code, confirmOf(await (await send({ code: d.user_code, decision: 'approve' }, cookie('admin', 'admin'))).text()))
        if (r.status !== 'approved') throw new Error(r.status)
        expect(r.owner).toBe(owner)
        expect(stillTheOne('p9m-shop', r.of!)).toBe(true)
      }
    } finally { shop.owner = 'alice@example.com'; fs.rmSync(dir, { recursive: true, force: true }); forgetSandboxDir() }
  })

  it('too many approvals waiting: said so, and the code can be approved later', async () => {
    const waiting = []
    for (let i = 0; i < 100; i++) waiting.push(await approvalOf('dora@example.com', { kind: 'creator', sandbox: null }))
    const { user_code } = startDevice({ desktop: true })
    const res = await send({ code: user_code, decision: 'approve' }, cookie('dora@example.com'))
    expect(res.status).toBe(503)
    expect(await res.text()).toContain('Too many approvals wait')
    expect(statusOf(user_code)).toBe('pending')
    await login().call('grant.use', { code: waiting[0] })
    expect((await send({ code: user_code, decision: 'approve' }, cookie('dora@example.com'))).status).toBe(200)
  })

  it("the admin approving a user's sandbox: the grant is the owner's", async () => {
    const { device_code, user_code } = startDevice({ sandbox: 'shop' })
    const html = await (await send({ code: user_code, decision: 'approve' }, cookie('admin', 'admin'))).text()
    expect(redeemDevice(device_code, confirmOf(html))).toEqual({ status: 'approved', sandbox: 'p9m-shop', owner: 'alice@example.com', desktop: false, of: null, grant: expect.any(String), keys: expect.any(String) })
  })

  it('POST deny: denied', async () => {
    const { device_code, user_code } = startDevice({ sandbox: 'shop' })
    const res = await send({ code: user_code, decision: 'deny' })
    expect(await res.text()).toContain('Denied.')
    expect(redeemDevice(device_code, 'BCDF-GHJK')).toEqual({ status: 'denied' })
  })

  it('POST from another site or without a session: refused, still pending', async () => {
    const { user_code } = startDevice({ sandbox: 'shop' })
    expect((await send({ code: user_code, decision: 'approve' }, cookie('alice@example.com'), 'https://evil.example.com')).status).toBe(403)
    const anon = await send({ code: user_code, decision: 'approve' }, '')
    expect(anon.status).toBe(303)
    expect(anon.headers.get('location')).toBe('/login')
    expect(statusOf(user_code)).toBe('pending')
  })

  it('POST with an unknown code: 410', async () => {
    const res = await send({ code: 'ZZZZ-ZZZZ', decision: 'approve' })
    expect(res.status).toBe(410)
  })

  it('POST approve without Docker access: new certificates first (no restart in deep sleep), then approved', async () => {
    const { device_code, user_code } = startDevice({ sandbox: 'off' })
    rotate.mockImplementation(async () => { expect(statusOf(user_code)).toBe('working') })
    const html = await (await send({ code: user_code, decision: 'approve' })).text()
    expect(rotate).toHaveBeenCalledTimes(1)
    expect(rotate.mock.calls[0].slice(1)).toEqual(['p9m-off', false])
    expect(redeemDevice(device_code, confirmOf(html))).toMatchObject({ status: 'approved', sandbox: 'p9m-off' })
  })

  it('POST approve for a sandbox without Docker: 409, no certificates, still pending', async () => {
    const { user_code } = startDevice({ sandbox: 'off' })
    docker = false
    try {
      const res = await send({ code: user_code, decision: 'approve' })
      expect(res.status).toBe(409)
      expect(await res.text()).toContain('this sandbox runs no Docker')
      expect(rotate).not.toHaveBeenCalled()
      expect(statusOf(user_code)).toBe('pending')
    } finally { docker = true }
  })

  it('the certificates fail: 500 with the error, still pending', async () => {
    const { user_code } = startDevice({ sandbox: 'off' })
    rotate.mockRejectedValue(new Error('restart <failed>'))
    const res = await send({ code: user_code, decision: 'approve' })
    expect(res.status).toBe(500)
    expect(await res.text()).toContain('restart &lt;failed&gt;')
    expect(statusOf(user_code)).toBe('pending')
  })
})
