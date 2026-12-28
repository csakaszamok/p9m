import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import net from 'node:net'
import { LoginDownError } from '../../../services/login/client'
import type { InvitesApi } from '../../../services/login/invites'
import { watchInvitations } from '../../../services/invite/main'
import { projectTar } from '../../../services/invite/project'
import { createDoor, sameOne, type Door, type Limits } from '../../../services/invite/server'

const CODE = 'c'.repeat(43)
const LOOK = { owner: 'ann@x.test', name: 'phone', sandbox: null, program: false, expires_at: '2027-01-01T00:00:00.000Z', opens: 'https://sbx.x.test' }
const GIVEN = { owner: 'ann@x.test', name: 'phone', sandbox: null, program: false, file: 'AAAA', password: 'pw-pw', pem: 'PEM', opens: 'https://sbx.x.test' }

let said: string[] = []
beforeEach(() => {
  said = []
  for (const m of ['log', 'error'] as const) vi.spyOn(console, m).mockImplementation((...a) => { said.push(a.join(' ')) })
})
let doors: Door[] = []
afterEach(async () => { for (const d of doors) await d.set(false); doors = []; vi.restoreAllMocks() })

const fake = (answer: (op: string, args: any) => unknown = op => op === 'look' ? LOOK : op === 'use' ? GIVEN : true) => {
  const calls: Array<[string, unknown]> = []
  return { calls, call: (async (op: string, args: unknown) => { calls.push([op, args]); return answer(op, args) }) as InvitesApi['call'] }
}
async function opened(invites: InvitesApi, limits?: Partial<Limits>, now?: () => number): Promise<Door> {
  const d = createDoor({ invites, port: 0, host: '127.0.0.1', limits, now })
  doors.push(d)
  await d.set(true)
  return d
}
/** Everything that comes back on one connection, until its end. '' : ended without a word */
function raw(d: Door, ...parts: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = ''
    const s = net.connect(d.port()!, '127.0.0.1', async () => {
      for (const p of parts) { s.write(p); if (parts.length > 1) await new Promise(r => setTimeout(r, 15)) }
    })
    s.setEncoding('utf8').on('data', c => { text += c }).once('close', () => resolve(text)).on('error', e => { if ((e as NodeJS.ErrnoException).code === 'ECONNREFUSED') reject(e) })
  })
}
const from = (ip: string) => `PROXY TCP${ip.includes(':') ? 6 : 4} ${ip} ${ip.includes(':') ? '::1' : '172.20.0.2'} 40000 8443\r\n`
const request = (method: string, url: string, body = '', headers = 'Content-Type: application/json\r\n') =>
  `${method} ${url} HTTP/1.1\r\nHost: invite.x.test\r\n${headers}${body ? `Content-Length: ${Buffer.byteLength(body)}\r\n` : ''}\r\n${body}`
async function ask(d: Door, method: string, url: string, body?: unknown, ip = '203.0.113.9') {
  const text = await raw(d, from(ip) + request(method, url, body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body)))
  const [head, ...rest] = text.split('\r\n\r\n')
  return { status: Number(/^HTTP\/1\.1 (\d+)/.exec(head)?.[1] ?? 0), head: head.toLowerCase(), body: rest.join('\r\n\r\n') }
}

describe('what a device without a certificate reaches', () => {
  it('the page and its files, which its browser may keep for an hour', async () => {
    const d = await opened(fake())
    const page = await ask(d, 'GET', '/invite')
    expect(page.status).toBe(200)
    expect(page.body).toContain('data-invite-get')
    for (const h of ['cache-control: private, max-age=3600', 'connection: close', 'x-content-type-options: nosniff', 'x-frame-options: deny', 'referrer-policy: no-referrer', "content-security-policy: script-src 'self'"]) expect(page.head).toContain(h)
    // All that the page asks for is here
    const files = [...page.body.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map(m => m[1])
    expect(files.length).toBeGreaterThan(3)
    for (const f of files) expect((await ask(d, 'GET', f)).status, f).toBe(200)
    expect(await ask(d, 'HEAD', '/invite')).toMatchObject({ status: 200, body: '' })
  })
  it("a project's folder, to the command alone, as a tar without a trace in a cache", async () => {
    const PROJECT = { sandbox: 'p9m-shop', short: 'shop', name: 'project 2027-01-15', url: 'https://sbx.x.test', registry: 'registry.x.test', docker: 'shop-docker-tcp.x.test:443', token: 'p9m_secret', pem: 'PEM\n' }
    const invites = fake(op => op === 'project' ? PROJECT : null), d = await opened(invites)
    const post = (body: string) => raw(d, from('2001:db8::7') + request('POST', '/project', body, 'Content-Type: application/x-www-form-urlencoded\r\n'))
    const text = await post(`code=${CODE}`), tar = text.slice(text.indexOf('\r\n\r\n') + 4)
    expect(text).toMatch(/^HTTP\/1\.1 200 /)
    for (const h of ['content-type: application/x-tar', 'cache-control: no-store']) expect(text.toLowerCase()).toContain(h)
    expect([...tar.matchAll(/(\.p9m\/[\w./]+)\0+(\d{7})\0/g)].map(m => [m[1], m[2]])).toEqual([['.p9m/.gitignore', '0000644'], ['.p9m/p9m.env', '0000600'], ['.p9m/client.pem', '0000600'], ['.p9m/README.md', '0000644']])
    expect(tar).toContain('P9M_URL=https://sbx.x.test\nP9M_TOKEN=p9m_secret\nP9M_SANDBOX=p9m-shop\nP9M_DOCKER_HOST=tcp://shop-docker-tcp.x.test:443\nP9M_REGISTRY=registry.x.test\n')
    // The one file is all that its Docker takes too
    expect(tar).not.toContain('docker/')
    expect(tar).toContain('docker context create p9m-shop --docker "host=tcp://shop-docker-tcp.x.test:443,cert=$PWD/.p9m/client.pem,key=$PWD/.p9m/client.pem"')
    expect(tar).toContain('cert=$PWD\\.p9m\\client.pem,key=$PWD\\.p9m\\client.pem"')
    expect(invites.calls).toEqual([['project', { code: CODE, address: '2001:db8::7' }]])
    // No code, or none that could be one, is not even asked about
    for (const body of ['', 'code=', 'code=x', JSON.stringify({ code: CODE })]) expect(await post(body), body).toMatch(/^HTTP\/1\.1 410 [^]*Get a new one/)
    expect((await ask(d, 'GET', `/project?code=${CODE}`)).status).toBe(404)
    expect(invites.calls).toHaveLength(1)
    // One that runs no Docker
    expect(projectTar({ ...PROJECT, docker: null }).toString()).not.toMatch(/docker context|P9M_DOCKER_HOST/)
  })
  it('a command that is over, and a user with as many certificates as one may have', async () => {
    const post = async (answer: unknown) => raw(await opened(fake(() => answer)), from('203.0.113.9') + request('POST', '/project', `code=${CODE}`, 'Content-Type: application/x-www-form-urlencoded\r\n'))
    expect(await post(null)).toMatch(/^HTTP\/1\.1 410 /)
    expect(await post({ error: 'full', status: 409 })).toMatch(/^HTTP\/1\.1 409 [^]*Revoke one[^]*new command/)
  })
  it('the link: looked at, and used for the address Traefik names', async () => {
    const invites = fake(), d = await opened(invites)
    const look = await ask(d, 'POST', '/invite/look', { code: CODE })
    expect([look.status, JSON.parse(look.body)]).toEqual([200, LOOK])
    const use = await ask(d, 'POST', '/invite', { code: CODE }, '2001:db8::7')
    expect([use.status, JSON.parse(use.body)]).toEqual([201, GIVEN])
    for (const r of [look, use]) expect(r.head).toContain('cache-control: no-store')
    expect(invites.calls).toEqual([['look', { code: CODE }], ['use', { code: CODE, address: '2001:db8::7' }]])
  })
  it('nothing else', async () => {
    const invites = fake(), d = await opened(invites)
    for (const [m, p] of [['GET', '/'], ['GET', '/login'], ['GET', '/me'], ['GET', '/sandboxes'], ['GET', '/assets/app.js'], ['GET', '/assets/../server.ts'], ['GET', '/invite/look'], ['GET', '/__proto__'], ['GET', '/invite/'],
      ['POST', '/login'], ['POST', '/invite/look/'], ['PUT', '/invite'], ['DELETE', '/invite'], ['OPTIONS', '/invite'], ['GET', 'http://p9m.x.test/login']]) {
      expect((await ask(d, m, p, m === 'GET' ? undefined : { code: CODE })).status, `${m} ${p}`).toBe(404)
    }
    expect(invites.calls).toEqual([])
  })
  it('a code that is none, or is over: 410, and none is in the log', async () => {
    const invites = fake(() => null), d = await opened(invites)
    for (const body of ['', 'null', '[]', '{', '{}', { code: 1 }, { code: 'short' }, { code: `${CODE}x` }, { code: CODE, pad: 'x'.repeat(2000) }]) expect((await ask(d, 'POST', '/invite', body)).status, JSON.stringify(body)).toBe(410)
    expect(invites.calls).toEqual([])
    for (const p of ['/invite', '/invite/look']) expect(await ask(d, 'POST', p, { code: CODE })).toMatchObject({ status: 410, body: expect.stringContaining('This link does not work') })
    expect(said.join('\n')).toContain('203.0.113.9')
    expect(said.join('\n')).not.toContain(CODE)
  })
  it("what p9m-login refuses, and p9m-login away", async () => {
    let answer: () => unknown = () => ({ error: 'You have 20 certificates', status: 409 })
    const d = await opened(fake(() => answer()))
    expect(await ask(d, 'POST', '/invite', { code: CODE })).toMatchObject({ status: 409, body: expect.stringContaining('as many certificates') })
    answer = () => { throw new LoginDownError() }
    expect(await ask(d, 'POST', '/invite', { code: CODE })).toMatchObject({ status: 503, body: expect.stringContaining('Try again') })
  })
  it('no form of another site: JSON alone', async () => {
    const invites = fake(), d = await opened(invites)
    const text = await raw(d, from('203.0.113.9') + request('POST', '/invite', JSON.stringify({ code: CODE }), 'Content-Type: text/plain\r\n'))
    expect(text).toMatch(/^HTTP\/1\.1 415/)
    expect(invites.calls).toEqual([])
  })
})

describe('who is at the other end', () => {
  it('without the line of Traefik there is no answer', async () => {
    const invites = fake(), d = await opened(invites, { requestMs: 300 })
    for (const line of ['', 'PROXY UNKNOWN\r\n', 'PROXY TCP4 x 1.1.1.1 1 1\r\n', 'PROXY TCP4 1.1.1.1\r\n', `PROXY TCP4 ${'1'.repeat(200)}`, '\r\n']) expect(await raw(d, line + request('GET', '/invite')), JSON.stringify(line)).toBe('')
    expect(await raw(d, 'PROXY TCP4 1.1')).toBe('')
    expect(invites.calls).toEqual([])
  })
  it('the line in pieces, and with the request behind it', async () => {
    const d = await opened(fake())
    const all = from('203.0.113.9') + request('GET', '/invite')
    expect(await raw(d, all.slice(0, 9), all.slice(9, 47), all.slice(47))).toMatch(/^HTTP\/1\.1 200/)
    // Cut between the two bytes of its end
    const end = from('203.0.113.9').length - 1
    expect(await raw(d, all.slice(0, end), all.slice(end))).toMatch(/^HTTP\/1\.1 200/)
  })
  it('a header of the visitor says nothing about who it is', async () => {
    const invites = fake(), d = await opened(invites)
    await raw(d, from('::ffff:203.0.113.9') + request('POST', '/invite', JSON.stringify({ code: CODE }), 'Content-Type: application/json\r\nX-Forwarded-For: 1.2.3.4\r\nX-Real-Ip: 1.2.3.4\r\n'))
    expect(invites.calls).toEqual([['use', { code: CODE, address: '203.0.113.9' }]])
  })
  it('a /64 is one', () => {
    expect(new Set(['2001:db8:1:2::7', '2001:DB8:1:2:ffff:0:1:2', '2001:0db8:0001:0002::'].map(sameOne))).toEqual(new Set(['2001:db8:1:2']))
    expect(sameOne('2001:db8:1:3::7')).not.toBe(sameOne('2001:db8:1:2::7'))
    expect([sameOne('::1'), sameOne('fe80::1'), sameOne('203.0.113.9')]).toEqual(['0:0:0:0', 'fe80:0:0:0', '203.0.113.9'])
  })
})

describe('its limits', () => {
  it('requests of one address in a minute; another one is not in its way', async () => {
    let t = 0
    const invites = fake(), d = await opened(invites, { perMinute: 2 }, () => t)
    const status = async (ip: string) => (await ask(d, 'POST', '/invite/look', { code: CODE }, ip)).status
    expect([await status('2001:db8::1'), await status('2001:db8::2'), await status('2001:db8::3'), await status('203.0.113.9')]).toEqual([200, 200, 429, 200])
    t = 60_000
    expect(await status('2001:db8::3')).toBe(200)
    expect(invites.calls).toHaveLength(4)
  })
  it('one request on a connection', async () => {
    const invites = fake(), d = await opened(invites), one = request('POST', '/invite/look', JSON.stringify({ code: CODE }))
    const text = await raw(d, from('203.0.113.9') + one + one)
    expect(text.match(/HTTP\/1\.1 200/g)).toHaveLength(1)
    expect(invites.calls).toHaveLength(1)
  })
  it('connections: of one address, of all, and how long one may take to ask', async () => {
    const d = await opened(fake(), { perAddress: 2, connections: 3, requestMs: 400 })
    const slow = [raw(d, from('203.0.113.9')), raw(d, `${from('203.0.113.9')}GET /inv`)]
    await new Promise(r => setTimeout(r, 60))
    expect(await raw(d, from('203.0.113.9') + request('GET', '/invite'))).toBe('')
    expect(await raw(d, from('203.0.113.10') + request('GET', '/invite'))).toMatch(/^HTTP\/1\.1 200/)
    slow.push(raw(d, ''))
    await new Promise(r => setTimeout(r, 60))
    // Full: the first of the slow ones makes room
    expect(await raw(d, from('203.0.113.10') + request('GET', '/invite'))).toMatch(/^HTTP\/1\.1 200/)
    expect(await raw(d, from('203.0.113.9') + request('GET', '/invite'))).toMatch(/^HTTP\/1\.1 200/)
    expect(await Promise.all(slow)).toEqual(['', '', ''])
    expect(await raw(d, from('203.0.113.9') + request('GET', '/invite'))).toMatch(/^HTTP\/1\.1 200/)
  })
})

describe('when it listens', () => {
  it('not before, and not after; an answer under way gets there', async () => {
    let answer!: (v: unknown) => void
    const invites = fake(op => op === 'use' ? new Promise(r => { answer = r }) : LOOK)
    const d = createDoor({ invites, port: 0, host: '127.0.0.1' })
    expect(d.port()).toBeNull()
    await d.set(true)
    const port = d.port()!
    await d.set(true)
    expect(d.port()).toBe(port)
    const use = ask(d, 'POST', '/invite', { code: CODE }), idle = raw(d, from('203.0.113.9'))
    await vi.waitFor(() => expect(invites.calls).toHaveLength(1))
    await d.set(false)
    expect([d.port(), await idle]).toEqual([null, ''])
    await expect(new Promise((resolve, reject) => { net.connect(port, '127.0.0.1', () => resolve('open')).once('error', reject) })).rejects.toThrow(/ECONNREFUSED/)
    answer(GIVEN)
    expect((await use).status).toBe(201)
  })
  it('as p9m-login says, asked again and again; without an answer it does not', async () => {
    let open: boolean | Error = false, asked = 0
    const set: boolean[] = []
    const watch = watchInvitations({ everyMs: 5, invites: fake(() => { asked++; if (open instanceof Error) throw open; return open }), door: { set: async to => { if (set.at(-1) !== to) set.push(to) }, port: () => null } })
    const becomes = (...to: boolean[]) => vi.waitFor(() => expect(set).toEqual(to))
    await becomes(false)
    open = true; await becomes(false, true)
    // Once without an answer is nothing yet: it may be busy
    asked = 0
    open = new LoginDownError(); await becomes(false, true, false)
    expect(asked).toBeGreaterThanOrEqual(3)
    open = true; await becomes(false, true, false, true)
    watch.stop()
    open = false
    await new Promise(r => setTimeout(r, 40))
    expect(set).toHaveLength(4)
    expect(said.filter(l => l.includes('does not answer'))).toHaveLength(1)
  })
})
