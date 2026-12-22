import { describe, it, expect, beforeEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const TOKENS = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-dev-')), 'access-tokens.json')
process.env.ACCESS_TOKENS_FILE = TOKENS
vi.stubEnv('PUBLIC_URL', 'https://p9m.example.com')
vi.mock('../../services/dockerAccess', () => ({ dockerHostName: vi.fn((n: string) => `${n.replace(/^p9m-/, '')}-docker.lvh.me`) }))
// The sandbox side of opening one: its owner, and the key that goes into it
vi.mock('../../services/sandboxSsh', () => ({ sandboxOwner: vi.fn(() => 'alice@example.com'), whichSandbox: vi.fn(() => box) }))
let box: { owner: string; created: string | null } | null
// The item's key in claude-code containers, handed on to its new token (the old one still live at that moment)
const liveAtMove: boolean[] = []
vi.mock('../../services/sandboxKeys', () => ({ addSandboxKey: vi.fn(async () => ({ added: true })), moveClaudeCodeKeys: vi.fn(async () => {}) }))
const ALICE = { sub: 'alice@example.com', role: 'user', via: 'session' }
vi.mock('../../services/templateLoader', () => ({ listTemplates: vi.fn(() => [{ name: 'starter' }, { name: 'empty' }]) }))
const { approveDevice, claimDevice, denyDevice, deviceByUserCode, startDevice, _resetDevices, DEVICE_MAX_PENDING } = await import('../../services/deviceAuth')
const { default: code } = await import('../../routes/device/code/POST')
const { default: token } = await import('../../routes/device/token/POST')
const { createToken, createCreatorToken, addCreatedSandbox, resolveToken } = await import('../../services/tokens')
const { addSandboxKey, moveClaudeCodeKeys } = await import('../../services/sandboxKeys')

const post = (h: (r: Request) => Promise<Response>, body?: string, headers: Record<string, string> = {}) => h(new Request('http://localhost/x', { method: 'POST', body, headers }))
const ask = (b?: unknown, headers?: Record<string, string>) => post(code, b === undefined ? undefined : JSON.stringify(b), headers)
const redeem = (d: unknown, c: unknown) => post(token, JSON.stringify({ device_code: d, code: c }))
const approve = (userCode: string) => { claimDevice(userCode); return approveDevice(userCode, { sandbox: 'p9m-shop', owner: 'alice@example.com', of: box })! }

const desktopApprove = (userCode: string) => { claimDevice(userCode); return approveDevice(userCode, { sandbox: null, owner: 'alice@example.com', of: null })! }

beforeEach(() => { box = { owner: 'alice@example.com', created: '2026-12-22T10:00:00.000Z' }; _resetDevices(); fs.rmSync(TOKENS, { force: true }) })

describe('POST /device/code', () => {
  it('codes, the activate address, the time; no-store', async () => {
    const res = await ask({ sandbox: 'shop' })
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const b = await res.json()
    expect(b.verification_uri).toBe('https://p9m.example.com/activate')
    expect(b.verification_uri_complete).toBe(`https://p9m.example.com/activate?code=${b.user_code}`)
    expect(b.expires_in).toBe(600)
    expect(b).not.toHaveProperty('interval')
    expect(b.device_code).toMatch(/^[A-Za-z0-9_-]{40,}$/)
  })
  it('with USER_HOST, the activate address is the users\'', async () => {
    vi.stubEnv('USER_HOST', 'sbx.example.com')
    try { expect((await (await ask({})).json()).verification_uri).toBe('https://sbx.example.com/activate') }
    finally { vi.stubEnv('USER_HOST', 'off') }
  })

  it('no body or {}: a new sandbox; a template for it; the address it came from is kept', async () => {
    const plain = await (await ask()).json()
    expect(deviceByUserCode(plain.user_code)).toMatchObject({ sandbox: null, template: null })
    const t = await (await ask({ template: 'empty' }, { 'x-real-ip': '203.0.113.5' })).json()
    expect(deviceByUserCode(t.user_code)).toMatchObject({ sandbox: null, template: 'empty', ip: '203.0.113.5' })
    expect((await ask({})).status).toBe(200)
  })

  it('a bad sandbox, an unknown template, both, or a bad body: 400', async () => {
    expect((await ask({ sandbox: 'a'.repeat(64) })).status).toBe(400)
    expect((await ask({ sandbox: 'Shop!' })).status).toBe(400)
    expect((await ask({ sandbox: 5 })).status).toBe(400)
    const unknown = await ask({ template: 'nope' })
    expect(unknown.status).toBe(400)
    expect((await unknown.json()).error).toMatch(/unknown template/)
    expect((await ask({ template: 5 })).status).toBe(400)
    expect((await ask({ sandbox: 'shop', template: 'starter' })).status).toBe(400)
    expect((await post(code, 'nope')).status).toBe(400)
    expect((await ask([1])).status).toBe(400)
  })

  it('desktop: true is a request of its own, or names a sandbox to open; never a template', async () => {
    const d = await (await ask({ desktop: true })).json()
    expect(deviceByUserCode(d.user_code)).toMatchObject({ desktop: true, sandbox: null, template: null })
    const o = await (await ask({ desktop: true, sandbox: 'shop' })).json()
    expect(deviceByUserCode(o.user_code)).toMatchObject({ desktop: true, sandbox: 'shop', template: null })
    for (const b of [{ desktop: true, template: 'empty' }, { desktop: true, sandbox: 'shop', template: 'empty' }]) {
      const res = await ask(b)
      expect(res.status).toBe(400)
      expect((await res.json()).error).toBe('desktop creates its sandboxes itself: leave out template')
    }
    expect((await ask({ desktop: 'yes' })).status).toBe(400)
    expect((await ask({ desktop: false })).status).toBe(400)
  })

  it('at the cap: 503', async () => {
    for (let i = 0; i < DEVICE_MAX_PENDING; i++) startDevice({ ip: `10.${i >> 16}.${(i >> 8) & 255}.${i & 255}` })
    const res = await ask()
    expect(res.status).toBe(503)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect((await res.json()).error).toMatch(/too many pending codes/)
  })
})

describe('POST /device/token', () => {
  it('a missing device_code or code: 400', async () => {
    expect((await post(token, JSON.stringify({ code: 'BCDF-GHJK' }))).status).toBe(400)
    expect((await redeem(5, 'BCDF-GHJK')).status).toBe(400)
    expect((await redeem('x', '')).status).toBe(400)
    expect((await redeem('x', 5)).status).toBe(400)
    expect((await post(token, 'nope')).status).toBe(400)
    expect((await post(token)).status).toBe(400)
  })

  it('pending (409), a wrong code (400), then the right one: the link once, then 410', async () => {
    const d = await (await ask({ sandbox: 'shop' })).json()
    const pending = await redeem(d.device_code, 'BCDF-GHJK')
    expect(pending.status).toBe(409)
    expect(await pending.json()).toEqual({ status: 'pending' })
    const confirm = approve(d.user_code)
    const wrong = await redeem(d.device_code, 'BBBB-BBBB')
    expect(wrong.status).toBe(400)
    expect(await wrong.json()).toEqual({ status: 'wrong', tries_left: 4 })
    const ok = await redeem(d.device_code, confirm)
    expect(ok.status).toBe(200)
    expect(ok.headers.get('cache-control')).toBe('no-store')
    const b = await ok.json()
    expect(b.status).toBe('approved')
    expect(b.sandbox).toBe('p9m-shop')
    expect(b.name).toBe('shop')
    expect(b.url).toMatch(/^https:\/\/p9m\.example\.com\/project-dir\/[A-Za-z0-9_-]{40,}$/)
    expect(b.command).toBe(`curl -sf "${b.url}" | tar -x -C "<project folder>"`)
    expect(b.context_commands).toHaveLength(2)
    const again = await redeem(d.device_code, confirm)
    expect(again.status).toBe(410)
    expect(await again.json()).toEqual({ status: 'expired' })
  })

  it('a desktop grant: a creator token with an empty list, no-store', async () => {
    const d = await (await ask({ desktop: true })).json()
    const confirm = desktopApprove(d.user_code)
    const res = await redeem(d.device_code, confirm)
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const b = await res.json()
    expect(b).toMatchObject({ status: 'approved', token: expect.stringMatching(/^p9m_/), name: expect.stringMatching(/^Claude desktop /) })
    expect(Date.parse(b.expires_at)).toBeGreaterThan(Date.now())
    expect(b).not.toHaveProperty('url')
    expect(resolveToken(b.token)).toMatchObject({ owner: 'alice@example.com', creator: [] })
  })

  it('previous_token: a creator token of the same owner hands its list on and is revoked; others are left alone', async () => {
    const run = async (previous: unknown) => {
      const d = await (await ask({ desktop: true })).json()
      const confirm = desktopApprove(d.user_code)
      const res = await post(token, JSON.stringify({ device_code: d.device_code, code: confirm, previous_token: previous }))
      return { res, b: await res.clone().json() }
    }
    const mine = createCreatorToken('alice@example.com')
    addCreatedSandbox(resolveToken(mine.token)!.id, 'p9m-a')
    vi.mocked(moveClaudeCodeKeys).mockReset().mockImplementation(async () => { liveAtMove.push(resolveToken(mine.token) !== null) })
    const a = await run(mine.token)
    expect(resolveToken(a.b.token)!.creator).toEqual(['p9m-a'])
    expect(resolveToken(mine.token)).toBeNull()
    // Its keys go over to the new token while the old one still works
    expect(moveClaudeCodeKeys).toHaveBeenCalledWith(ALICE, mine.info.id, resolveToken(a.b.token)!.id, ['p9m-a'])
    expect(liveAtMove).toEqual([true])
    vi.mocked(moveClaudeCodeKeys).mockReset()

    const other = createCreatorToken('bob@example.com')
    addCreatedSandbox(resolveToken(other.token)!.id, 'p9m-b')
    const o = await run(other.token)
    expect(resolveToken(o.b.token)!.creator).toEqual([])
    expect(resolveToken(other.token)).not.toBeNull()
    expect(moveClaudeCodeKeys).not.toHaveBeenCalled()

    const plain = createToken('alice@example.com', 'laptop', '30d')
    const p = await run(plain.token)
    expect(resolveToken(p.b.token)!.creator).toEqual([])
    expect(resolveToken(plain.token)).not.toBeNull()

    const junk = await run('p9m_unknown')
    expect(junk.res.status).toBe(200)
    expect(resolveToken(junk.b.token)!.creator).toEqual([])
  })

  describe('a desktop request to open a sandbox', () => {
    const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl p9m-desktop'
    const open = async (extra: Record<string, unknown>) => {
      const d = await (await ask({ desktop: true, sandbox: 'shop' })).json()
      claimDevice(d.user_code)
      const confirm = approveDevice(d.user_code, { sandbox: 'p9m-shop', owner: 'alice@example.com', of: box })!
      return post(token, JSON.stringify({ device_code: d.device_code, code: confirm, ...extra }))
    }

    it("the desktop's own token goes on with the sandbox added, and its key gets in", async () => {
      vi.mocked(addSandboxKey).mockClear()
      const mine = createCreatorToken('alice@example.com')
      addCreatedSandbox(resolveToken(mine.token)!.id, 'p9m-a')
      const res = await open({ previous_token: mine.token, ssh_key: KEY })
      expect(res.status).toBe(200)
      const b = await res.json()
      expect(b).toMatchObject({ status: 'approved', sandbox: 'p9m-shop', token: expect.stringMatching(/^p9m_/) })
      expect(resolveToken(b.token)).toMatchObject({ owner: 'alice@example.com', creator: ['p9m-a', 'p9m-shop'] })
      expect(resolveToken(mine.token)).toBeNull()
      expect(addSandboxKey).toHaveBeenCalledWith(ALICE, 'p9m-shop', 'alice@example.com', KEY)
      expect(moveClaudeCodeKeys).toHaveBeenLastCalledWith(ALICE, mine.info.id, resolveToken(b.token)!.id, ['p9m-a'])
    })

    it('the audit log: the owner by the one-time code, the sandbox, the token it made by its id', async () => {
      const { tempAuditLog } = await import('../helpers/auditLog')
      const log = tempAuditLog()
      try {
        const mine = createCreatorToken('alice@example.com')
        const b = await (await open({ previous_token: mine.token })).json()
        const ev = (await log.events()).find(e => e.action === 'device.token.redeem')
        expect(ev).toMatchObject({
          action: 'device.token.redeem', outcome: 'ok', actor: { sub: 'alice@example.com', role: 'user', via: 'one-time' },
          target: { kind: 'sandbox', name: 'p9m-shop' }, detail: { desktop: true, token_id: resolveToken(b.token)!.id },
        })
        expect(await log.text()).not.toContain(b.token)
      } finally { log.close() }
    })

    it('a key over 8192 bytes: 400 before the code is used, the old token kept', async () => {
      vi.mocked(addSandboxKey).mockClear()
      const mine = createCreatorToken('alice@example.com')
      const d = await (await ask({ desktop: true, sandbox: 'shop' })).json()
      claimDevice(d.user_code)
      const confirm = approveDevice(d.user_code, { sandbox: 'p9m-shop', owner: 'alice@example.com', of: box })!
      const send = (ssh_key: string) => post(token, JSON.stringify({ device_code: d.device_code, code: confirm, previous_token: mine.token, ssh_key }))
      const r = await send(`${KEY} ${'x'.repeat(8192)}`)
      expect(r.status).toBe(400)
      expect((await r.json()).error).toBe('ssh_key: longer than 8192 bytes')
      expect(addSandboxKey).not.toHaveBeenCalled()
      expect(resolveToken(mine.token)).not.toBeNull()
      // The code still works
      expect((await send(KEY)).status).toBe(200)
    })

    it('approved by the admin, the sandbox another one by then: 410, the old token kept, no key goes in', async () => {
      const was = box!
      for (const now of [{ ...was, created: '2026-12-22T10:01:00.000Z' }, { ...was, owner: 'bob@example.com' }, null, was]) {
        vi.mocked(addSandboxKey).mockClear()
        box = was
        const mine = createCreatorToken('admin')
        const d = await (await ask({ desktop: true, sandbox: 'shop' })).json()
        claimDevice(d.user_code)
        const confirm = approveDevice(d.user_code, { sandbox: 'p9m-shop', owner: 'admin', of: box })!
        box = now
        const res = await post(token, JSON.stringify({ device_code: d.device_code, code: confirm, previous_token: mine.token, ssh_key: KEY }))
        // The one it was approved for: as before
        if (now === was) { expect(res.status).toBe(200); continue }
        expect(res.status).toBe(410)
        expect(await res.json()).toEqual({ status: 'expired' })
        expect(resolveToken(mine.token)!.creator).toEqual([])
        expect(addSandboxKey).not.toHaveBeenCalled()
      }
    })

    it('the sandbox another one by the time its key went in: 410, no token, the old one kept', async () => {
      vi.mocked(addSandboxKey).mockImplementationOnce(async () => { box = { ...box!, created: '2026-12-22T10:01:00.000Z' }; return { added: true } })
      const mine = createCreatorToken('alice@example.com')
      const res = await open({ previous_token: mine.token, ssh_key: KEY })
      expect(res.status).toBe(410)
      expect(await res.json()).toEqual({ status: 'expired' })
      expect(resolveToken(mine.token)!.creator).toEqual([])
    })

    it('without the desktop\'s own token, or with another owner\'s, nothing is handed out', async () => {
      expect((await open({})).status).toBe(400)
      const plain = createToken('alice@example.com', 'laptop', '30d')
      expect((await open({ previous_token: plain.token })).status).toBe(400)
      const bobs = createCreatorToken('bob@example.com')
      const r = await open({ previous_token: bobs.token })
      expect(r.status).toBe(400)
      expect((await r.json()).error).toMatch(/own token is needed/)
      expect(resolveToken(bobs.token)!.creator).toEqual([])
      expect(resolveToken(plain.token)!.creator).toBeNull()
    })

    it('a key that is not a public key: 400, the old token kept', async () => {
      vi.mocked(addSandboxKey).mockResolvedValueOnce({ error: 'not an SSH public key' })
      const mine = createCreatorToken('alice@example.com')
      const r = await open({ previous_token: mine.token, ssh_key: 'nope' })
      expect(r.status).toBe(400)
      expect((await r.json()).error).toBe('ssh_key: not an SSH public key')
      expect(resolveToken(mine.token)).not.toBeNull()
      expect((await post(token, JSON.stringify({ device_code: 'x', code: 'BCDF-GHJK', ssh_key: 7 }))).status).toBe(400)
    })
  })

  it('previous_token that is not a string: 400, never echoed', async () => {
    const res = await post(token, JSON.stringify({ device_code: 'x', code: 'BCDF-GHJK', previous_token: { secret: 'p9m_leak' } }))
    expect(res.status).toBe(400)
    const text = await res.text()
    expect(JSON.parse(text).error).toBe('previous_token must be a string')
    expect(text).not.toContain('p9m_leak')
  })

  it('denied: 403; unknown code: 410', async () => {
    const d = await (await ask()).json()
    denyDevice(d.user_code)
    const denied = await redeem(d.device_code, 'BCDF-GHJK')
    expect(denied.status).toBe(403)
    expect(await denied.json()).toEqual({ status: 'denied' })
    expect((await redeem('unknown', 'BCDF-GHJK')).status).toBe(410)
  })

  it('the old /device/poll is gone: without the confirmation code there is no token', () => {
    expect(fs.existsSync(path.join(process.cwd(), 'routes/device/poll'))).toBe(false)
  })
})
