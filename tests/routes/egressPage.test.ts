import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import fs from 'fs'
import { createRequire } from 'module'

// The owner's page (GET /sandboxes/:name/egress-page and its four forms), and the admin's Settings → Outgoing traffic
const { root } = vi.hoisted(() => {
  const root = `${process.env.TEMP ?? process.env.TMPDIR ?? '/tmp'}/p9m-egress-page-${process.pid}`.replace(/\\/g, '/')
  return { root }
})
vi.stubEnv('SANDBOXES_DIR', `${root}/sandboxes`)
vi.stubEnv('EGRESS_SETTINGS_FILE', `${root}/data/egress.json`)
vi.stubEnv('EGRESS_SEEN_DIR', `${root}/data/egress`)
vi.stubEnv('USER_PREFS_FILE', `${root}/data/user-prefs.json`)
vi.stubEnv('SESSION_SECRET', 'test-secret')
vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
vi.stubEnv('PUBLIC_URL', 'http://p9m.lvh.me')
vi.stubEnv('USER_HOST', 'off')
vi.stubEnv('GITHUB_STATS', 'off')
vi.stubEnv('OIDC_ADMIN_EMAILS', 'boss@example.com')

vi.mock('node:os', async orig => {
  const real = await orig<typeof import('node:os')>()
  return { ...real, default: { ...real, networkInterfaces: () => ({}) }, networkInterfaces: () => ({}) }
})
const boxes = vi.hoisted(() => ({
  'p9m-a': { name: 'p9m-a', owner: 'alice@example.com', runtime: 'sysbox', status: 'running', tunnel_urls: [] },
  'p9m-b': { name: 'p9m-b', owner: 'bob@example.com', runtime: 'sysbox', status: 'running', tunnel_urls: [] },
} as Record<string, { name: string; owner: string; runtime: string; status: string; tunnel_urls: string[] }>))
vi.mock('../../services/sandbox', () => ({
  sandboxService: {
    getSandbox: vi.fn(async (_caller: unknown, name: string) => { const b = boxes[name]; if (!b) throw new Error(`Sandbox not found: ${name}`); return b }),
    listSandboxes: vi.fn(async (_caller: unknown, f: (s: { name: string; owner: string }) => boolean) => Object.values(boxes).filter(f)),
  },
}))
vi.mock('../../services/tokens', () => ({
  resolveToken: vi.fn((t: string) => t === 'p9m_alice' ? { id: 't1', owner: 'alice@example.com', sandbox: null } : null),
}))
const gw = vi.hoisted(() => ({ applyMode: vi.fn(async (_name: string) => {}) }))
vi.mock('../../services/egress/gateways', async orig => ({
  ...await orig<Record<string, unknown>>(),
  gatewayOf: () => '10.214.1.0',
  egressActive: () => true,
}))
vi.mock('../../services/executor/egressFiles', async orig => ({ ...await orig<Record<string, unknown>>(), applyMode: gw.applyMode }))
vi.mock('../../services/runtimeLoader', async orig => ({
  ...await orig<Record<string, unknown>>(),
  readRuntime: (name: string) => ({ name, egress: { network: 'macvlan' } }),
}))
const events = vi.hoisted(() => [] as Array<{ action: string; outcome: string; actor: { sub: string; via: string }; detail?: Record<string, unknown>; target?: { name: string } }>)
vi.mock('../../services/audit/index', async orig => ({
  ...await orig<Record<string, unknown>>(),
  recordEvent: vi.fn(async (e: (typeof events)[number]) => { events.push(e); return null }),
  recordUnauthenticated: vi.fn((e: (typeof events)[number]) => { events.push(e) }),
}))

const { stateOf } = await import('../../services/egress/state')
const { writeState } = await import('../../services/executor/egressFiles')
const { _resetSettingsForTests, settings, writeSettings } = await import('../../services/egress/settings')
const seen = await import('../../services/egress/seen')
const { forgetSandboxDir } = await import('../../services/sandboxPaths')
const { createSession } = await import('../../services/session')
const { SESSION_COOKIE } = await import('../../services/cookies')
const { nextAfterSignIn } = await import('../../services/appAccess/start')
const page = (await import('../../routes/sandboxes/[name]/egress-page/GET')).default
const allow = (await import('../../routes/sandboxes/[name]/egress-page/allow/POST')).default
const remove = (await import('../../routes/sandboxes/[name]/egress-page/remove/POST')).default
const refuse = (await import('../../routes/sandboxes/[name]/egress-page/refuse/POST')).default
const unrefuse = (await import('../../routes/sandboxes/[name]/egress-page/unrefuse/POST')).default
const mode = (await import('../../routes/sandboxes/[name]/egress-page/mode/POST')).default
const settingsPage = (await import('../../routes/settings/egress/GET')).default
const asset = (await import('../../routes/assets/[file]/GET')).default
const { FILTERED, ASK_TEXT, egressPageBody } = await import('../../services/ui/egressPage')

const ORIGIN = 'http://p9m.lvh.me'
const cookie = (sub: string, role: 'user' | 'admin' = 'user') => ({ cookie: `${SESSION_COOKIE}=${createSession(sub, role)}` })
const ALICE = cookie('alice@example.com')
const BOB = cookie('bob@example.com')
const ADMIN = cookie('boss@example.com', 'admin')
type Handler = (req: Request) => Response | Promise<Response>
const get = (headers: Record<string, string>, name = 'p9m-a') =>
  Promise.resolve(page(new Request(`${ORIGIN}/sandboxes/${name}/egress-page`, { headers: { host: 'p9m.lvh.me', ...headers } })))
const post = (h: Handler, act: string, headers: Record<string, string>, form: Record<string, string>, origin = ORIGIN, name = 'p9m-a') =>
  Promise.resolve(h(new Request(`${ORIGIN}/sandboxes/${name}/egress-page/${act}`, {
    method: 'POST',
    headers: { host: 'p9m.lvh.me', origin, 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(form).toString(),
  })))
const FORMS: Array<[string, Handler, Record<string, string>]> = [
  ['allow', allow, { host: 'waiting.example.org' }],
  ['remove', remove, { host: 'kept.example.org' }],
  ['refuse', refuse, { host: 'waiting.example.org' }],
  ['unrefuse', unrefuse, { host: 'refused.example.org' }],
  ['mode', mode, { mode: 'monitor' }],
]
const written = () => [stateOf('p9m-a'), seen.waitingOf('p9m-a'), seen.refusedOf('p9m-a')]

function makeSandbox(name: string, owner: string): void {
  fs.mkdirSync(`${root}/sandboxes/${owner}/${name}`, { recursive: true })
  fs.writeFileSync(`${root}/sandboxes/${owner}/${name}/docker-compose.yml`, `services: {}\nx-labels:\n  p9m.owner: ${JSON.stringify(owner)}\n`)
  forgetSandboxDir()
}

beforeEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
  _resetSettingsForTests()
  makeSandbox('p9m-a', 'alice@example.com')
  makeSandbox('p9m-b', 'bob@example.com')
  seen.forget('p9m-a')
  writeState('p9m-a', { mode: 'block', baseList: true, gateway: true, entries: [
    { host: 'kept.example.org', by: 'alice@example.com', role: 'user', at: new Date().toISOString() },
    { host: '10.9.9.9', by: 'boss@example.com', role: 'admin', at: new Date().toISOString() },
  ] })
  writeState('p9m-b', { mode: 'block', baseList: true, gateway: true, entries: [] })
  seen.noteRefused('p9m-a', { host: 'waiting.example.org' }, 'not-allowed')
  seen.hide('p9m-a', { host: 'refused.example.org' })
  vi.clearAllMocks()
  events.length = 0
})
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

describe("the owner's page: the same checks as lock-page", () => {
  it('signed out: to the sign-in, which leads back to it', async () => {
    const res = await get({})
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('/login')
    const next = res.headers.get('set-cookie')!.split(';')[0]
    expect(nextAfterSignIn(new Request(`${ORIGIN}/`, { headers: { cookie: next } }))).toBe('/sandboxes/p9m-a/egress-page')
  })
  it('someone else, the admin who does not own it, a token, an unknown sandbox: 403, nothing shown', async () => {
    for (const h of [BOB, ADMIN]) {
      const res = await get(h)
      expect(res.status).toBe(403)
      expect(await res.text()).not.toContain('waiting.example.org')
    }
    expect((await get({ authorization: 'Bearer p9m_alice' })).status).toBe(303)
    expect((await get(ALICE, 'p9m-none')).status).toBe(403)
  })
  for (const [what, h, form] of FORMS) {
    it(`${what}: someone else, the admin who does not own it, a token, another site: no, nothing written`, async () => {
      const before = written()
      expect((await post(h, what, BOB, form)).status).toBe(403)
      expect((await post(h, what, ADMIN, form)).status).toBe(403)
      expect((await post(h, what, { authorization: 'Bearer p9m_alice' }, form)).status).toBe(303)
      expect((await post(h, what, ALICE, form, 'https://evil.example')).status).toBe(403)
      expect((await post(h, what, ALICE, form, ORIGIN, 'p9m-none')).status).toBe(403)
      expect(written()).toEqual(before)
    })
  }
})

describe("the owner's page: what it shows", () => {
  it('the waiting line with its four forms, each to its own address', async () => {
    const html = await (await get(ALICE)).text()
    expect(html).toContain('waiting.example.org')
    expect(html).toContain('action="/sandboxes/p9m-a/egress-page/allow"')
    expect(html).toContain('action="/sandboxes/p9m-a/egress-page/refuse"')
    expect(html).toContain('action="/sandboxes/p9m-a/egress-page/remove"')
    expect(html).toContain('action="/sandboxes/p9m-a/egress-page/mode"')
    // A name without a port: a port field, empty for 80 and 443; and 1 hour
    expect(html).toMatch(/<input[^>]*name="port"[^>]*placeholder="80 and 443"/)
    expect(html).toMatch(/<button name="for" value="1h">1 hour<\/button>/)
    expect(html).toContain('egress-page/allow"><input type="hidden" name="host" value="waiting.example.org"')
  })
  it("an admin's entry: \"by an admin\", never who, and no Remove", async () => {
    const html = await (await get(ALICE)).text()
    expect(html).toContain('by an admin')
    expect(html).not.toContain('boss@example.com')
    expect(html).not.toMatch(/name="host" value="10\.9\.9\.9"/)
    expect(html).toMatch(/name="host" value="kept\.example\.org"/)
  })
  it("an admin's ping entry: ping and its host, by an admin, no Remove for the owner; an admin owner's form names it ping", async () => {
    const st = stateOf('p9m-a')!
    writeState('p9m-a', { ...st, entries: [...st.entries, { host: 'prog.hu', ping: true, by: 'boss@example.com', role: 'admin', at: new Date().toISOString() }] })
    const html = await (await get(ALICE)).text()
    expect(html).toMatch(/<code>ping prog\.hu<\/code> <span class="muted">until removed · by an admin<\/span><\/li>/)
    expect(html).not.toMatch(/name="host" value="prog\.hu"/)
    const v = { filtered: 'yes' as const, mode: 'block' as const, private_open: false, base_list: { on: false, entries: [] }, waiting: [], refused: [], destinations: [],
      entries: [{ host: 'prog.hu', ping: true as const, by_admin: true }], may: { change: true, monitor: true, admin: true } }
    expect(egressPageBody('p9m-a', v)).toContain('<input type="hidden" name="host" value="prog.hu"><input type="hidden" name="ping" value="true"><button aria-label="Remove ping prog.hu from allowed">Remove</button>')
  })
  it("a line only an admin can open: \"needs an admin\", ask the admin, no Allow", async () => {
    seen.forget('p9m-a')
    seen.noteRefused('p9m-a', { host: '10.2.0.15', port: 5432 }, 'private')
    const html = await (await get(ALICE)).text()
    expect(html).toContain('10.2.0.15:5432')
    expect(html).toContain('needs an admin')
    expect(html).toContain('Ask your admin')
    expect(html).not.toContain('egress-page/allow"><input type="hidden" name="host" value="10.2.0.15"')
  })
  it('a hostile reason comes out escaped, as text, with where it was asked', async () => {
    seen.ask('p9m-a', { host: 'waiting.example.org' }, '<img src=x onerror=alert(1)>', 'inside')
    const html = await (await get(ALICE)).text()
    expect(html).not.toContain('<img src=x')
    expect(html).toContain('asked from inside the sandbox: “&lt;img src=x onerror=alert(1)&gt;”')
  })
  it("says what the tab says: why it is not filtered, and to ask the admin (one source)", async () => {
    const tab = createRequire(import.meta.url)('../../ui/egress.js')
    expect(FILTERED).toBe(tab.FILTERED)
    expect(ASK_TEXT).toBe(tab.ASK_TEXT)
    seen.noteRefused('p9m-a', { host: '10.2.0.15', port: 5432 }, 'private')
    expect(await (await get(ALICE)).text()).toContain(ASK_TEXT.replace(/'/g, '&#39;'))
  })
  it('numbers from the view go in as numbers, escaped', () => {
    const v = { filtered: 'yes', mode: 'block', private_open: false, base_list: { on: true, entries: [] }, may: { change: true, monitor: true, admin: false },
      entries: [{ host: 'e.test', port: '<i>' as unknown as number, by_admin: false }],
      waiting: [{ host: 'w.test', count: '<b>' as unknown as number, first: '', last: '', needs: 'owner' as const, folded: '<u>' as unknown as number }],
      refused: [{ host: '<b>r.test', at: '<i>', count: '<b>' as unknown as number, last: '<u>', needs: 'owner' as const }],
      destinations: [{ host: 'd.test', port: 443, first: '', last: '', connections: '<s>' as unknown as number, sent: 0, received: 0 }] }
    const html = egressPageBody('p9m-a', v as never)
    expect(html).not.toMatch(/<b>|<u>|<s>|<i>/)
    expect(html).toContain('NaN×')
  })
  it('a sandbox that is not filtered says why, and has no forms', async () => {
    fs.rmSync(`${root}/sandboxes/alice@example.com/p9m-a/egress.json`, { force: true })
    const html = await (await get(ALICE)).text()
    expect(html).toMatch(/not filtered|everything gets out/i)
    expect(html).not.toContain('<form')
  })
})

describe("the owner's page: the four forms", () => {
  it('allow, for good or for 1 hour, with a port; then it waits no more', async () => {
    const res = await post(allow, 'allow', ALICE, { host: 'waiting.example.org', port: '' })
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('Allowed: waiting.example.org')
    expect(stateOf('p9m-a')!.entries).toContainEqual(expect.objectContaining({ host: 'waiting.example.org', by: 'alice@example.com', role: 'user' }))
    expect(seen.waitingOf('p9m-a')).toEqual([])
    await post(allow, 'allow', ALICE, { host: 'other.example.org', port: '8443', for: '1h' })
    expect(stateOf('p9m-a')!.entries).toContainEqual(expect.objectContaining({ host: 'other.example.org', port: 8443, until: expect.any(String) }))
    expect(events.map(e => [e.action, e.outcome, e.actor.sub, e.actor.via, e.target?.name])).toEqual([
      ['egress.allow', 'ok', 'alice@example.com', 'user-session', 'p9m-a'],
      ['egress.allow', 'ok', 'alice@example.com', 'user-session', 'p9m-a'],
    ])
  })
  it('a private address: only an admin, the page says so, nothing written', async () => {
    const before = written()
    const res = await post(allow, 'allow', ALICE, { host: '10.2.0.15', port: '5432' })
    expect(res.status).toBe(403)
    expect(await res.text()).toContain('An admin must allow this')
    expect(written()).toEqual(before)
  })
  it('not an address: 400 naming it, escaped', async () => {
    const res = await post(allow, 'allow', ALICE, { host: 'a b<x>', port: '' })
    expect(res.status).toBe(400)
    const html = await res.text()
    expect(html).not.toContain('<x>')
    expect(html).toContain('a b&lt;x&gt;')
  })
  it('remove its own entry, not an admin\'s', async () => {
    expect((await post(remove, 'remove', ALICE, { host: 'kept.example.org' })).status).toBe(200)
    expect(stateOf('p9m-a')!.entries.map(e => e.host)).toEqual(['10.9.9.9'])
    expect((await post(remove, 'remove', ALICE, { host: '10.9.9.9' })).status).toBe(403)
    expect((await post(remove, 'remove', ALICE, { host: 'gone.example.org' })).status).toBe(200)
    expect(events.map(e => e.action)).toEqual(['egress.remove', 'egress.remove'])
  })
  it('refuse a waiting line', async () => {
    expect((await post(refuse, 'refuse', ALICE, { host: 'waiting.example.org' })).status).toBe(200)
    expect(seen.waitingOf('p9m-a')).toEqual([])
    expect(events.map(e => e.action)).toEqual(['egress.refuse'])
  })
  it('the refused ones: how often tried, Allow and Remove; an admin-only or a folded one only Remove', async () => {
    seen.noteRefused('p9m-a', { host: 'refused.example.org' }, 'not-allowed')
    seen.hide('p9m-a', { host: '10.2.0.15', port: 5432 })
    const html = await (await get(ALICE)).text()
    expect(html).toContain('<h2>Refused (2)</h2>')
    expect(html).toMatch(/<code>refused\.example\.org<\/code> refused just now · tried 1× since, just now/)
    expect(html).toMatch(/<code>10\.2\.0\.15:5432<\/code> refused just now · not tried since/)
    expect(html).toContain('egress-page/allow"><input type="hidden" name="host" value="refused.example.org"')
    expect(html).not.toContain('egress-page/allow"><input type="hidden" name="host" value="10.2.0.15"')
    expect(html).toContain('egress-page/unrefuse"><input type="hidden" name="host" value="10.2.0.15"')
    expect(html).toContain('<button aria-label="Forget the refusal of 10.2.0.15:5432">Remove</button>')
    expect((await post(unrefuse, 'unrefuse', ALICE, { host: 'refused.example.org' })).status).toBe(200)
    expect((await post(unrefuse, 'unrefuse', ALICE, { host: 'refused.example.org' })).status).toBe(200)
    expect((await post(unrefuse, 'unrefuse', ALICE, { host: '10.2.0.15', port: '5432' })).status).toBe(200)
    expect(seen.refusedOf('p9m-a')).toEqual([])
    expect(events.map(e => e.action).filter(a => a !== 'egress.blocked')).toEqual(['egress.unrefuse', 'egress.unrefuse'])
    expect(await (await get(ALICE)).text()).not.toContain('<h2>Refused')
  })
  it('the mode and the base list', async () => {
    expect((await post(mode, 'mode', ALICE, { mode: 'monitor' })).status).toBe(200)
    expect(stateOf('p9m-a')!.mode).toBe('monitor')
    expect((await post(mode, 'mode', ALICE, { base_list: 'off' })).status).toBe(200)
    expect(stateOf('p9m-a')!.baseList).toBe(false)
    expect((await post(mode, 'mode', ALICE, { private_open: 'on' })).status).toBe(400)
    expect(events.map(e => [e.action, e.detail])).toEqual([['egress.mode', { mode: 'monitor' }], ['egress.mode', { base_list: false }], ['egress.mode', undefined]])
  })
  it('monitor while the admin lets no owner switch to it: refused, nothing written', async () => {
    writeSettings({ ...settings(), ownersMayMonitor: false })
    const before = written()
    const res = await post(mode, 'mode', ALICE, { mode: 'monitor' })
    expect(res.status).toBe(403)
    expect(await res.text()).toContain('Only an admin switches this sandbox to monitor mode')
    expect(written()).toEqual(before)
    expect(await (await get(ALICE)).text()).not.toContain('value="monitor"')
  })
  it("a damaged settings file: 503 with a fixed text, nothing of the file's path or error; nothing written", async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => {})
    fs.mkdirSync(`${root}/data`, { recursive: true }); fs.writeFileSync(`${root}/data/egress.json`, 'not json')
    const before = written()
    for (const [what, h, form] of FORMS) {
      const res = await post(h, what, ALICE, form)
      expect(res.status, what).toBe(503)
      const text = await res.text()
      expect(text, what).toMatch(/need its admin/)
      expect(text, what).not.toMatch(/damaged|egress\.json|not json/)
    }
    expect(written()).toEqual(before)
    said.mockRestore()
  })
})

describe("the admin's page, Settings → Outgoing traffic", () => {
  const open = (headers: Record<string, string>) => Promise.resolve(settingsPage(new Request(`${ORIGIN}/settings/egress`, { headers: { host: 'p9m.lvh.me', ...headers } })))
  it('the admin gets it, its menu item marked', async () => {
    const res = await open(ADMIN)
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain('data-egress-settings')
    expect(html).toMatch(/<a class="rail-item adv active" href="\/settings\/egress" aria-current="page"/)
    expect(html).toContain('<script src="/assets/egress.js" defer></script>')
    // After panel.js (its escaping), before app.js (which uses it)
    expect(html.indexOf('/assets/panel.js')).toBeLessThan(html.indexOf('/assets/egress.js'))
    expect(html.indexOf('/assets/egress.js')).toBeLessThan(html.indexOf('/assets/app.js'))
    expect((await asset(new Request(`${ORIGIN}/assets/egress.js`))).status).toBe(200)
    expect(html).toContain('<span>Settings</span> › <span>Outgoing traffic</span>')
  })
  it('a user does not; signed out, to the sign-in', async () => {
    const res = await open(ALICE)
    expect(await res.text()).not.toContain('data-egress-settings')
    expect((await open({})).headers.get('location')).toBe('/login')
  })
})

describe('long lists on the owner\'s page, without script', () => {
  it('20 lines, the rest behind More; the headings keep the whole count', () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ host: `h${i}.test`, port: 443, count: 1, first: '2026-01-01T00:00:00Z', last: '2026-01-01T00:00:00Z', connections: 1, sent: 1, received: 1, at: '2026-01-01T00:00:00Z', needs: 'owner' as const, by_admin: false }))
    const v = { filtered: 'yes' as const, mode: 'block' as const, private_open: false, base_list: { on: false, entries: [] },
      waiting: many, refused: many, entries: many, destinations: many, may: { change: true, monitor: true, admin: false } }
    const html = egressPageBody('p9m-a', v)
    expect(html).toContain('<h2>Waiting (30)</h2>')
    for (const what of ['waiting addresses', 'refused addresses', 'allowed addresses', 'destinations']) expect(html).toContain(`<span class="when-closed">More (10)<span class="sr-only">: show 10 more ${what}</span></span>`)
    expect(html).not.toContain('<script')
    // one just allowed is not behind More
    const added = egressPageBody('p9m-a', v, { note: 'Allowed: h29.test:443, for 1 hour.' })
    expect(added.split('<h2>Allowed here</h2>')[1].split('<details')[0]).toContain('h29.test:443')
    expect(egressPageBody('p9m-a', { ...v, waiting: many.slice(0, 25), refused: [], entries: [], destinations: [] })).not.toContain('<details')
  })
})
