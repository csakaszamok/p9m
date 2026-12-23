import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { createServer } from 'node:http'
import { startScriptSocket } from '../../services/scriptSocket'
import { fakeWeb, scriptLogin } from '../helpers/fakeWeb'
import { testSocket } from '../helpers/testSocket'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-api-'))
vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
vi.stubEnv('SESSION_SECRET', 'test-secret')
vi.stubEnv('PUBLIC_URL', 'http://p9m.test')
vi.stubEnv('ACCESS_TOKENS_FILE', path.join(tmp, 'access-tokens.json'))
vi.stubEnv('SANDBOXES_DIR', path.join(tmp, 'sandboxes'))

const { createAuditWriter } = await import('../../services/audit/writer')
const { setAuditWriterForTests } = await import('../../services/audit/index')
const { createToken } = await import('../../services/tokens')
const { createCreatorToken } = await import('../helpers/creatorToken')
const { createSession } = await import('../../services/session')
const { SESSION_COOKIE, cookieName } = await import('../../services/cookies')
const { scopedTokenAllows } = await import('../../services/principal')
const { ACTIONS, OTHER_ACTIONS } = await import('../../services/audit/actions')
const readLog = (await import('../../routes/audit/GET')).default
const exportLog = (await import('../../routes/audit/export/GET')).default
const verifyLog = (await import('../../routes/audit/verify/GET')).default
const postEvent = (await import('../../routes/audit/events/POST')).default
const sandboxLog = (await import('../../routes/sandboxes/[name]/audit/GET')).default
const routeOpenapi = {
  read: (await import('../../routes/audit/GET')).openapi,
  export: (await import('../../routes/audit/export/GET')).openapi,
  sandbox: (await import('../../routes/sandboxes/[name]/audit/GET')).openapi,
}
const { runWithAuditContext } = await import('../../services/audit/context')
const { withLogin } = await import('../../services/login/context')
type Script = { postAuditEvent: (event: object, timeoutMs?: number) => Promise<void> }
// @ts-expect-error a plain script, without types
const restoreBackups = await import('../../scripts/restore-backups.mjs') as Script
// @ts-expect-error a plain script, without types
const cloneSandbox = await import('../../scripts/clone-sandbox.mjs') as Script
import type { AuditEvent, EventInput } from '../../services/audit/event'

let dir: string
let writer: ReturnType<typeof createAuditWriter>
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(tmp, 'log-'))
  vi.stubEnv('AUDIT_DIR', dir)
  writer = createAuditWriter({ dir })
  setAuditWriterForTests(writer)
})
afterEach(() => { setAuditWriterForTests(null); vi.restoreAllMocks() })

const events = async (): Promise<AuditEvent[]> => {
  await writer.idle()
  return fs.readdirSync(dir).filter(f => f.endsWith('.jsonl'))
    .flatMap(f => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as AuditEvent))
}
const record = async (inputs: EventInput[]) => { for (const i of inputs) await writer.record(i) }

const admin = { authorization: 'Bearer admin-secret' }
const bearer = (token: string) => ({ authorization: `Bearer ${token}` })
const userToken = (sub: string, sandbox: string | null = null) => bearer(createToken(sub, 't', '30d', new Date(), sandbox).token)
const session = (sub: string, role: 'user' | 'admin') => ({ cookie: `${cookieName(SESSION_COOKIE)}=${createSession(sub, role)}`, origin: 'http://p9m.test', host: 'p9m.test' })
const get = (handler: (r: Request) => Response | Promise<Response>, url: string, headers: Record<string, string> = {}) =>
  Promise.resolve(handler(new Request(`http://p9m.test${url}`, { headers })))

const sandboxEvent = (name: string, owner: string, sub: string, action = 'sandbox.start'): EventInput => ({
  action, outcome: 'ok', status: 200, channel: 'api', actor: { sub, role: sub === 'admin' ? 'admin' : 'user', via: 'token' },
  ip: `ip-of-${sub}`, target: { kind: 'sandbox', name, owner },
})

describe('GET /audit', () => {
  it('without credentials 401, a user token 403, a scoped token 403, the admin 200', async () => {
    expect((await get(readLog, '/audit')).status).toBe(401)
    expect((await get(readLog, '/audit', userToken('a@x.test'))).status).toBe(403)
    expect((await get(readLog, '/audit', userToken('a@x.test', 'p9m-a'))).status).toBe(403)
    expect((await get(readLog, '/audit', session('a@x.test', 'user'))).status).toBe(401)
    expect((await get(readLog, '/audit', session('admin', 'admin'))).status).toBe(200)
    expect((await get(readLog, '/audit', admin)).status).toBe(200)
  })

  it('{ events, next_before, head }, newest first, filtered; writes audit.read with the filter for the first page only', async () => {
    await record([sandboxEvent('p9m-a', 'a@x.test', 'a@x.test'), sandboxEvent('p9m-b', 'b@x.test', 'b@x.test'), sandboxEvent('p9m-a', 'a@x.test', 'admin')])
    const res = await get(readLog, '/audit?target=p9m-a&limit=1', admin)
    expect(res.status).toBe(200)
    const body = await res.json() as { events: AuditEvent[]; next_before: number | null; head: { seq: number; hash: string } }
    expect(body.events.map(e => e.seq)).toEqual([3])
    expect(body.next_before).toBe(3)
    expect(body.head).toEqual({ seq: 3, hash: body.events[0].hash })
    const next = await (await get(readLog, `/audit?target=p9m-a&limit=1&before=${body.next_before}`, admin)).json() as { events: AuditEvent[]; next_before: number | null }
    expect(next.events.map(e => e.seq)).toEqual([1])
    expect(next.next_before).toBeNull()
    const reads = (await events()).filter(e => e.action === 'audit.read')
    expect(reads).toHaveLength(1)
    expect(reads[0]).toMatchObject({ outcome: 'ok', actor: { sub: 'admin', via: 'admin-token' }, detail: { filter: 'target=p9m-a' } })
  })

  it('a bad filter or limit: 400', async () => {
    for (const q of ['from=nope', 'limit=0', 'limit=501', 'limit=x', 'before=-1', 'outcome=meh', 'match=meh', 'views=meh']) {
      expect((await get(readLog, `/audit?${q}`, admin)).status, q).toBe(400)
    }
  })
})

describe('GET /audit/export', () => {
  it('admin only; csv: an attachment, writes audit.export with the filter and the format', async () => {
    expect((await get(exportLog, '/audit/export')).status).toBe(401)
    expect((await get(exportLog, '/audit/export', userToken('a@x.test'))).status).toBe(403)
    await record([sandboxEvent('p9m-a', 'a@x.test', 'a@x.test')])
    const res = await get(exportLog, '/audit/export?format=csv&from=2026-01-01&to=2099-12-31&action=sandbox.', admin)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toMatch(/^text\/csv/)
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="audit-2026-01-01-2099-12-31.csv"')
    const csv = await res.text()
    expect(csv.split('\r\n')[0]).toMatch(/^seq,at,action/)
    expect(csv).toContain('"p9m-a"')
    // The refused attempts are recorded too, denied
    expect((await events()).filter(e => e.action === 'audit.export').map(e => e.outcome)).toEqual(['denied', 'denied', 'ok'])
    const exported = (await events()).filter(e => e.action === 'audit.export' && e.outcome === 'ok')
    expect(exported[0].detail).toEqual({ filter: 'from=2026-01-01T00:00:00.000Z&to=2099-12-31T23:59:59.999Z&action=sandbox.', format: 'csv' })
  })

  it('jsonl by default, named for all time without a range; a second export writes a second event', async () => {
    await record([sandboxEvent('p9m-a', 'a@x.test', 'a@x.test')])
    const res = await get(exportLog, '/audit/export', admin)
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="audit-all.jsonl"')
    // Read as it is sent: the export's own event, written when the answer began, is in it too
    const lines = (await res.text()).trim().split('\n').map(l => JSON.parse(l) as AuditEvent)
    expect(lines.map(e => [e.seq, e.action])).toEqual([[1, 'sandbox.start'], [2, 'audit.export']])
    await (await get(exportLog, '/audit/export?format=jsonl', admin)).text()
    expect((await events()).filter(e => e.action === 'audit.export')).toHaveLength(2)
    expect((await get(exportLog, '/audit/export?format=xml', admin)).status).toBe(400)
  })
})

describe('GET /audit/verify', () => {
  it('admin only; the chain check of the log', async () => {
    expect((await get(verifyLog, '/audit/verify')).status).toBe(401)
    expect((await get(verifyLog, '/audit/verify', userToken('a@x.test'))).status).toBe(403)
    await record([sandboxEvent('p9m-a', 'a@x.test', 'a@x.test')])
    const body = await (await get(verifyLog, '/audit/verify', admin)).json()
    // Its own audit.verify event comes after the answer
    const all = (await events()).slice(0, -1)
    expect(body).toMatchObject({ ok: true, events: all.length, last_seq: all.length, last_hash: all.at(-1)!.hash })
  })

  it('a check that cannot run: 500 with a plain message, never ok', async () => {
    const real = process.execPath
    vi.spyOn(console, 'error').mockImplementation(() => {})
    process.execPath = path.join(tmp, 'no-node-here')
    try {
      const res = await get(verifyLog, '/audit/verify', admin)
      expect(res.status).toBe(500)
      expect(await res.json()).toEqual({ error: 'The audit log could not be checked' })
    } finally { process.execPath = real }
  })
})

describe('GET /sandboxes/[name]/audit', () => {
  it('the owner sees their sandbox\'s events; other people\'s come without ip', async () => {
    await record([
      sandboxEvent('p9m-a', 'a@x.test', 'a@x.test'),
      sandboxEvent('p9m-a', 'a@x.test', 'admin', 'sandbox.stop'),
      sandboxEvent('p9m-b', 'a@x.test', 'a@x.test'),
      { ...sandboxEvent('p9m-a', 'a@x.test', 'a@x.test'), target: { kind: 'token', name: 'p9m-a', owner: 'a@x.test' } },
    ])
    const res = await get(sandboxLog, '/sandboxes/p9m-a/audit', userToken('a@x.test'))
    expect(res.status).toBe(200)
    const body = await res.json() as { events: AuditEvent[]; next_before: number | null }
    expect(body.events.map(e => [e.seq, e.actor.sub, e.ip])).toEqual([[2, 'admin', undefined], [1, 'a@x.test', 'ip-of-a@x.test']])
    expect(body).not.toHaveProperty('head')
    // Nor can they search by someone else's address
    expect((await get(sandboxLog, '/sandboxes/p9m-a/audit?ip=ip-of-admin', userToken('a@x.test'))).status).toBe(400)
    expect((await (await get(sandboxLog, '/sandboxes/p9m-a/audit?ip=ip-of-admin', admin)).json()).events.map((e: AuditEvent) => e.seq)).toEqual([2])
  })

  it("an admin's egress and lock events: to the owner only that an admin did it, no name, no address, not found by the name", async () => {
    vi.stubEnv('USER_CONSOLE', 'true')
    const boss = (action: string): EventInput => ({ ...sandboxEvent('p9m-a', 'a@x.test', 'boss@x.test', action), actor: { sub: 'boss@x.test', role: 'admin', via: 'session' } })
    await record([boss('egress.allow'), boss('egress.remove'), boss('sandbox.lock'), boss('sandbox.unlock'), boss('sandbox.stop'), sandboxEvent('p9m-a', 'a@x.test', 'a@x.test', 'egress.allow')])
    const token = userToken('a@x.test')
    const shown = async (q = '') => ((await (await get(sandboxLog, `/sandboxes/p9m-a/audit${q}`, token)).json()) as { events: AuditEvent[] }).events
    const all = await shown()
    expect(JSON.stringify(all.filter(e => e.action !== 'sandbox.stop'))).not.toContain('boss@x.test')
    // Other admin actions are as before: who, without the address
    expect(all.map(e => [e.action, e.actor, e.ip])).toEqual([
      ['egress.allow', { sub: 'a@x.test', role: 'user', via: 'token' }, 'ip-of-a@x.test'],
      ['sandbox.stop', { sub: 'boss@x.test', role: 'admin', via: 'session' }, undefined],
      ['sandbox.unlock', { role: 'admin' }, undefined],
      ['sandbox.lock', { role: 'admin' }, undefined],
      ['egress.remove', { role: 'admin' }, undefined],
      ['egress.allow', { role: 'admin' }, undefined],
    ])
    // Nor found by the name
    expect((await shown('?actor=boss@x.test')).map(e => e.action)).toEqual(['sandbox.stop'])
    expect((await shown('?actor=boss&match=contains')).map(e => e.action)).toEqual(['sandbox.stop'])
    // The admin sees who
    const adminView = ((await (await get(sandboxLog, '/sandboxes/p9m-a/audit', admin)).json()) as { events: AuditEvent[] }).events
    expect(adminView.filter(e => e.actor.sub === 'boss@x.test')).toHaveLength(5)
    // The owner's browser session does not reach this route at all
    expect((await get(sandboxLog, '/sandboxes/p9m-a/audit', session('a@x.test', 'user'))).status).toBe(403)
    vi.stubEnv('USER_CONSOLE', '')
  })

  it('after the name went to another owner, each sees only their own time; the admin sees all', async () => {
    await record([
      sandboxEvent('p9m-a', 'a@x.test', 'a@x.test'),
      sandboxEvent('p9m-a', 'a@x.test', 'a@x.test', 'sandbox.delete'),
      sandboxEvent('p9m-a', 'b@x.test', 'b@x.test', 'sandbox.create'),
      sandboxEvent('p9m-a', 'b@x.test', 'b@x.test'),
    ])
    const seqs = async (headers: Record<string, string>, q = '') =>
      ((await (await get(sandboxLog, `/sandboxes/p9m-a/audit${q}`, headers)).json()) as { events: AuditEvent[] }).events
        .filter(e => e.action !== 'sandbox.audit.read').map(e => e.seq)
    expect(await seqs(userToken('b@x.test'))).toEqual([4, 3])
    // The former owner keeps the history of the sandbox they deleted
    expect(await seqs(userToken('a@x.test'))).toEqual([2, 1])
    // owner= in the query does not widen it
    expect(await seqs(userToken('b@x.test'), '?owner=a@x.test')).toEqual([4, 3])
    expect(await seqs(userToken('c@x.test'))).toEqual([])
    // Nor does a match on parts: not to another owner's events, nor for an address that is part of theirs
    expect(await seqs(userToken('b@x.test'), '?match=contains&owner=x.test&target=p9m')).toEqual([4, 3])
    expect(await seqs(userToken('@x.test'), '?match=contains')).toEqual([])
    expect(await seqs(admin)).toEqual([4, 3, 2, 1])
    expect(await seqs(admin, '?owner=a@x.test')).toEqual([2, 1])
    // The admin sees everyone's ip
    const adminView = await (await get(sandboxLog, '/sandboxes/p9m-a/audit', admin)).json() as { events: AuditEvent[] }
    expect(adminView.events.filter(e => e.action !== 'sandbox.audit.read').every(e => e.ip)).toBe(true)
  })

  it('a token limited to one sandbox, a creator token and no credentials are refused', async () => {
    await record([sandboxEvent('p9m-a', 'a@x.test', 'a@x.test')])
    expect(scopedTokenAllows('GET', '/sandboxes/p9m-a/audit')).toBe(false)
    expect((await get(sandboxLog, '/sandboxes/p9m-a/audit', userToken('a@x.test', 'p9m-a'))).status).toBe(403)
    expect((await get(sandboxLog, '/sandboxes/p9m-a/audit', bearer(createCreatorToken('a@x.test', new Date(), ['p9m-a']).token))).status).toBe(403)
    expect((await get(sandboxLog, '/sandboxes/p9m-a/audit')).status).toBe(401)
  })

  it('writes sandbox.audit.read for the first page only', async () => {
    await record([sandboxEvent('p9m-a', 'a@x.test', 'a@x.test')])
    await get(sandboxLog, '/sandboxes/p9m-a/audit?action=sandbox.', userToken('a@x.test'))
    await get(sandboxLog, '/sandboxes/p9m-a/audit?before=5', userToken('a@x.test'))
    const reads = (await events()).filter(e => e.action === 'sandbox.audit.read')
    expect(reads).toHaveLength(1)
    expect(reads[0]).toMatchObject({ actor: { sub: 'a@x.test' }, target: { kind: 'sandbox', name: 'p9m-a' }, detail: { filter: 'action=sandbox.' } })
  })
})

describe('POST /audit/events', () => {
  const post = (body: unknown, headers: Record<string, string>) => Promise.resolve(postEvent(new Request('http://p9m.test/audit/events', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-p9m-client-ip': '127.0.0.1', 'x-real-ip': '6.6.6.6', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body),
  })))
  const started = { action: 'server.restore.started', outcome: 'ok', detail: { sandboxes: 'all', old_server_is_gone: false } }

  it('only the admin token: none 401, a user token 403, an admin session 403', async () => {
    expect((await post(started, {})).status).toBe(401)
    expect((await post(started, userToken('a@x.test'))).status).toBe(403)
    expect((await post(started, session('admin', 'admin'))).status).toBe(403)
    expect(await events()).toEqual([])
  })

  it('writes the event it is given: channel script, the admin as actor, the ip', async () => {
    const res = await post({ ...started, target: { kind: 'sandbox', name: 'p9m-a', owner: 'a@x.test' } }, admin)
    expect(res.status).toBe(200)
    const [ev] = await events()
    expect(ev).toMatchObject({
      action: 'server.restore.started', outcome: 'ok', channel: 'script', ip: '127.0.0.1',
      actor: { sub: 'admin', role: 'admin', via: 'admin-token' },
      target: { kind: 'sandbox', name: 'p9m-a', owner: 'a@x.test' }, detail: { sandboxes: 'all', old_server_is_gone: false },
    })
    expect(await res.json()).toEqual({ seq: 1 })
  })

  it('anything else: 400, nothing written', async () => {
    const bad: unknown[] = [
      { action: 'token.create', outcome: 'ok' },
      { action: 'server.restore.started', outcome: 'maybe' },
      { action: 'server.restore.started' },
      { action: 'server.restore.started', outcome: 'ok', target: { kind: 'sandbox' } },
      { action: 'server.restore.started', outcome: 'ok', target: { kind: 'sandbox', name: 'x'.repeat(201) } },
      { action: 'server.restore.started', outcome: 'ok', target: { kind: 'sandbox', name: 'a', owner: 5 } },
      { action: 'server.restore.started', outcome: 'ok', detail: { a: { b: 1 } } },
      { action: 'server.restore.started', outcome: 'ok', detail: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`k${i}`, i])) },
      { action: 'server.restore.started', outcome: 'ok', detail: ['x'] },
      { action: 'server.restore.started', outcome: 'ok', extra: 1 },
      '{not json',
      [],
    ]
    for (const b of bad) expect((await post(b, admin)).status, JSON.stringify(b)).toBe(400)
    expect(await events()).toEqual([])
  })

  it('a long detail string is cut to 512; the script actions are listed as recorded outside the table', async () => {
    await post({ action: 'backup.restore', outcome: 'failed', target: { kind: 'sandbox', name: 'p9m-a' }, detail: { message: 'x'.repeat(5000) } }, admin)
    const [ev] = await events()
    expect(String(ev.detail?.message).length).toBeLessThanOrEqual(513)
    expect(ev.outcome).toBe('failed')
    for (const a of ['server.restore.started', 'server.restore.finished', 'sandbox.copy.pack', 'sandbox.copy.unpack']) expect(OTHER_ACTIONS).toContain(a)
    expect(ACTIONS['POST audit/events']).toMatchObject({ audit: false })
  })
})

describe('the scripts post their events', () => {
  // The web's socket for the admin scripts, answered by the route itself
  async function throughSocket(): Promise<() => Promise<void>> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-web-'))
    const at = path.join(dir, 'web.sock')
    const server = await startScriptSocket(async (req, res, _internal, script) => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c as Buffer)
      const r = await withLogin({ scriptProof: script }, async () =>
        postEvent(new Request(`http://p9m.test${req.url}`, { method: req.method, headers: { 'content-type': 'application/json' }, body: Buffer.concat(chunks) })))
      res.writeHead(r.status, { 'content-type': 'application/json' }).end(await r.text())
    }, { path: at, log: () => {} })
    process.env.P9M_WEB_SOCKET = at
    const lg = await scriptLogin()
    process.env.P9M_LOGIN_SCRIPTS_SOCKET = lg.socket
    return async () => { server?.close(); await lg.close(); fs.rmSync(dir, { recursive: true, force: true }) }
  }
  afterEach(() => { delete process.env.P9M_WEB_SOCKET; delete process.env.P9M_LOGIN_SCRIPTS_SOCKET })

  it.skipIf(process.platform === 'win32')("restore-backups and clone-sandbox: through POST /audit/events on the web's socket, as the admin", async () => {
    const done = await throughSocket()
    try {
      await restoreBackups.postAuditEvent({ action: 'server.restore.finished', outcome: 'ok', detail: { restored: 2, failed: 0 } })
      await cloneSandbox.postAuditEvent({ action: 'sandbox.copy.pack', outcome: 'ok', target: { kind: 'sandbox', name: 'p9m-a', owner: 'a@x.test' } })
    } finally { await done() }
    expect((await events()).map(e => [e.action, e.channel, e.actor.sub])).toEqual([
      ['server.restore.finished', 'script', 'admin'], ['sandbox.copy.pack', 'script', 'admin'],
    ])
  })

  it.skipIf(process.platform === 'win32')('restore-backups: a detail value that is not a string, number or boolean is sent as text, an empty one left out', async () => {
    const done = await throughSocket()
    try {
      await restoreBackups.postAuditEvent({ action: 'backup.restore', outcome: 'failed', target: { kind: 'sandbox', name: 'p9m-a' }, detail: { how: 'lost server', message: new Error('restic: no snapshot'), gone: undefined, n: null } })
    } finally { await done() }
    const [ev] = await events()
    expect(ev).toMatchObject({ action: 'backup.restore', outcome: 'failed', detail: { how: 'lost server', message: 'Error: restic: no snapshot' } })
    expect(Object.keys(ev.detail!)).toEqual(['how', 'message'])
  })

  it('a failed post says so on stderr, never with the proof, and the script goes on', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    process.env.P9M_LOGIN_SCRIPTS_SOCKET = path.join(os.tmpdir(), 'p9m-no-such-login.sock')
    await expect(restoreBackups.postAuditEvent({ action: 'server.restore.started', outcome: 'ok' })).resolves.toBeUndefined()
    expect(err.mock.calls.splice(0)).toEqual([[expect.stringMatching(/^audit: not recorded \(p9m-login is not listening on /)]])
    const lg = await scriptLogin()
    process.env.P9M_LOGIN_SCRIPTS_SOCKET = lg.socket
    process.env.P9M_WEB_SOCKET = path.join(os.tmpdir(), 'p9m-no-such-web.sock')
    await expect(restoreBackups.postAuditEvent({ action: 'server.restore.started', outcome: 'ok' })).resolves.toBeUndefined()
    const { socket, close } = await fakeWeb(() => [400, { error: 'nope' }])
    process.env.P9M_WEB_SOCKET = socket
    try {
      await expect(cloneSandbox.postAuditEvent({ action: 'sandbox.copy.unpack', outcome: 'ok' })).resolves.toBeUndefined()
    } finally { await close(); await lg.close() }
    const said = err.mock.calls.map(c => c[0])
    expect(said[0]).toMatch(/^audit: not recorded \(Purgatorium's web is not listening on .*p9m-executor/)
    expect(said[1]).toBe('audit: not recorded (400: nope)')
    expect(lg.given).toHaveLength(2)
    for (const p of lg.given) expect(JSON.stringify(err.mock.calls)).not.toContain(p.slice(-86))
  })

  it('a web that does not answer is given up after the timeout', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const socket = testSocket()
    const silent = createServer(() => { /* never answers */ })
    await new Promise<void>(r => silent.listen(socket, r))
    const lg = await scriptLogin()
    process.env.P9M_WEB_SOCKET = socket
    process.env.P9M_LOGIN_SCRIPTS_SOCKET = lg.socket
    try {
      const t = Date.now()
      await restoreBackups.postAuditEvent({ action: 'server.restore.started', outcome: 'ok' }, 50)
      expect(Date.now() - t).toBeLessThan(2000)
    } finally { silent.closeAllConnections(); silent.close(); await lg.close() }
    expect(err.mock.calls).toEqual([['audit: not recorded (no answer in 0.05 s)']])
  })
})

describe('the MCP tools', () => {
  it('answer at most 100 events a page over MCP (a tool\'s answer is cut beyond 100 000 bytes), with the next page', async () => {
    await record(Array.from({ length: 150 }, () => sandboxEvent('p9m-a', 'a@x.test', 'a@x.test')))
    const mcp = <T>(fn: () => T) => runWithAuditContext({ ip: null, channel: 'mcp' }, fn)
    const all = await (await mcp(() => get(readLog, '/audit?limit=500', admin))).json()
    expect(all.events).toHaveLength(100)
    expect(all.next_before).toBe(all.events.at(-1).seq)
    const one = await (await mcp(() => get(sandboxLog, '/sandboxes/p9m-a/audit?limit=500', admin))).json()
    expect(one.events).toHaveLength(100)
    expect((await (await get(readLog, '/audit?limit=500', admin)).json()).events.length).toBeGreaterThan(100)
    expect(routeOpenapi.read.parameters.find(x => x.name === 'limit')!.description).toMatch(/MCP.*100/)
  })

  it('list every filter they take', () => {
    const names = (o: { parameters: Array<{ name: string }> }) => o.parameters.map(x => x.name).sort()
    const filters = ['from', 'to', 'actor', 'action', 'target', 'owner', 'outcome', 'ip', 'match', 'views']
    expect(names(routeOpenapi.read)).toEqual([...filters, 'before', 'limit'].sort())
    expect(names(routeOpenapi.export)).toEqual([...filters, 'format'].sort())
    expect(names(routeOpenapi.sandbox)).toEqual(['from', 'to', 'actor', 'action', 'outcome', 'ip', 'match', 'views', 'before', 'limit'].sort())
  })
})
