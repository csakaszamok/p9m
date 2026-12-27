import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { createAuditWriter } from '../../../services/audit/writer'
import type { AuditWriter } from '../../../services/audit/writer'
import type { AuditEvent } from '../../../services/audit/event'
import { recordEvent, setAuditWriterForTests, auditOn, auditDir } from '../../../services/audit/index'
import { ACTIONS } from '../../../services/audit/actions'
import { audited, cleanDetail } from '../../../services/audit/audited'
import { runWithAuditContext, addAuditDetail, setAuditTarget, auditContext } from '../../../services/audit/context'
import { sandboxOwner } from '../../../services/audit/owner'

let tmp: string
let dir: string
let writer: AuditWriter

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audited-'))
  dir = path.join(tmp, 'audit')
  writer = createAuditWriter({ dir })
  setAuditWriterForTests(writer)
  vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
})
afterEach(() => {
  setAuditWriterForTests(null)
  vi.unstubAllEnvs()
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const k of Object.keys(ACTIONS)) if (k.startsWith('POST test/') || k.startsWith('GET test/')) delete ACTIONS[k]
  fs.rmSync(tmp, { recursive: true, force: true })
})

const fileText = (): string => {
  if (!fs.existsSync(dir)) return ''
  return fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).map(f => fs.readFileSync(path.join(dir, f), 'utf8')).join('')
}
const events = async (): Promise<AuditEvent[]> => {
  await writer.idle()
  return fileText().split('\n').filter(Boolean).map(l => JSON.parse(l))
}
const admin = { authorization: 'Bearer admin-secret' }
const req = (p: string, headers: Record<string, string> = {}, init: RequestInit = {}) =>
  new Request(`http://p9m.test${p}`, { method: 'POST', headers, ...init })
const ok = () => new Response('ok', { status: 200 })

describe('audited', () => {
  it('writes one event with the action, actor, target and the context', async () => {
    ACTIONS['POST test/[name]/stop'] = { action: 'test.stop', target: { kind: 'box', param: 'name' } }
    const handler = audited('POST test/[name]/stop', ok)
    const res = await runWithAuditContext({ ip: '203.0.113.7', channel: 'mcp' }, () => handler(req('/test/abc/stop', admin)))
    expect(res.status).toBe(200)
    const evs = await events()
    expect(evs).toHaveLength(1)
    expect(evs[0]).toMatchObject({
      action: 'test.stop', outcome: 'ok', status: 200, channel: 'mcp', ip: '203.0.113.7',
      actor: { sub: 'admin', role: 'admin', via: 'admin-token' }, target: { kind: 'box', name: 'abc' },
    })
  })

  it('returns the very Response the handler returned and leaves the body unread', async () => {
    ACTIONS['POST test/[name]/stop'] = { action: 'test.stop' }
    const answer = new Response('x')
    let seen: Request | null = null
    const handler = audited('POST test/[name]/stop', r => { seen = r; return answer })
    const r = req('/test/abc/stop', admin, { body: 'payload' })
    expect(await handler(r)).toBe(answer)
    expect(seen).toBe(r)
    expect(r.bodyUsed).toBe(false)
    expect(await r.text()).toBe('payload')
  })

  it('a sync handler stays sync: the same Response, its detail in one event', async () => {
    ACTIONS['POST test/[name]/stop'] = { action: 'test.stop', detail: ['n'] }
    const answer = new Response('x', { status: 201 })
    const handler = audited('POST test/[name]/stop', (_r: Request): Response => { addAuditDetail({ n: 7 }); return answer })
    const out: Response = handler(req('/test/abc/stop', admin))
    expect(out).toBeInstanceOf(Response)
    expect(out).toBe(answer)
    const evs = await events()
    expect(evs).toHaveLength(1)
    expect(evs[0]).toMatchObject({ status: 201, outcome: 'ok', detail: { n: 7 } })
  })

  it('a sync throw is recorded and rethrown synchronously', async () => {
    ACTIONS['POST test/[name]/stop'] = { action: 'test.stop', detail: ['n'] }
    const boom = new Error('boom')
    const handler = audited('POST test/[name]/stop', (_r: Request): Response => { addAuditDetail({ n: 1 }); throw boom })
    expect(() => handler(req('/test/abc/stop', admin))).toThrow(boom)
    const evs = await events()
    expect(evs).toHaveLength(1)
    expect(evs[0]).toMatchObject({ outcome: 'failed', detail: { n: 1 } })
    expect(evs[0]).not.toHaveProperty('status')
  })

  it('a sync handler of a route not audited is returned as it is', () => {
    const answer = new Response('x')
    expect(audited('GET test/unknown', (): Response => answer)(req('/test/unknown'))).toBe(answer)
  })

  it('only sees the request URL', async () => {
    ACTIONS['POST test/[name]/stop'] = { action: 'test.stop', only: (_s, url) => url.searchParams.get('k') === 'true' }
    const handler = audited('POST test/[name]/stop', ok)
    await handler(req('/test/abc/stop?k=true', admin))
    await handler(req('/test/abc/stop?k=1', admin))
    await handler(req('/test/abc/stop', admin))
    expect(await events()).toHaveLength(1)
  })

  it('without a context: channel api, ip from the address server.ts put on the request, never X-Real-Ip', async () => {
    ACTIONS['POST test/[name]/stop'] = { action: 'test.stop' }
    expect(auditContext()).toBeUndefined()
    await audited('POST test/[name]/stop', ok)(req('/test/abc/stop', { ...admin, 'x-p9m-client-ip': '198.51.100.4', 'x-real-ip': '6.6.6.6' }))
    await audited('POST test/[name]/stop', ok)(req('/test/abc/stop', { ...admin, 'x-real-ip': '6.6.6.6', 'x-forwarded-for': '6.6.6.6' }))
    const [ev, forged] = await events()
    expect(ev).toMatchObject({ channel: 'api', ip: '198.51.100.4' })
    expect(forged).not.toHaveProperty('ip')
  })

  it('no credentials and a 401: anonymous, denied', async () => {
    ACTIONS['POST test/[name]/stop'] = { action: 'test.stop' }
    await audited('POST test/[name]/stop', () => new Response('no', { status: 401 }))(req('/test/abc/stop'))
    const [ev] = await events()
    expect(ev.actor).toEqual({ sub: 'anonymous' })
    expect(ev).toMatchObject({ outcome: 'denied', status: 401 })
  })

  it('nobody identified: limited per address and action, the rest counted; an authenticated caller never is', async () => {
    ACTIONS['POST test/[name]/stop'] = { action: 'test.stop' }
    const h = audited('POST test/[name]/stop', (r: Request) => new Response('no', { status: r.headers.has('authorization') ? 200 : 401 }))
    for (let i = 0; i < 35; i++) await h(req('/test/abc/stop', { 'x-p9m-client-ip': '198.51.100.4' }))
    for (let i = 0; i < 35; i++) await h(req('/test/abc/stop', { ...admin, 'x-p9m-client-ip': '198.51.100.4' }))
    const evs = await events()
    expect(evs.filter(e => e.actor.sub === 'anonymous')).toHaveLength(30)
    expect(evs.filter(e => e.actor.sub === 'admin')).toHaveLength(35)
  })

  it('writes nothing for a route marked not audited, or one not in the table', async () => {
    ACTIONS['GET test/list'] = { audit: false, why: 'read only' }
    await audited('GET test/list', ok)(req('/test/list', admin))
    await audited('GET test/unknown', ok)(req('/test/unknown', admin))
    expect(await events()).toEqual([])
  })

  it('an async handler that throws: the same error, one failed event without status', async () => {
    ACTIONS['POST test/[name]/stop'] = { action: 'test.stop' }
    const boom = new Error('boom')
    await expect(audited('POST test/[name]/stop', async () => { throw boom })(req('/test/abc/stop', admin))).rejects.toBe(boom)
    const evs = await events()
    expect(evs).toHaveLength(1)
    expect(evs[0].outcome).toBe('failed')
    expect(evs[0]).not.toHaveProperty('status')
  })

  it('keeps only listed scalar detail, cut to 512 characters, on one line (Review Focus 3)', async () => {
    ACTIONS['POST test/[name]/stop'] = { action: 'test.stop', detail: ['reason', 'note', 'n'] }
    await audited('POST test/[name]/stop', () => {
      addAuditDetail({ reason: 'x'.repeat(5_000_000), note: 'a\nb', secret: 'S3CR3T', nested: { a: 1 }, n: 3 })
      return ok()
    })(req('/test/abc/stop', admin))
    const [ev] = await events()
    expect((ev.detail!.reason as string).length).toBe(513)
    expect((ev.detail!.reason as string).endsWith('…')).toBe(true)
    expect(ev.detail).toEqual({ reason: ev.detail!.reason, note: 'a\nb', n: 3 })
    const text = fileText()
    expect(text.split('\n').filter(Boolean)).toHaveLength(1)
    expect(text).not.toContain('S3CR3T')
  })

  it('never writes the Authorization header, a cookie or the body', async () => {
    ACTIONS['POST test/[name]/stop'] = { action: 'test.stop', detail: ['reason'] }
    await audited('POST test/[name]/stop', ok)(req('/test/abc/stop',
      { authorization: 'Bearer MARKER-TOKEN', cookie: 'MARKER-COOKIE' }, { body: 'MARKER-BODY' }))
    expect(await events()).toHaveLength(1)
    const text = fileText()
    for (const m of ['MARKER-TOKEN', 'MARKER-COOKIE', 'MARKER-BODY']) expect(text).not.toContain(m)
  })

  it('two overlapping calls keep their own detail', async () => {
    ACTIONS['POST test/[name]/stop'] = { action: 'test.stop', detail: ['who'] }
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const handler = audited('POST test/[name]/stop', async r => {
      const who = new URL(r.url).pathname.split('/')[2]
      addAuditDetail({ who })
      if (who === 'one') await gate
      return ok()
    })
    const first = handler(req('/test/one/stop', admin))
    await handler(req('/test/two/stop', admin))
    release()
    await first
    const evs = await events()
    expect(evs.map(e => [e.target, e.detail])).toEqual([[undefined, { who: 'two' }], [undefined, { who: 'one' }]])
  })

  it('a target only the handler knows', async () => {
    ACTIONS['POST test/[name]/stop'] = { action: 'test.stop', target: { kind: 'box', param: 'name' } }
    await audited('POST test/[name]/stop', () => { setAuditTarget({ kind: 'token', name: 't1' }); return ok() })(req('/test/abc/stop', admin))
    const [ev] = await events()
    expect(ev.target).toEqual({ kind: 'token', name: 't1' })
  })

  it('a sandbox target the handler sets gets its owner after the handler made it', async () => {
    const sandboxes = path.join(tmp, 'sandboxes')
    vi.stubEnv('SANDBOXES_DIR', sandboxes)
    ACTIONS['POST test/new'] = { action: 'test.create', target: { kind: 'sandbox' } }
    await audited('POST test/new', () => {
      const made = path.join(sandboxes, 'dan_example.com', 'dan-app')
      fs.mkdirSync(made, { recursive: true })
      fs.writeFileSync(path.join(made, 'docker-compose.yml'), 'labels:\n  p9m.owner: "dan@example.com"\n')
      setAuditTarget({ kind: 'sandbox', name: 'dan-app' })
      return ok()
    })(req('/test/new', admin))
    const [ev] = await events()
    expect(ev.target).toEqual({ kind: 'sandbox', name: 'dan-app', owner: 'dan@example.com' })
  })

  it('a path that does not match the route gives no target name', async () => {
    ACTIONS['POST test/[name]/stop'] = { action: 'test.stop', target: { kind: 'box', param: 'name' } }
    await audited('POST test/[name]/stop', ok)(req('/other/abc/stop', admin))
    await audited('POST test/[name]/stop', ok)(req('/test/abc/stop/more', admin))
    const evs = await events()
    expect(evs.map(e => e.target)).toEqual([undefined, undefined])
  })

  it('a percent-encoded path parameter is decoded', async () => {
    ACTIONS['POST test/[name]/stop'] = { action: 'test.stop', target: { kind: 'box', param: 'name' } }
    await audited('POST test/[name]/stop', ok)(req('/test/a%40b%20c/stop', admin))
    const [ev] = await events()
    expect(ev.target).toEqual({ kind: 'box', name: 'a@b c' })
  })

  it('an ip is cut to 512 characters', async () => {
    ACTIONS['POST test/[name]/stop'] = { action: 'test.stop' }
    await audited('POST test/[name]/stop', ok)(req('/test/abc/stop', { ...admin, 'x-p9m-client-ip': '1'.repeat(5000) }))
    const [ev] = await events()
    expect(ev.ip).toBe('1'.repeat(512) + '…')
  })

  it('an only predicate that throws: the response stands and the event is written', async () => {
    ACTIONS['POST test/[name]/stop'] = { action: 'test.stop', only: () => { throw new Error('bad table') } }
    const res = await audited('POST test/[name]/stop', ok)(req('/test/abc/stop', admin))
    expect(res.status).toBe(200)
    expect(await events()).toHaveLength(1)
  })

  it('only: no event when it says no', async () => {
    ACTIONS['POST test/[name]/stop'] = { action: 'test.stop', only: s => s === 403 }
    await audited('POST test/[name]/stop', ok)(req('/test/abc/stop', admin))
    expect(await events()).toEqual([])
  })

  it('a GET reads the sandbox owner only when its event is written (a poll costs no scan)', async () => {
    const sandboxes = path.join(tmp, 'sandboxes')
    vi.stubEnv('SANDBOXES_DIR', sandboxes)
    const box = path.join(sandboxes, 'alice_example.com', 'alice-app')
    fs.mkdirSync(box, { recursive: true })
    fs.writeFileSync(path.join(box, 'docker-compose.yml'), 'labels:\n  p9m.owner: "alice@example.com"\n')
    ACTIONS['GET test/[name]'] = { action: 'test.read', target: { kind: 'sandbox', param: 'name' }, only: (_s, url) => url.searchParams.has('k') }
    const handler = audited('GET test/[name]', ok)
    const scans = vi.spyOn(fs, 'readdirSync')
    await handler(new Request('http://p9m.test/test/alice-app', { headers: admin }))
    expect(scans).not.toHaveBeenCalled()
    await handler(new Request('http://p9m.test/test/alice-app?k=1', { headers: admin }))
    const [ev] = await events()
    expect(ev.target).toEqual({ kind: 'sandbox', name: 'alice-app', owner: 'alice@example.com' })
  })

  it('a sandbox target carries its owner, read before the handler deletes it and after it creates it', async () => {
    const sandboxes = path.join(tmp, 'sandboxes')
    vi.stubEnv('SANDBOXES_DIR', sandboxes)
    const box = path.join(sandboxes, 'alice_example.com', 'alice-app')
    fs.mkdirSync(box, { recursive: true })
    fs.writeFileSync(path.join(box, 'docker-compose.yml'), 'labels:\n  p9m.owner: "alice@example.com"\n')
    ACTIONS['POST test/[name]/stop'] = { action: 'test.delete', target: { kind: 'sandbox', param: 'name' } }
    await audited('POST test/[name]/stop', () => { fs.rmSync(box, { recursive: true }); return ok() })(req('/test/alice-app/stop', admin))
    const made = path.join(sandboxes, 'bob_example.com', 'bob-app')
    await audited('POST test/[name]/stop', () => {
      fs.mkdirSync(made, { recursive: true })
      fs.writeFileSync(path.join(made, 'docker-compose.yml'), 'labels:\n  p9m.owner: "bob@example.com"\n')
      return ok()
    })(req('/test/bob-app/stop', admin))
    const evs = await events()
    expect(evs.map(e => e.target)).toEqual([
      { kind: 'sandbox', name: 'alice-app', owner: 'alice@example.com' },
      { kind: 'sandbox', name: 'bob-app', owner: 'bob@example.com' },
    ])
  })
})

describe('cleanDetail', () => {
  it('keeps listed strings, numbers and booleans', () => {
    expect(cleanDetail({ a: 'x', b: 2, c: true, d: null, e: [1], f: 'no' }, ['a', 'b', 'c', 'd', 'e'])).toEqual({ a: 'x', b: 2, c: true })
  })
})

describe('sandboxOwner', () => {
  it('reads the owner, admin for the flat layout, undefined for none', () => {
    const sandboxes = path.join(tmp, 'sandboxes')
    vi.stubEnv('SANDBOXES_DIR', sandboxes)
    fs.mkdirSync(path.join(sandboxes, 'carol_example.com', 'carol-x'), { recursive: true })
    fs.writeFileSync(path.join(sandboxes, 'carol_example.com', 'carol-x', 'docker-compose.yml'), 'labels:\n  p9m.owner: "carol@example.com"\n')
    fs.mkdirSync(path.join(sandboxes, 'old'), { recursive: true })
    fs.writeFileSync(path.join(sandboxes, 'old', 'docker-compose.yml'), 'services: {}\n')
    expect(sandboxOwner('carol-x')).toBe('carol@example.com')
    expect(sandboxOwner('old')).toBe('admin')
    expect(sandboxOwner('nope')).toBeUndefined()
    expect(sandboxOwner('../etc')).toBeUndefined()
  })
})

describe('recordEvent', () => {
  const input = { action: 'test.x', outcome: 'ok' as const, channel: 'system' as const, actor: { sub: 'system' } }

  it('AUDIT_LOG=off: no file is created', async () => {
    setAuditWriterForTests(null)
    const off = path.join(tmp, 'off')
    vi.stubEnv('AUDIT_DIR', off)
    vi.stubEnv('AUDIT_LOG', 'OFF')
    expect(auditOn()).toBe(false)
    expect(auditDir()).toBe(off)
    ACTIONS['POST test/[name]/stop'] = { action: 'test.stop' }
    await audited('POST test/[name]/stop', ok)(req('/test/abc/stop', admin))
    expect(await recordEvent(input)).toBeNull()
    expect(fs.existsSync(off)).toBe(false)
  })

  it('an unwritable directory: null, one log line, a retry after 60 s with a gap event', async () => {
    setAuditWriterForTests(null)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-15T10:00:00Z'))
    const blocker = path.join(tmp, 'blocker')
    fs.writeFileSync(blocker, '')
    vi.stubEnv('AUDIT_DIR', path.join(blocker, 'audit'))
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await recordEvent(input)).toBeNull()
    expect(await recordEvent(input)).toBeNull()
    expect(err).toHaveBeenCalledTimes(1)
    expect(String(err.mock.calls[0][0])).toMatch(/^\[audit\] cannot open the log: /)
    const good = path.join(tmp, 'good')
    vi.stubEnv('AUDIT_DIR', good)
    vi.setSystemTime(new Date('2026-12-15T10:00:30Z'))
    expect(await recordEvent(input)).toBeNull()                       // no retry yet
    vi.setSystemTime(new Date('2026-12-15T10:01:01Z'))
    const ev = await recordEvent(input)
    expect(ev).toMatchObject({ action: 'test.x', seq: 2 })
    const first = JSON.parse(fs.readFileSync(path.join(good, '2026-12.jsonl'), 'utf8').split('\n')[0])
    expect(first).toMatchObject({ action: 'audit.gap', seq: 1, detail: { from: '2026-12-15T10:00:00.000Z', to: '2026-12-15T10:00:30.000Z', lost: 3 } })
    expect(err).toHaveBeenCalledTimes(1)
  })
})

it('a certificate and an invitation for the apps of one sandbox say so', () => {
  const said = { name: 'customer', sandbox: 'p9m-shop', expires_at: '2027-12-27' }
  for (const r of ['POST certificates', 'POST certificates/invitations', 'POST invite']) {
    const a = ACTIONS[r]
    expect(cleanDetail(said, 'detail' in a ? a.detail ?? [] : []), r).toEqual(said)
  }
})
