import { describe, it, expect, vi, beforeEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-dsk-'))
const TOKENS = path.join(dir, 'access-tokens.json')
process.env.ACCESS_TOKENS_FILE = TOKENS
vi.stubEnv('SESSION_SECRET', 'test-secret')
vi.stubEnv('PUBLIC_URL', 'https://p9m.example.com')
vi.stubEnv('APP_ACCESS_KEY_FILE', path.join(dir, 'k'))

const sandboxes = [
  { name: 'p9m-shop', owner: 'alice@example.com', status: 'running' },
  { name: 'p9m-off', owner: 'alice@example.com', status: 'deep_sleep' },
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
    startSandbox: vi.fn(async () => {}),
  },
}))
vi.mock('../../services/sandboxCreate', () => ({
  createSandboxRequest: vi.fn(async () => Response.json({ name: 'p9m-k3x9q2' }, { status: 201 })),
}))
// Every sandbox runs Docker unless a test says otherwise
let docker = true
const noDocker = new Set<string>()
vi.mock('../../services/capabilities', () => ({ hasDocker: vi.fn((n: string) => docker && !noDocker.has(n)) }))
vi.mock('../../services/sandboxKeys', () => ({ addClaudeCodeKey: vi.fn(async () => ({ added: true, count: 1 })), refreshClaudeCodeKeys: vi.fn(async () => {}) }))
vi.mock('../../services/executor/claudeCode', () => ({ ensureClaudeCode: vi.fn(async () => ({})) }))
vi.mock('../../services/claudeCode', () => ({
  claudeCodeInfo: vi.fn((n: string) => ({ address: `${n.replace(/^p9m-/, '')}-claude-code-tcp.lvh.me:443`, user: 'agent', host_keys: ['ssh-ed25519 HOSTKEY'] })),
}))

const { createSession } = await import('../../services/session')
const { createToken, resolveToken, takeToken } = await import('../../services/tokens')
const { createCreatorToken } = await import('../helpers/creatorToken')
const { CREATOR_MAX } = await import('../../services/login/seal')
const { sessionById, _resetSessions } = await import('../../services/desktopSessions')
const { nextAfterSignIn } = await import('../../services/appAccess/start')
const { sandboxService } = await import('../../services/sandbox')
const { createSandboxRequest } = await import('../../services/sandboxCreate')
const { addClaudeCodeKey } = await import('../../services/sandboxKeys')
const { ensureClaudeCode } = await import('../../services/executor/claudeCode')
const { default: startRoute } = await import('../../routes/desktop/sessions/POST')
const { default: pollRoute } = await import('../../routes/desktop/sessions/[id]/GET')
const { default: chooseGet } = await import('../../routes/desktop/choose/GET')
const { default: choosePost } = await import('../../routes/desktop/choose/POST')
const { default: ensureRoute } = await import('../../routes/sandboxes/[name]/claude-code/POST')

const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b }
const KEY = `ssh-ed25519 ${Buffer.concat([u32(11), Buffer.from('ssh-ed25519'), u32(32), Buffer.alloc(32, 7)]).toString('base64')} desktop@pc`

const cookie = (sub: string, role: 'user' | 'admin' = 'user') => `__Host-p9m_session=${createSession(sub, role)}`
const bearer = (token: string) => ({ authorization: `Bearer ${token}`, host: 'p9m.example.com' })
const start = (token: string, body: unknown = { ssh_key: KEY }) =>
  startRoute(new Request('https://p9m.example.com/desktop/sessions', { method: 'POST', body: JSON.stringify(body), headers: { ...bearer(token), 'content-type': 'application/json' } }))
const poll = (token: string, id: string) => pollRoute(new Request(`https://p9m.example.com/desktop/sessions/${id}`, { headers: bearer(token) }))
const page = (id: string, c?: string) => chooseGet(new Request(`https://p9m.example.com/desktop/choose?id=${encodeURIComponent(id)}`, { headers: c ? { cookie: c } : {} }))
const choose = (fields: Record<string, string>, c: string | undefined = cookie('alice@example.com'), origin = 'https://p9m.example.com') =>
  choosePost(new Request('https://p9m.example.com/desktop/choose', {
    method: 'POST', body: new URLSearchParams(fields),
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin, ...(c ? { cookie: c } : {}) },
  }))
const ensure = (token: string, name: string) => ensureRoute(new Request(`https://p9m.example.com/sandboxes/${name}/claude-code`, { method: 'POST', headers: bearer(token) }))

/** A creator token of alice's and a session request it started */
async function started(owner = 'alice@example.com') {
  const { token, info } = createCreatorToken(owner)
  const res = await start(token)
  const body = await res.json() as { id: string; url: string }
  return { token, tokenId: info.id, id: body.id, url: body.url }
}

beforeEach(() => {
  _resetSessions()
  fs.rmSync(TOKENS, { force: true })
  vi.mocked(createSandboxRequest).mockClear()
  vi.mocked(addClaudeCodeKey).mockClear()
  vi.mocked(ensureClaudeCode).mockReset().mockResolvedValue({})
  vi.mocked(sandboxService.startSandbox).mockReset().mockResolvedValue('started')
})

describe('POST /desktop/sessions', () => {
  it('a creator token starts a request: 201, its id and the chooser address; no token, no key in the answer', async () => {
    const { token, info } = createCreatorToken('alice@example.com')
    const res = await start(token)
    expect(res.status).toBe(201)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const text = await res.text()
    expect(text).not.toContain(token)
    expect(text).not.toContain('p9m_')
    expect(text).not.toContain(KEY.split(' ')[1])
    const body = JSON.parse(text)
    expect(body.id).toMatch(/^[A-Za-z0-9_-]{32}$/)
    expect(body.url).toBe(`https://p9m.example.com/desktop/choose?id=${body.id}`)
    expect(sessionById(body.id)).toMatchObject({ tokenId: info.id, owner: 'alice@example.com', status: 'pending' })
  })

  it('a plain token: 403; a token limited to a sandbox: 403; no token: 401', async () => {
    expect((await start(createToken('alice@example.com', 'n', '30d').token)).status).toBe(403)
    expect((await start(createToken('alice@example.com', 'n', '30d', new Date(), 'p9m-shop').token)).status).toBe(403)
    expect((await startRoute(new Request('https://p9m.example.com/desktop/sessions', { method: 'POST', body: '{}' }))).status).toBe(401)
  })

  it('a missing or bad ssh_key, or a bad body: 400, nothing started', async () => {
    const { token } = createCreatorToken('alice@example.com')
    for (const body of [{}, { ssh_key: 5 }, { ssh_key: 'ssh-ed25519 nope' }, { ssh_key: '-----BEGIN OPENSSH PRIVATE KEY-----' }]) {
      const res = await start(token, body)
      expect(res.status, JSON.stringify(body)).toBe(400)
      expect((await res.json()).error).toMatch(/^ssh_key/)
    }
    const res = await startRoute(new Request('https://p9m.example.com/desktop/sessions', { method: 'POST', body: 'nope', headers: bearer(token) }))
    expect(res.status).toBe(400)
    // The install's probe (no key) learns the session names this server gives: <sandbox>-claude-code-tcp.<domain>
    expect(await (await start(token, {})).json()).toEqual({ error: 'ssh_key is required: the public key of the menu item', claude_code_subdomain: 'claude-code' })
  })

  it('an ssh_key over 8192 bytes: 400 before it is parsed; one just under the cap is parsed as usual', async () => {
    const { token } = createCreatorToken('alice@example.com')
    const long = await start(token, { ssh_key: `${KEY} ${'x'.repeat(8192)}` })
    expect(long.status).toBe(400)
    expect((await long.json()).error).toBe('ssh_key: longer than 8192 bytes')
    // Multi-byte characters count as bytes
    expect((await start(token, { ssh_key: `${KEY} ${'é'.repeat(4096)}` })).status).toBe(400)
    const ok = await start(token, { ssh_key: `${KEY} ${'x'.repeat(8192 - KEY.length - 1)}` })
    expect(ok.status).toBe(201)
  })
})

describe('GET /desktop/sessions/:id', () => {
  it('the token that started it: pending; any other token (the same owner\'s too): 404; unknown: 404', async () => {
    const s = await started()
    const res = await poll(s.token, s.id)
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await res.json()).toEqual({ status: 'pending' })
    expect((await poll(createCreatorToken('alice@example.com').token, s.id)).status).toBe(404)
    expect((await poll(createCreatorToken('bob@example.com').token, s.id)).status).toBe(404)
    expect((await poll(createToken('alice@example.com', 'n', '30d').token, s.id)).status).toBe(404)
    expect((await poll(s.token, 'x'.repeat(32))).status).toBe(404)
  })
})

describe('GET /desktop/choose', () => {
  it('not signed in: to sign-in, and back to this same address after it', async () => {
    const s = await started()
    const res = await page(s.id)
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('/login')
    const value = res.headers.get('set-cookie')!.split(';')[0].slice('__Host-p9m_next='.length)
    expect(nextAfterSignIn(new Request('https://p9m.example.com/', { headers: { cookie: `__Host-p9m_next=${value}` } }))).toBe(`/desktop/choose?id=${s.id}`)
  })

  it('the owner: their own sandboxes (raw name, status) and New sandbox; nobody else\'s', async () => {
    const s = await started()
    const res = await page(s.id, cookie('alice@example.com'))
    expect(res.status).toBe(200)
    expect(res.headers.get('x-frame-options')).toBe('DENY')
    const html = await res.text()
    expect(html).toContain('<form method="post" action="/desktop/choose" data-activate>')
    expect(html).toContain(`name="id" value="${s.id}"`)
    // A dropdown of their sandboxes, none picked at first (an Open without a pick is held by the browser), and Open
    expect(html).toContain('<select name="sandbox" required')
    expect(html).toContain('<option value="" selected disabled>')
    expect(html).toMatch(/<option value="p9m-shop" data-busy="Opening shop…">shop — running<\/option>/)
    expect(html).toMatch(/<option value="p9m-off" data-busy="Waking off…">off — deep sleep<\/option>/)
    expect(html).toContain('name="open" value="1" data-busy="Opening…" data-busy-pick')
    // New sandbox needs no pick
    expect(html).toMatch(/name="new" value="1" formnovalidate/)
    expect(html).toContain('New sandbox')
    expect(html).not.toContain('secret')
  })

  it('a sandbox of theirs without Docker is not offered', async () => {
    const s = await started()
    noDocker.add('p9m-off')
    try {
      const html = await (await page(s.id, cookie('alice@example.com'))).text()
      expect(html).toContain('<option value="p9m-shop"')
      expect(html).not.toContain('p9m-off')
    } finally { noDocker.clear() }
  })

  it('another signed-in user, the admin too: a 403 page saying who is signed in, with Sign out back here; none of the owner\'s', async () => {
    const s = await started()
    for (const [c, who] of [[cookie('bob@example.com'), 'bob@example.com'], [cookie('admin', 'admin'), 'admin']] as const) {
      const res = await page(s.id, c)
      expect(res.status).toBe(403)
      const html = await res.text()
      expect(html).not.toContain('shop')
      expect(html).not.toContain('alice')
      expect(html).toContain(`not ${who}, the one you are signed in with`)
      expect(html).toContain('action="/logout"')
      expect(html).toContain(`name="next" value="/desktop/choose?id=${s.id}"`)
      expect(html).not.toContain('action="/desktop/choose"')
    }
    expect(sessionById(s.id)?.status).toBe('pending')
  })

  it('an unknown id: a 410 page, nothing listed', async () => {
    const res = await page('x'.repeat(32), cookie('alice@example.com'))
    expect(res.status).toBe(410)
    const html = await res.text()
    expect(html).not.toContain('shop')
    expect(html).not.toContain('<form')
  })
})

describe('POST /desktop/choose', () => {
  it('a picked sandbox without Docker: 409, still pending, no key added, nothing started', async () => {
    const s = await started()
    docker = false
    try {
      const res = await choose({ id: s.id, sandbox: 'p9m-shop' })
      expect(res.status).toBe(409)
      expect(await res.text()).toContain('this sandbox runs no Docker')
      expect(sessionById(s.id)?.status).toBe('pending')
      expect(addClaudeCodeKey).not.toHaveBeenCalled()
      expect(ensureClaudeCode).not.toHaveBeenCalled()
    } finally { docker = true }
  })

  it('from another site: 403, the request stays pending', async () => {
    const s = await started()
    const res = await choose({ id: s.id, sandbox: 'p9m-shop' }, cookie('alice@example.com'), 'https://evil.example.org')
    expect(res.status).toBe(403)
    expect(sessionById(s.id)?.status).toBe('pending')
    expect(addClaudeCodeKey).not.toHaveBeenCalled()
  })

  it('not signed in: to sign-in, nothing done', async () => {
    const s = await started()
    const res = await choose({ id: s.id, sandbox: 'p9m-shop' }, '')
    expect(res.status).toBe(303)
    expect(sessionById(s.id)?.status).toBe('pending')
  })

  it('another user, the admin too: 403, the request stays pending for its owner, nothing added', async () => {
    const s = await started()
    for (const c of [cookie('bob@example.com'), cookie('admin', 'admin')]) {
      const res = await choose({ id: s.id, sandbox: 'p9m-shop' }, c)
      expect(res.status).toBe(403)
      expect(await res.text()).not.toContain('shop')
    }
    const res = await choose({ id: s.id, new: '1' }, cookie('bob@example.com'))
    expect(res.status).toBe(403)
    expect(createSandboxRequest).not.toHaveBeenCalled()
    expect(sessionById(s.id)?.status).toBe('pending')
    expect(resolveToken(s.token)!.creator).toEqual([])
    expect(addClaudeCodeKey).not.toHaveBeenCalled()
  })

  it('a crafted value for someone else\'s sandbox, or none by that name: refused, still pending', async () => {
    const s = await started()
    for (const name of ['p9m-secret', 'p9m-nope']) {
      const res = await choose({ id: s.id, sandbox: name })
      expect(res.status).toBe(403)
      expect(await res.text()).not.toContain('bob')
    }
    expect(sessionById(s.id)?.status).toBe('pending')
    expect(resolveToken(s.token)!.creator).toEqual([])
    expect(addClaudeCodeKey).not.toHaveBeenCalled()
  })

  it('the menu item\'s token revoked or expired since it asked: 410 before anything is claimed or made', async () => {
    const s = await started()
    takeToken(s.tokenId)
    for (const fields of [{ id: s.id, sandbox: 'p9m-shop' }, { id: s.id, new: '1' }] as Array<Record<string, string>>) {
      expect((await choose(fields)).status).toBe(410)
    }
    expect(createSandboxRequest).not.toHaveBeenCalled()
    expect(addClaudeCodeKey).not.toHaveBeenCalled()
    expect(sessionById(s.id)?.status).toBe('pending')
    // A token that expired after its request started: the same
    const t2 = await started()
    const list = JSON.parse(fs.readFileSync(TOKENS, 'utf8')) as Array<{ id: string; expires_at: string }>
    list.find(t => t.id === t2.tokenId)!.expires_at = new Date(Date.now() - 1000).toISOString()
    fs.writeFileSync(TOKENS, JSON.stringify(list))
    expect((await choose({ id: t2.id, sandbox: 'p9m-shop' })).status).toBe(410)
    expect(addClaudeCodeKey).not.toHaveBeenCalled()
  })

  it("the token's list is full: 409, the request goes on waiting; one that is on it already opens", async () => {
    const s = await started()
    const list = JSON.parse(fs.readFileSync(TOKENS, 'utf8')) as Array<{ id: string; sandboxes: string[] }>
    list.find(t => t.id === s.tokenId)!.sandboxes = Array.from({ length: CREATOR_MAX }, (_, i) => i ? `p9m-s${i}` : 'p9m-shop')
    fs.writeFileSync(TOKENS, JSON.stringify(list))
    vi.mocked(createSandboxRequest).mockClear()
    for (const pick of [{ new: '1' }, { sandbox: 'p9m-off' }] as Array<Record<string, string>>) {
      const res = await choose({ id: s.id, ...pick })
      expect([res.status, sessionById(s.id)?.status]).toEqual([409, 'pending'])
      expect(await res.text()).toContain('delete one first')
    }
    expect(createSandboxRequest).not.toHaveBeenCalled()
    expect((await choose({ id: s.id, sandbox: 'p9m-shop' })).status).toBe(200)
  })

  it('approved before the key goes in and the token gains the sandbox', async () => {
    const s = await started()
    let statusWhenKeyed: string | undefined
    let listWhenKeyed: string[] | null = null
    vi.mocked(addClaudeCodeKey).mockImplementationOnce(async () => {
      statusWhenKeyed = sessionById(s.id)?.status
      listWhenKeyed = resolveToken(s.token)!.creator
      return { added: true, count: 1 }
    })
    expect((await choose({ id: s.id, sandbox: 'p9m-shop' })).status).toBe(200)
    expect(statusWhenKeyed).toBe('preparing')
    expect(listWhenKeyed).toEqual(['p9m-shop'])
  })

  it('an unknown id: 410; neither a sandbox nor new: 400', async () => {
    expect((await choose({ id: 'x'.repeat(32), sandbox: 'p9m-shop' })).status).toBe(410)
    const s = await started()
    expect((await choose({ id: s.id })).status).toBe(400)
    expect(sessionById(s.id)?.status).toBe('pending')
  })

  it('picking one of mine: the token gains it, the key goes in, the page answers at once; poll: preparing, then ready with claude_code', async () => {
    let finish!: () => void
    vi.mocked(ensureClaudeCode).mockImplementation(() => new Promise(r => { finish = () => r({}) }))
    const s = await started()
    const res = await choose({ id: s.id, sandbox: 'p9m-shop' })
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain('Starting the session in shop')
    expect(html).toContain('you can close this tab')
    expect(html).not.toContain(s.id)
    expect(resolveToken(s.token)!.creator).toEqual(['p9m-shop'])
    expect(addClaudeCodeKey).toHaveBeenCalledWith({ sub: 'alice@example.com', role: 'user', via: 'session' }, 'p9m-shop', s.tokenId, KEY)
    expect(await (await poll(s.token, s.id)).json()).toEqual({ status: 'preparing' })
    // Running already: not woken
    expect(sandboxService.startSandbox).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(ensureClaudeCode).toHaveBeenCalledWith('p9m-shop', expect.objectContaining({ exec: expect.any(Function) })))
    finish()
    await vi.waitFor(async () => expect((await (await poll(s.token, s.id)).json()).status).toBe('ready'))
    const ready = await (await poll(s.token, s.id)).json()
    expect(ready).toEqual({ status: 'ready', sandbox: 'p9m-shop', name: 'shop', claude_code: { address: 'shop-claude-code-tcp.lvh.me:443', user: 'agent', host_keys: ['ssh-ed25519 HOSTKEY'] } })
    expect(JSON.stringify(ready)).not.toContain('p9m_')
    // Approved once: a second click finds it taken
    expect((await choose({ id: s.id, sandbox: 'p9m-shop' })).status).toBe(409)
  })

  it('a sleeping one is woken before the container is started', async () => {
    const s = await started()
    // The page says so rather than seeming to hang
    expect(await (await choose({ id: s.id, sandbox: 'p9m-off' })).text()).toContain('Waking off, then starting the session in it… you can close this tab.')
    await vi.waitFor(async () => expect((await (await poll(s.token, s.id)).json()).status).toBe('ready'))
    expect(sandboxService.startSandbox).toHaveBeenCalledWith(expect.anything(), 'p9m-off')
    expect(vi.mocked(sandboxService.startSandbox).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(ensureClaudeCode).mock.invocationCallOrder[0])
  })

  it('the container fails: poll says failed with the last lines of the error', async () => {
    vi.mocked(ensureClaudeCode).mockRejectedValue(new Error(['line 1', 'line 2', 'line 3', 'line 4', 'line 5', 'line 6', 'line 7', 'pull access denied'].join('\n')))
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const s = await started()
    await choose({ id: s.id, sandbox: 'p9m-shop' })
    await vi.waitFor(async () => expect((await (await poll(s.token, s.id)).json()).status).toBe('failed'))
    const body = await (await poll(s.token, s.id)).json()
    expect(body.error).toContain('pull access denied')
    expect(body.error).not.toContain('line 1')
    // No id, token or key in what is logged
    const logged = errors.mock.calls.flat().join(' ')
    expect(logged).not.toContain(s.id)
    expect(logged).not.toContain(s.token)
    expect(logged).not.toContain(KEY.split(' ')[1])
    errors.mockRestore()
    // The sandbox is on the token's list: a later ensure retries it
    vi.mocked(ensureClaudeCode).mockReset().mockResolvedValue({})
    const res = await ensure(s.token, 'p9m-shop')
    expect(res.status).toBe(200)
  })

  it('New sandbox: created as the owner, then like one of theirs', async () => {
    const s = await started()
    const res = await choose({ id: s.id, new: '1' })
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('Starting the session in k3x9q2')
    expect(vi.mocked(createSandboxRequest).mock.calls[0][0]).toMatchObject({ sub: 'alice@example.com', via: 'session' })
    expect(resolveToken(s.token)!.creator).toEqual(['p9m-k3x9q2'])
    expect(addClaudeCodeKey).toHaveBeenCalledWith(expect.anything(), 'p9m-k3x9q2', s.tokenId, KEY)
    await vi.waitFor(async () => expect((await (await poll(s.token, s.id)).json()).status).toBe('ready'))
    expect(sandboxService.startSandbox).not.toHaveBeenCalled()
  })

  it('New sandbox, and p9m-login started again while it was made: the token gains it with a proof of now', async () => {
    const { login, proverForTests, setLoginForTests } = await import('../../services/login/index')
    const { createLoginCore } = await import('../../services/login/core')
    const usual = { ...login(), proveNow: proverForTests()! }
    // The key that signs is new at each start
    let running = createLoginCore()
    setLoginForTests({ proveNow: a => running.proveNow(a), call: (o, a) => running.call(o, a) })
    vi.mocked(createSandboxRequest).mockImplementationOnce(async () => { running = createLoginCore(); return Response.json({ name: 'p9m-k3x9q2' }, { status: 201 }) })
    try {
      const { token, id } = await started()
      expect((await choose({ id, new: '1' })).status).toBe(200)
      expect(resolveToken(token)!.creator).toEqual(['p9m-k3x9q2'])
    } finally { setLoginForTests(usual) }
  })
  it('New sandbox at the limit: the page shows Purgatorium\'s message, poll says failed with it', async () => {
    vi.mocked(createSandboxRequest).mockResolvedValueOnce(Response.json({ error: 'You already have 2 running sandboxes (your limit)' }, { status: 409 }))
    const s = await started()
    const res = await choose({ id: s.id, new: '1' })
    expect(res.status).toBe(409)
    expect(await res.text()).toContain('You already have 2 running sandboxes (your limit)')
    expect(await (await poll(s.token, s.id)).json()).toEqual({ status: 'failed', error: 'The sandbox could not be created: You already have 2 running sandboxes (your limit)' })
    expect(resolveToken(s.token)!.creator).toEqual([])
    expect(addClaudeCodeKey).not.toHaveBeenCalled()
  })
})

describe('POST /sandboxes/:name/claude-code', () => {
  it('a creator token not listing the sandbox: 404, as other sandbox routes answer; nothing started', async () => {
    const { token } = createCreatorToken('alice@example.com')
    const res = await ensure(token, 'p9m-shop')
    expect(res.status).toBe(404)
    expect(ensureClaudeCode).not.toHaveBeenCalled()
  })

  it('someone else\'s sandbox with a plain token: 404', async () => {
    expect((await ensure(createToken('alice@example.com', 'n', '30d').token, 'p9m-secret')).status).toBe(404)
  })

  it('a token listing it: woken if asleep, the container ensured, 200 { claude_code }', async () => {
    const { token } = createCreatorToken('alice@example.com', new Date(), ['p9m-off'])
    const res = await ensure(token, 'p9m-off')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ claude_code: { address: 'off-claude-code-tcp.lvh.me:443', user: 'agent', host_keys: ['ssh-ed25519 HOSTKEY'] } })
    expect(sandboxService.startSandbox).toHaveBeenCalledWith(expect.anything(), 'p9m-off')
    expect(ensureClaudeCode).toHaveBeenCalledWith('p9m-off', expect.objectContaining({ exec: expect.any(Function) }))
  })

  it('its new image could not be pulled, the older container runs: 200 with the note', async () => {
    vi.mocked(ensureClaudeCode).mockResolvedValueOnce({ note: 'allow ghcr.io' })
    const res = await ensure(createToken('alice@example.com', 'n', '30d').token, 'p9m-shop')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ claude_code: expect.objectContaining({ user: 'agent' }), note: 'allow ghcr.io' })
  })

  it('the owner\'s plain token: its running sandbox, not woken', async () => {
    const res = await ensure(createToken('alice@example.com', 'n', '30d').token, 'p9m-shop')
    expect(res.status).toBe(200)
    expect(sandboxService.startSandbox).not.toHaveBeenCalled()
  })

  it('at the running limit when waking: 409 with the message', async () => {
    vi.mocked(sandboxService.startSandbox).mockRejectedValueOnce(Object.assign(new Error('You are at your limit of running sandboxes'), { code: 'LIMIT', refusal: { reason: 'running', limit: 1, running: ['p9m-shop'] } }))
    const { token } = createCreatorToken('alice@example.com', new Date(), ['p9m-off'])
    const res = await ensure(token, 'p9m-off')
    expect(res.status).toBe(409)
    expect((await res.json()).error).toBe('You are at your limit of running sandboxes')
    expect(ensureClaudeCode).not.toHaveBeenCalled()
  })

  it('the container fails: 500 with the last lines', async () => {
    vi.mocked(ensureClaudeCode).mockRejectedValue(new Error('compose up failed\nno space left on device'))
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { token } = createCreatorToken('alice@example.com', new Date(), ['p9m-shop'])
    const res = await ensure(token, 'p9m-shop')
    expect(res.status).toBe(500)
    expect((await res.json()).error).toContain('no space left on device')
    errors.mockRestore()
  })

  it('its event says woke: true when this call started the sandbox, also when the container then fails', async () => {
    const { tempAuditLog } = await import('../helpers/auditLog')
    const log = tempAuditLog()
    try {
      const { token } = createCreatorToken('alice@example.com', new Date(), ['p9m-off', 'p9m-shop'])
      await ensure(token, 'p9m-off')
      await ensure(token, 'p9m-shop')
      vi.mocked(ensureClaudeCode).mockRejectedValueOnce(new Error('compose up failed'))
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      await ensure(token, 'p9m-off')
      errors.mockRestore()
      const evs = (await log.events()).filter(e => e.action === 'sandbox.claude_code.start')
      expect(evs.map(e => [e.target?.name, e.outcome, e.detail?.woke])).toEqual([['p9m-off', 'ok', true], ['p9m-shop', 'ok', undefined], ['p9m-off', 'failed', true]])
    } finally { log.close() }
  })
})
