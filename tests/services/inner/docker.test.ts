import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest'
import { X509Certificate } from 'node:crypto'
import fs from 'node:fs'
import type { ServerResponse } from 'node:http'
import net, { type AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type { Duplex, Readable } from 'node:stream'
import tls from 'node:tls'
import { createCarry, InnerError, PER_SANDBOX } from '../../../services/inner/carry'
import * as inner from '../../../services/inner/docker'
import { dropPool, setDial } from '../../../services/inner/docker'
import { hold, inTurn } from '../../../services/inner/gate'
import { largest } from '../../../services/inner/ledger'
import { ANSWER_MAX, ERROR_MAX } from '../../../services/inner/limits'
import { rotateDockerKeys } from '../../../services/executor/dockerKeys'
import { forgetSandboxDir } from '../../../services/sandboxPaths'
import { generateCertBundle, type CertBundle } from '../../../services/tls'
import { fakeCarrier, fakeDocker, type FakeDocker } from '../../helpers/fakeInnerDocker'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'inner-docker-'))
vi.stubEnv('SANDBOXES_DIR', root)
vi.stubEnv('HOST_ADDRESS', '127.0.0.1')

let A: CertBundle, B: CertBundle
const at = new Map<string, number>()
const opened: FakeDocker[] = []
let carrier: ReturnType<typeof fakeCarrier>, carry: ReturnType<typeof createCarry>
const names = new Set<string>()

/** A sandbox's folder with its client keys, and where its Docker listens */
function sandbox(name: string, keys: CertBundle, port: number, docker = true): void {
  const dir = path.join(root, 'admin', name)
  fs.mkdirSync(path.join(dir, 'certs/client'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'certs/server'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), `services:\n  sandbox:\n    labels:\n      p9m.owner: "admin"\n      p9m.docker: "${docker}"\n      p9m.apps: "${docker ? 'labels' : 'declared'}"\n`)
  for (const [f, v] of [['ca.pem', keys.caCert], ['cert.pem', keys.clientCert], ['key.pem', keys.clientKey]]) fs.writeFileSync(path.join(dir, 'certs/client', f), v)
  at.set(name, port)
  names.add(name)
}

/** With the keys as they are in its folder now, as the executor sends them */
const ask = (name: string) => {
  const read = (f: string) => fs.readFileSync(path.join(root, 'admin', name, 'certs/client', f), 'utf8')
  return { name, owner: 'admin', keys: { ca: read('ca.pem'), cert: read('cert.pem'), key: read('key.pem') } }
}
const innerDocker = (name: string, o?: { maxBytes?: number }) => inner.innerDocker(ask(name), o)
const innerStream = (name: string) => inner.innerStream(ask(name))

const CHUNK = Buffer.alloc(64 * 1024, 'x')
let sent = 0
/** The body of the 500 at /containers/odd/ */
let odd = ''
const flood = (res: ServerResponse) => {
  sent = 0
  const more = () => { while (!res.destroyed && res.write(CHUNK)) sent += CHUNK.length }
  res.on('drain', more); more()
}
async function docker(name: string, keys = A): Promise<FakeDocker> {
  const d = await fakeDocker(keys, (req, res) => {
    const p = req.url!.split('?')[0]
    if (p === '/containers/json') return void res.end('[{"Id":"abc"}]')
    if (p === '/volumes') return flood(res)
    if (p === '/info') { res.write('{'); const t = setInterval(() => res.write(' '), 5); return void res.on('close', () => clearInterval(t)) }
    if (p === '/version') { res.write('{"a":'); return void setTimeout(() => res.destroy(), 20) }
    if (p === '/containers/quiet/json') return
    if (p === '/containers/no/json') { res.statusCode = 404; return void res.end('{"message":"No such container: no"}') }
    if (p === '/containers/bad/json' || p === '/containers/bad/logs') { res.statusCode = 500; return flood(res) }
    if (p === '/containers/away/json') { res.writeHead(302, { location: 'nowhere:x' }); return void res.end('{"message":"over there"}') }
    if (p === '/containers/up/json') return void req.socket.end('HTTP/1.1 101 X\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n')
    if (p === '/containers/ok/logs') return void res.write('first\n')
    if (p === '/containers/quiet/logs') return
    if (p === '/containers/much/logs') return void res.write(Buffer.alloc(150_000, 'x'))
    if (p === '/containers/shapes/json') return void res.end(`[${'{"a":0},'.repeat(100_000)}{}]`)
    if (p.startsWith('/containers/odd/')) { res.statusCode = 500; return void res.end(odd) }
    if (p === '/exec/x/json') return void req.socket.destroy()
    res.statusCode = 204; res.end()
  })
  opened.push(d)
  sandbox(name, keys, d.port)
  return d
}
/** A port that takes a connection and says nothing */
async function mute(): Promise<number> {
  const s = net.createServer(c => { c.on('error', () => {}); c.resume() })
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r))
  s.unref()
  return (s.address() as AddressInfo).port
}
/** A sandbox's Docker that says what it likes at each question */
async function raw(name: string, say: (s: tls.TLSSocket) => void): Promise<Set<net.Socket>> {
  const open = new Set<net.Socket>()
  const s = tls.createServer({ ca: A.caCert, cert: A.serverCert, key: A.serverKey, requestCert: true }, c => { c.on('error', () => {}); c.on('data', () => say(c)) })
  s.on('connection', (c: net.Socket) => { open.add(c); c.once('close', () => open.delete(c)) })
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r))
  s.unref()
  sandbox(name, A, (s.address() as AddressInfo).port)
  return open
}
const error = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as InnerError & { statusCode?: number; cause?: unknown })
const why = async (p: Promise<unknown>) => (await error(p))?.why
/** Every place of the sandbox is free: that many connections can be made again */
async function allFree(name: string): Promise<void> {
  await expect.poll(() => carrier.raw.size).toBe(0)
  const all = await Promise.all(Array.from({ length: PER_SANDBOX }, () => carry.dial(name)))
  for (const s of all) s.destroy()
  await expect.poll(() => carrier.raw.size).toBe(0)
}

let goesOn: ReturnType<typeof setInterval> | undefined
/** setTimeout is the test's to move on. Not for the gate (gate.ts): a sandbox that is behind there, as on a busy machine
 * its handshake alone can put it, waits by a clock that is real, and is woken by setTimeout. Any piece of work has the gate look again */
const testClock = () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  goesOn ??= setInterval(lookAgain, 10)
}
/** Not expect.poll nor vi.waitFor: with a faked clock each look of theirs moves it on by 50 ms */
const until = (what: string, so: () => boolean) => new Promise<void>((r, no) => {
  const from = performance.now(), t = setInterval(() => {
    const late = performance.now() - from > 15_000
    if (!so() && !late) return
    clearInterval(t)
    if (so()) r(); else no(new Error(`not within 15 s: ${what}`))
  }, 5)
})
const lookAgain = () => inTurn({ name: 'nobody', owner: 'nobody' }, () => {})
const realClock = () => {
  if (!goesOn) return
  clearInterval(goesOn)
  goesOn = undefined
  vi.useRealTimers()
  lookAgain()
}

const unhandled: unknown[] = []
const note = (e: unknown) => { unhandled.push(e) }
beforeAll(() => {
  A = generateCertBundle('127.0.0.1', 'p9m-a')
  B = generateCertBundle('127.0.0.1', 'p9m-b')
  process.on('uncaughtException', note)
  process.on('unhandledRejection', note)
}, 60_000)
afterAll(() => {
  process.off('uncaughtException', note)
  process.off('unhandledRejection', note)
  fs.rmSync(root, { recursive: true, force: true })
})
beforeEach(() => {
  carry = createCarry()
  setDial(carry.dial)
  carrier = fakeCarrier(carry, at)
})
afterEach(() => {
  realClock() // a test that ran out of time leaves its own
  for (const n of names) { dropPool(n); forgetSandboxDir(n) }
  for (const d of opened.splice(0)) d.close()
  names.clear(); at.clear()
  fs.rmSync(path.join(root, 'admin'), { recursive: true, force: true })
  expect(unhandled.splice(0)).toEqual([])
})

describe("the reader's client of a sandbox's Docker", { timeout: 20_000 }, () => {
  it('lists containers over a carried connection; two questions in a row use one handshake', async () => {
    const d = await docker('p9m-a')
    expect(await innerDocker('p9m-a').listContainers()).toEqual([{ Id: 'abc' }])
    expect(await innerDocker('p9m-a').listContainers({ all: true })).toEqual([{ Id: 'abc' }])
    expect(d.requests).toEqual(['GET /containers/json', 'GET /containers/json?all=true'])
    expect([d.handshakes, carrier.asked]).toEqual([1, ['p9m-a']])
  })

  it('an error is as docker-modem gives it, and keeps the connection', async () => {
    const d = await docker('p9m-a')
    const c = innerDocker('p9m-a')
    await expect(c.getContainer('no').inspect()).rejects.toMatchObject({ statusCode: 404, reason: 'no such container', message: expect.stringContaining('No such container: no') as string })
    await expect(c.getContainer('x').start()).resolves.toBeDefined()
    expect(d.handshakes).toBe(1)
  })

  it('at most 4 connections are kept', async () => {
    const d = await docker('p9m-a')
    await Promise.all(Array.from({ length: 10 }, () => innerDocker('p9m-a').listContainers()))
    expect(d.handshakes).toBe(10)
    await expect.poll(() => d.open.size).toBe(4)
  })

  it('joined to another sandbox: why "tls", and that sandbox saw no request', async () => {
    const b = await docker('p9m-b', B)
    sandbox('p9m-a', A, b.port)
    expect(await why(innerDocker('p9m-a').listContainers())).toBe('tls')
    expect(await why(innerStream('p9m-a').listContainers())).toBe('tls')
    expect(b.requests).toEqual([])
    await allFree('p9m-a')
  })

  it("a certificate of the right CA without the sandbox's name is refused", async () => {
    const d = await docker('p9m-c')
    expect(await why(innerDocker('p9m-c').listContainers())).toBe('tls')
    expect(d.requests).toEqual([])
  })

  it('accepts and says nothing: "timeout" after 5 s; ten such sandboxes do not hold up an eleventh', async () => {
    const port = await mute()
    const ten = Array.from({ length: 10 }, (_, i) => `p9m-m${i}`)
    for (const n of ten) sandbox(n, A, port)
    await docker('p9m-a')
    const from = Date.now()
    const all = Promise.all(ten.map(n => why(innerDocker(n).listContainers())))
    expect(await innerDocker('p9m-a').listContainers()).toEqual([{ Id: 'abc' }])
    expect(Date.now() - from).toBeLessThan(2000)
    expect(await all).toEqual(ten.map(() => 'timeout'))
    expect(Date.now() - from).toBeGreaterThan(4500)
    expect(Date.now() - from).toBeLessThan(7000)
    dropPool('p9m-a')
    await expect.poll(() => carrier.raw.size).toBe(0)
  })

  it('the dial and the handshake have 5 s together', async () => {
    sandbox('p9m-a', A, await mute())
    setDial(async (...a) => { await new Promise(r => setTimeout(r, 3000)); return carry.dial(...a) })
    const from = Date.now()
    expect(await why(innerDocker('p9m-a').listContainers())).toBe('timeout')
    expect(Date.now() - from).toBeLessThan(6500)
  })

  it('a handshake, then nothing: "timeout" after 5 s, and none of the kept connections is used again', async () => {
    const d = await docker('p9m-a')
    const c = innerDocker('p9m-a')
    await Promise.all([c.listContainers(), c.listContainers()])
    expect(await why(c.getContainer('quiet').inspect())).toBe('timeout')
    await expect.poll(() => d.open.size).toBe(0)
    expect(await c.listContainers()).toEqual([{ Id: 'abc' }])
  })

  it('answers without end: "too long" at its limit, and the connection is gone', async () => {
    const d = await docker('p9m-a')
    expect(await why(innerDocker('p9m-a').listVolumes())).toBe('too long')
    await expect.poll(() => d.open.size).toBe(0)
    expect(sent).toBeLessThan(ANSWER_MAX + 16 * 1024 * 1024)
    await allFree('p9m-a')
  })

  it('an answer of too many small parts: "too long", before any of it is parsed', async () => {
    await docker('p9m-a')
    const parse = vi.spyOn(JSON, 'parse')
    expect(await why(innerDocker('p9m-a').getContainer('shapes').inspect())).toBe('too long')
    expect(parse.mock.calls.filter(([t]) => String(t).length > 10_000)).toEqual([])
    parse.mockRestore()
  })
  it('what waits of a connection that is gone stays entered until it is given on or let go', async () => {
    await docker('p9m-a')
    const s = innerStream('p9m-a')
    const logs = await Promise.all(Array.from({ length: 100 }, async () => {
      const log = await s.getContainer('much').logs({ follow: true, stdout: true }) as unknown as Readable
      log.on('error', () => {})
      hold(log, true)
      return log
    }))
    await expect.poll(() => largest()?.size ?? 0).toBeGreaterThan(100 * 128 * 1024)
    for (const c of carrier.raw) c.destroy()
    await expect.poll(() => carrier.raw.size).toBe(0)
    expect(largest()?.size ?? 0).toBeGreaterThan(100 * 90 * 1024)
    for (const log of logs) log.destroy()
    await expect.poll(() => largest()).toBeNull()
  })

  it.each([['no body', ''], ['an empty message', '{"message":""}'], ['spaces', ' \n'], ['no text at all', '{"a":1}']])('an error without a text says so in plain words: %s', async (_what, body) => {
    odd = body
    await docker('p9m-a')
    const err = await error(innerDocker('p9m-a').getContainer('odd').inspect())
    expect(err).toMatchObject({ statusCode: 500, message: expect.stringContaining('it gave no reason') as string })
  })
  it("an error's text without end is cut, also a stream's and a shell's", async () => {
    const d = await docker('p9m-a')
    const s = innerStream('p9m-a')
    for (const ask of [() => innerDocker('p9m-a').getContainer('bad').inspect(), () => s.getContainer('bad').logs({ follow: true, stdout: true }), () => s.getExec('bad').start({ hijack: true, stdin: true })]) {
      const err = await error(ask())
      expect(err?.statusCode).toBe(500)
      expect(err!.message.length).toBeLessThan(ERROR_MAX + 200)
    }
    await expect.poll(() => d.open.size).toBe(0)
  })

  it('answers a byte a second: "too slow" at 30 s', async () => {
    const d = await docker('p9m-a')
    testClock()
    try {
      const asked = why(innerDocker('p9m-a').info())
      let end: unknown = null
      void asked.then(w => { end = w })
      await until('it is asked', () => d.requests.length > 0)
      // The bytes come in real time, some for each second of the test's clock
      const second = async () => { await vi.advanceTimersByTimeAsync(1_000); await new Promise(r => { const t = setInterval(() => { clearInterval(t); r(null) }, 30) }) }
      for (let i = 0; i < 29; i++) await second()
      expect(end).toBeNull()
      await second()
      expect(await asked).toBe('too slow')
    } finally { realClock() }
    await expect.poll(() => d.open.size).toBe(0)
  })

  it('new keys: a kept connection of the old ones is not used, also when "drop" was lost', async () => {
    const d = await docker('p9m-a')
    await innerDocker('p9m-a').listContainers()
    // No reader is told of it here
    await rotateDockerKeys('p9m-a', false)
    const read = (f: string) => fs.readFileSync(path.join(root, 'admin/p9m-a/certs', f), 'utf8')
    d.rekey({ caCert: read('server/ca.pem'), serverCert: read('server/cert.pem'), serverKey: read('server/key.pem') } as CertBundle)
    expect(await innerDocker('p9m-a').listContainers()).toEqual([{ Id: 'abc' }])
    const print = (pem: string) => new X509Certificate(pem).fingerprint256
    expect(d.clients).toEqual([print(A.clientCert), print(read('client/cert.pem'))])
    expect(d.clients[0]).not.toBe(d.clients[1])
    await expect.poll(() => d.open.size).toBe(1)
  })

  it('a kept connection that went away: a read is asked again on a new one, anything else is not', async () => {
    const d = await docker('p9m-a')
    const c = innerDocker('p9m-a')
    // The far end goes at the moment of the question: the pool cannot know yet
    const cut = () => { for (const s of carrier.raw) s.resetAndDestroy() }
    await c.listContainers()
    const again = c.getExec('x').inspect() // that sandbox closes at this question, each time
    expect(await why(again)).toBe('refused')
    expect(d.requests.filter(r => r.includes('/exec/x/'))).toHaveLength(2)
    await c.listContainers()
    const before = d.requests.length
    const started = c.getContainer('x').start()
    process.nextTick(cut)
    expect(await why(started)).toBe('refused')
    expect(d.requests.slice(before).filter(r => r.startsWith('POST')).length).toBeLessThan(2)
    // Idle ones that end are nobody's error, and are not used
    await c.listContainers()
    for (const s of d.open) s.destroy()
    await expect.poll(() => carrier.raw.size).toBe(0)
    expect(await c.listContainers()).toEqual([{ Id: 'abc' }])
  })

  it('on a new connection that breaks nothing is asked twice', async () => {
    const d = await docker('p9m-a')
    expect(await why(innerDocker('p9m-a').getExec('x').inspect())).toBe('refused')
    expect(d.requests).toHaveLength(1)
    expect(await why(innerDocker('p9m-a').version())).toBe('refused')
  })

  it.each([
    ['a header that is none', 'HTTP/1.1 200 OK\r\nBad Header\r\n\r\n'],
    ['headers past the limit', `HTTP/1.1 200 OK\r\nX-Long: ${'x'.repeat(100 * 1024)}\r\n\r\n[]`],
  ])('%s: refused, its connection is gone, and the next sandbox is answered', async (_what, bytes) => {
    let gone = 0
    const s = tls.createServer({ ca: A.caCert, cert: A.serverCert, key: A.serverKey, requestCert: true, rejectUnauthorized: true }, c => {
      c.on('error', () => {})
      c.once('close', () => { gone++ })
      // It does not end it: whoever asked has to
      c.once('data', () => { c.write(bytes) })
    })
    await new Promise<void>(r => s.listen(0, '127.0.0.1', r))
    s.unref()
    sandbox('p9m-a', A, (s.address() as AddressInfo).port)
    await docker('p9m-b', B)
    expect(await why(innerDocker('p9m-a').listContainers())).toBe('refused')
    await expect.poll(() => gone).toBeGreaterThan(0)
    expect(await innerDocker('p9m-b').listContainers()).toEqual([{ Id: 'abc' }])
    s.close()
  })

  it('a redirect is not followed, an upgrade nobody asked for ends the question', async () => {
    await docker('p9m-a')
    expect(await error(innerDocker('p9m-a').getContainer('away').inspect())).toMatchObject({ statusCode: 302 })
    expect(await why(innerDocker('p9m-a').getContainer('up').inspect())).toBe('refused')
  })

  it('dropped: the kept connections, the questions under way and those being made end, and every place is free', async () => {
    const d = await docker('p9m-a')
    await Promise.all(Array.from({ length: 3 }, () => innerDocker('p9m-a').listContainers()))
    const quiet = why(innerDocker('p9m-a').getContainer('quiet').inspect())
    await expect.poll(() => d.requests.length).toBe(4)
    const port = at.get('p9m-a')!
    at.set('p9m-a', await mute())
    const making = Array.from({ length: 4 }, () => why(innerDocker('p9m-a').listContainers()))
    await new Promise(r => setTimeout(r, 50))
    dropPool('p9m-a')
    expect(await quiet).toBe('refused')
    await Promise.all(making)
    at.set('p9m-a', port)
    await allFree('p9m-a')
    expect(await innerDocker('p9m-a').listContainers()).toEqual([{ Id: 'abc' }])
  })

  it('its keys go with its last connection, also those of a question that comes after it was dropped', async () => {
    const d = await docker('p9m-a'), before = inner.poolsNow()
    await innerDocker('p9m-a').listContainers()
    expect(inner.poolsNow()).toBe(before + 1)
    dropPool('p9m-a')
    expect(inner.poolsNow()).toBe(before)
    await innerDocker('p9m-a').listContainers()
    for (const s of d.open) s.destroy()
    await expect.poll(() => inner.poolsNow()).toBe(before)
    at.set('p9m-a', 1)
    expect(await why(innerDocker('p9m-a').listContainers())).toBe('refused')
    await expect.poll(() => inner.poolsNow()).toBe(before)
  })

  it('the 5 s of a handshake are its Docker\'s: while it waits for its own turns they do not count', async () => {
    await docker('p9m-a')
    const from = performance.now()
    // Paid for with three times as long
    inTurn(ask('p9m-a'), () => { const c = process.cpuUsage(), used = () => { const u = process.cpuUsage(c); return u.user + u.system }; while (used() < 2_200_000); })
    await new Promise(r => setTimeout(r, 0))
    expect(await innerDocker('p9m-a').listContainers()).toEqual([{ Id: 'abc' }])
    expect(performance.now() - from).toBeGreaterThan(5500)
  }, 60_000)

  it('a stream: its own connection, no end in time, gone with its reader', async () => {
    const d = await docker('p9m-a')
    const logs = await innerStream('p9m-a').getContainer('ok').logs({ follow: true, stdout: true }) as unknown as Readable
    expect(String(await new Promise(r => logs.once('data', r)))).toBe('first\n')
    dropPool('p9m-a')
    await new Promise(r => setTimeout(r, 6000)) // longer than a question may be silent
    expect([logs.destroyed, d.open.size]).toEqual([false, 1])
    logs.destroy()
    await expect.poll(() => d.open.size).toBe(0)

    // One that has not begun yet, given up by its reader
    const stop = new AbortController()
    const quiet = error(innerStream('p9m-a').getContainer('quiet').logs({ follow: true, stdout: true, abortSignal: stop.signal } as never) as unknown as Promise<unknown>)
    await expect.poll(() => d.requests.length).toBe(2)
    stop.abort(new Error('the reader left'))
    expect((await quiet)?.message).toBe('the reader left')
    await allFree('p9m-a')
  })

  it('a shell: bytes both ways, and its place is free after it', async () => {
    const d = await docker('p9m-a')
    const sh = await innerStream('p9m-a').getExec('sh').start({ hijack: true, stdin: true }) as Duplex
    sh.write('hi')
    expect(String(await new Promise(r => sh.once('data', r)))).toBe('hi')
    sh.destroy()
    await expect.poll(() => d.open.size).toBe(0)
    await allFree('p9m-a')
  })

  it.each([
    ['no text', '{"message":{"toString":1}}'],
    ['no text at all', '{"toString":1,"valueOf":1}'],
    ['nested deep', `{"error":${'['.repeat(32_000)}${']'.repeat(32_000)}}`],
  ])("an error's body that is %s is an error like any other, of a question and of a stream", async (_what, body) => {
    await docker('p9m-a')
    odd = body
    const asks = [() => innerDocker('p9m-a').getContainer('odd').inspect(), () => innerStream('p9m-a').getContainer('odd').logs({ follow: true, stdout: true })]
    for (const ask of asks) {
      const err = await Promise.race([error(ask()), new Promise<null>(r => setTimeout(r, 2000, null))])
      expect(err?.statusCode).toBe(500)
    }
    odd = '{"message":"","error":"in words"}'
    expect((await error(asks[0]()))?.message).toContain('in words')
  })

  it('a shell that is answered but not opened: refused, and its connection is gone', async () => {
    const open = await raw('p9m-a', s => { s.write('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n') })
    expect(await why(innerStream('p9m-a').getExec('x').start({ hijack: true, stdin: true }))).toBe('refused')
    await expect.poll(() => open.size).toBe(0)
  })

  it('a stream or a shell that does not begin: "too slow" at 30 s', async () => {
    const asked = new Set<tls.TLSSocket>()
    const open = await raw('p9m-a', s => { asked.add(s) })
    testClock()
    try {
      const ends: unknown[] = []
      const s = innerStream('p9m-a')
      for (const ask of [() => s.getContainer('x').logs({ follow: true, stdout: true }), () => s.getExec('x').start({ hijack: true, stdin: true })]) void why(ask()).then(w => ends.push(w))
      await until('both are asked', () => asked.size === 2)
      await vi.advanceTimersByTimeAsync(29_000)
      expect(ends).toEqual([])
      await vi.advanceTimersByTimeAsync(1_000)
      expect(ends).toEqual(['too slow', 'too slow'])
    } finally { realClock() }
    await expect.poll(() => open.size).toBe(0)
  })

  it('a kept connection that speaks unasked goes at once', async () => {
    const open = await raw('p9m-a', s => {
      s.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n[]')
      setTimeout(() => s.write(' '), 300)
    })
    expect(await innerDocker('p9m-a').listContainers()).toEqual([])
    expect(open.size).toBe(1)
    await expect.poll(() => open.size).toBe(0)
  })

  it('a kept connection goes 30 s after its question, by a clock nothing it does can set back', async () => {
    const open = await raw('p9m-a', s => { s.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n[]') })
    testClock()
    try {
      expect(await innerDocker('p9m-a').listContainers()).toEqual([])
      const pause = () => new Promise(r => { const t = setInterval(() => { clearInterval(t); r(null) }, 200) })
      await pause()
      await vi.advanceTimersByTimeAsync(29_000)
      await pause()
      expect(open.size).toBe(1)
      await vi.advanceTimersByTimeAsync(1_000)
      await until('it is gone', () => !open.size)
    } finally { realClock() }
  })

  it('a connection used many times gathers no listeners', async () => {
    const d = await docker('p9m-a')
    const warned: Error[] = [], warn = (w: Error) => { warned.push(w) }
    process.on('warning', warn)
    try {
      for (let i = 0; i < 15; i++) await innerDocker('p9m-a').listContainers()
      await new Promise(r => setTimeout(r, 50))
    } finally { process.off('warning', warn) }
    expect([d.handshakes, warned.map(w => w.message)]).toEqual([1, []])
  })

  it('who asks may want less: "too long" at its own limit, on the same connections', async () => {
    const d = await docker('p9m-a') // its list has 14 bytes
    expect(await innerDocker('p9m-a', { maxBytes: 14 }).listContainers()).toEqual([{ Id: 'abc' }])
    expect(await why(innerDocker('p9m-a', { maxBytes: 13 }).listContainers())).toBe('too long')
    expect(d.handshakes).toBe(1)
    expect(await innerDocker('p9m-a').listContainers()).toEqual([{ Id: 'abc' }])
  })

  it('nothing there, or keys that are none: refused, and no key in what is said', async () => {
    sandbox('p9m-a', A, 1)
    expect(await why(innerDocker('p9m-a').listContainers())).toBe('refused')
    at.set('p9m-a', await mute())
    fs.writeFileSync(path.join(root, 'admin/p9m-a/certs/client/key.pem'), '-----BEGIN RSA PRIVATE KEY-----\nSECRETSECRET\n-----END RSA PRIVATE KEY-----\n')
    const bad = await error(innerDocker('p9m-a').listContainers())
    expect(bad?.why).toBe('refused')
    expect(`${bad!.message} ${bad!.stack} ${JSON.stringify(bad)} ${String(bad!.cause)}`).not.toContain('SECRET')
    await allFree('p9m-a')
  })
})
