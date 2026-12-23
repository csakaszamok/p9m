import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import http from 'node:http'
import net from 'node:net'
import { Duplex, duplexPair } from 'node:stream'
import { CONNECT_MS, createCarry, IN_ALL, InnerError, PER_SANDBOX, type Carry } from '../../../services/executor/inner/carry'
import { startExecutorServer, type CallRecord } from '../../../services/executor/server'
import { testProofs } from '../../helpers/proofs'
import { testSocket } from '../../helpers/testSocket'

const tick = () => new Promise(r => setImmediate(r))
/** How a dial ended: 'open', or why not */
const how = (p: Promise<Duplex>) => p.then(() => 'open', (err: unknown) => err instanceof InnerError ? err.why : err)

/** A web's control connection: what it was asked, line by line */
function web(carry: Carry) {
  const [ours, theirs] = duplexPair()
  const asked: Array<{ id: string; name: string }> = []
  theirs.on('error', () => {})
  theirs.on('data', (c: Buffer) => { for (const l of c.toString().split('\n').filter(Boolean)) asked.push(JSON.parse(l) as { id: string; name: string }) })
  carry.control(ours)
  return { asked, ours, theirs }
}
/** The far end of a connection joined to id, or null when nobody waited for it */
function join(carry: Carry, id: string): Duplex | null {
  const [ours, theirs] = duplexPair()
  theirs.on('error', () => {})
  return carry.carried(id, ours) ? theirs : null
}

describe('the carried connections', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }) })
  afterEach(() => { vi.useRealTimers() })

  it('an id works once, and not after 5 s', async () => {
    const carry = createCarry()
    const w = web(carry)
    const first = carry.dial('p9m-a')
    await tick()
    expect(w.asked).toEqual([{ id: expect.stringMatching(/^[0-9a-f]{32}$/), name: 'p9m-a' }])
    const far = join(carry, w.asked[0].id)!
    const near = await first
    near.write('hi')
    expect(String(await new Promise(r => far.once('data', r)))).toBe('hi')
    expect(join(carry, w.asked[0].id)).toBeNull()
    expect(join(carry, '0'.repeat(32))).toBeNull()

    const late = how(carry.dial('p9m-a'))
    await tick()
    await vi.advanceTimersByTimeAsync(CONNECT_MS)
    expect(await late).toBe('timeout')
    expect(join(carry, w.asked[1].id)).toBeNull()
  })

  it('an id is over by the clock too, when its timer is late', async () => {
    let at = 0
    const carry = createCarry({ now: () => at })
    const w = web(carry)
    const d = how(carry.dial('p9m-a'))
    await tick()
    at = CONNECT_MS
    expect(join(carry, w.asked[0].id)).toBeNull()
    await vi.advanceTimersByTimeAsync(CONNECT_MS)
    expect(await d).toBe('timeout')
  })

  it('no control connection: dial fails with "no web" after 5 s, and works when one comes within them', async () => {
    const carry = createCarry()
    let end: unknown = null
    void how(carry.dial('p9m-a')).then(e => { end = e })
    await vi.advanceTimersByTimeAsync(CONNECT_MS - 1)
    expect(end).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    expect(end).toBe('no web')

    const later = how(carry.dial('p9m-a'))
    await vi.advanceTimersByTimeAsync(CONNECT_MS - 100)
    const w = web(carry)
    await tick()
    expect(join(carry, w.asked[0].id)).not.toBeNull()
    expect(await later).toBe('open')
  })

  it('a second control connection ends what the first one carried, and frees its places', async () => {
    const carry = createCarry()
    const one = web(carry)
    const dials = Array.from({ length: PER_SANDBOX }, () => carry.dial('p9m-a'))
    await tick()
    one.asked.forEach(a => join(carry, a.id))
    const open = await Promise.all(dials)
    const two = web(carry)
    expect(open.every(s => s.destroyed)).toBe(true)
    expect(one.ours.destroyed).toBe(true)
    const again = how(carry.dial('p9m-a'))
    await tick()
    join(carry, two.asked[0].id)
    expect(await again).toBe('open')
  })

  it('a control connection that ends takes what it carried with it; who still waits is asked for on the next one', async () => {
    const carry = createCarry()
    const one = web(carry)
    const joined = carry.dial('p9m-a')
    await tick()
    join(carry, one.asked[0].id)
    const waiting = how(carry.dial('p9m-b'))
    await tick()
    one.theirs.end()
    await tick(); await tick()
    expect((await joined).destroyed).toBe(true)
    const two = web(carry)
    await tick()
    expect(two.asked.map(a => a.name)).toEqual(['p9m-b'])
    expect(join(carry, one.asked[1].id)).toBeNull()
    expect(join(carry, two.asked[0].id)).not.toBeNull()
    expect(await waiting).toBe('open')
  })

  it('a web that says anything on its control connection is cut off', async () => {
    const carry = createCarry()
    const w = web(carry)
    w.theirs.write('hello')
    await tick(); await tick()
    expect(w.ours.destroyed).toBe(true)
  })

  it('the 129th connection of one sandbox is refused with "full"; another sandbox still gets one', async () => {
    const carry = createCarry()
    const w = web(carry)
    const dials = Array.from({ length: PER_SANDBOX }, () => carry.dial('p9m-a'))
    await tick()
    w.asked.forEach(a => join(carry, a.id))
    const [first] = await Promise.all(dials)
    expect(await how(carry.dial('p9m-a'))).toBe('full')
    const other = how(carry.dial('p9m-b'))
    await tick()
    join(carry, w.asked.at(-1)!.id)
    expect(await other).toBe('open')
    // One that ends gives its place back
    first.destroy()
    await tick()
    const again = how(carry.dial('p9m-a'))
    await tick()
    join(carry, w.asked.at(-1)!.id)
    expect(await again).toBe('open')
  })

  it('2000 in all, those still asked for among them', async () => {
    const carry = createCarry()
    const dials = Array.from({ length: IN_ALL }, (_, i) => how(carry.dial(`p9m-${i}`)))
    expect(await how(carry.dial('p9m-x'))).toBe('full')
    await vi.advanceTimersByTimeAsync(CONNECT_MS)
    expect(new Set(await Promise.all(dials))).toEqual(new Set(['no web']))
    const w = web(carry)
    const next = how(carry.dial('p9m-x'))
    await tick()
    join(carry, w.asked[0].id)
    expect(await next).toBe('open')
  })

  it('the web could not connect: "refused" at once, with the reason as its cause', async () => {
    const carry = createCarry()
    const w = web(carry)
    const d = carry.dial('p9m-a')
    await tick()
    expect(carry.carried(w.asked[0].id, { error: 'ECONNREFUSED' })).toBe(true)
    await expect(d).rejects.toMatchObject({ name: 'InnerError', why: 'refused', cause: 'ECONNREFUSED' })
    expect(carry.carried(w.asked[0].id, { error: 'ECONNREFUSED' })).toBe(false)
  })

  it('who asked gave up: its id is good no more, and its place is free', async () => {
    const carry = createCarry()
    const w = web(carry)
    const gone = new AbortController()
    const dials = Array.from({ length: PER_SANDBOX }, () => how(carry.dial('p9m-a', gone.signal)))
    await tick()
    gone.abort(new Error('gave up'))
    expect(await dials[0]).toEqual(new Error('gave up'))
    expect(join(carry, w.asked[0].id)).toBeNull()
    await expect(carry.dial('p9m-a', gone.signal)).rejects.toThrow('gave up')
    const next = how(carry.dial('p9m-a'))
    await tick()
    join(carry, w.asked.at(-1)!.id)
    expect(await next).toBe('open')
  })

  it('no name of a sandbox: never asked for', async () => {
    const carry = createCarry()
    const w = web(carry)
    expect(await how(carry.dial('../x'))).toBe('refused')
    await tick()
    expect(w.asked).toEqual([])
  })

  it('a web that does not read what it is asked is cut off, before that takes much memory', async () => {
    const carry = createCarry()
    const deaf = new Duplex({ read() {}, write() { /* never done */ } })
    carry.control(deaf)
    for (let i = 0; i < 20_000 && !deaf.destroyed; i++) {
      const gone = new AbortController()
      const d = how(carry.dial('p9m-a', gone.signal))
      gone.abort()
      await d
    }
    expect(deaf.destroyed).toBe(true)
  })

  it('half closed, it ends after 30 s; an error nobody listens for ends only it', async () => {
    const carry = createCarry()
    const w = web(carry)
    const dials = [carry.dial('p9m-a'), carry.dial('p9m-a')]
    await tick()
    // The far ends read what comes: an end is one only once it was
    w.asked.forEach(a => join(carry, a.id)!.resume())
    const [half, broken] = await Promise.all(dials)
    half.end()
    await tick()
    await vi.advanceTimersByTimeAsync(29_000)
    expect(half.destroyed).toBe(false)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(half.destroyed).toBe(true)
    broken.destroy(new Error('reset'))
    await tick()
    expect(half.destroyed && broken.destroyed).toBe(true)
  })
})

describe('the two upgrades on the socket', () => {
  const closers: Array<() => Promise<void>> = []
  afterEach(async () => { while (closers.length) await closers.pop()!() })

  async function serve(carry?: Carry) {
    const calls: CallRecord[] = []
    const path = testSocket()
    const no = async () => { throw new Error('nothing is called') }
    const s = await startExecutorServer({ path, exec: { call: no, shell: no, download: no, upload: no } as never, proofs: testProofs().proofs, maxUpload: 1, onCall: e => calls.push(e), carry })
    closers.push(() => s.close())
    return { path, calls, close: () => s.close() }
  }
  const ask = (op: string, args?: unknown, upgrade = 'p9m-inner') =>
    `POST /v1/${op} HTTP/1.1\r\nhost: x\r\nconnection: Upgrade\r\nupgrade: ${upgrade}\r\n${args === undefined ? '' : `x-p9m-args: ${JSON.stringify(args)}\r\n`}\r\n`
  /** Sends it, and reads until the connection is closed */
  async function whole(path: string, text: string): Promise<string> {
    const sock = net.connect({ path, allowHalfOpen: true })
    sock.write(text)
    let got = ''
    sock.on('data', c => { got += c })
    sock.on('error', () => {})
    await new Promise(r => sock.once('end', r))
    sock.destroy()
    return got
  }

  it('need no caller; one nobody waits for is told only that, and closed', async () => {
    const { path, calls } = await serve(createCarry())
    expect(await whole(path, ask('inner.carry', { id: 'a'.repeat(32) }))).toMatch(/^HTTP\/1.1 404 .*\r\n\r\n$/s)
    expect(calls).toEqual([])
  })
  it('an id not of its form, or anything more: 400, in the record', async () => {
    const { path, calls } = await serve(createCarry())
    for (const args of [{ id: 'x' }, { id: 'a'.repeat(32), name: 'p9m-a' }, { id: 'a'.repeat(32), error: 'a b' }, undefined]) expect(await whole(path, ask('inner.carry', args))).toMatch(/^HTTP\/1.1 400 /)
    expect(calls).toHaveLength(4)
    expect(calls[0]).toMatchObject({ op: 'inner.carry', caller: null, status: 400, rule: 'args.id: not of its form' })
  })
  it('without the upgrade, with another one, or where nothing is carried: 404', async () => {
    const { path } = await serve(createCarry())
    const plain = (op: string) => new Promise(r => { http.request({ socketPath: path, method: 'POST', path: `/v1/${op}`, agent: false }, res => { res.resume(); r(res.statusCode) }).end() })
    expect([await plain('inner.dial'), await plain('inner.carry')]).toEqual([404, 404])
    expect(await whole(path, ask('inner.dial', undefined, 'p9m-shell'))).toMatch(/^HTTP\/1.1 404 /)
    expect(await whole(path, ask('sandbox.shell', undefined, 'p9m-inner'))).toMatch(/^HTTP\/1.1 404 /)
    expect(await whole((await serve()).path, ask('inner.dial'))).toMatch(/^HTTP\/1.1 404 /)
  })
  it('a refused one is closed whole, also when its client never ends its side', async () => {
    const { path } = await serve(createCarry())
    const sock = net.connect({ path, allowHalfOpen: true })
    const broken = new Promise<NodeJS.ErrnoException>(r => sock.on('error', r))
    sock.write(ask('inner.carry', { id: 'a'.repeat(32) }))
    sock.resume()
    await new Promise(r => sock.once('end', r))
    // Half closed, it would still take this
    const more = setInterval(() => sock.write('x'), 10)
    try { expect((await broken).code).toBe('EPIPE') } finally { clearInterval(more); sock.destroy() }
  })
  it('a client that is gone before its answer takes nothing with it', async () => {
    const carry = createCarry()
    const { path } = await serve(carry)
    for (const text of [ask('inner.dial'), ask('inner.carry', { id: 'a'.repeat(32) }), ask('inner.carry', { id: 'x' }), ask('sandbox.shell', {}, 'p9m-shell')]) {
      const sock = net.connect(path)
      sock.on('error', () => {})
      await new Promise(r => sock.once('connect', r))
      await new Promise(r => sock.write(text, r))
      sock.destroy()
    }
    await new Promise(r => setTimeout(r, 50))
    expect(await whole(path, ask('inner.carry', { id: 'a'.repeat(32) }))).toMatch(/^HTTP\/1.1 404 /)
  })
  it("the executor's end closes the control connection and what is carried", async () => {
    const carry = createCarry()
    const { path, close } = await serve(carry)
    const closed: string[] = []
    const open = async (text: string, what: string) => {
      const sock = net.connect(path)
      sock.on('error', () => {})
      sock.once('close', () => closed.push(what))
      sock.write(text)
      const head = String(await new Promise(r => sock.once('data', r)))
      expect(head).toMatch(/^HTTP\/1.1 101 /)
      return sock
    }
    const control = await open(ask('inner.dial'), 'control')
    const asked = new Promise<string>(r => control.once('data', c => r(String(c))))
    const near = carry.dial('p9m-a')
    await open(ask('inner.carry', { id: (JSON.parse(await asked) as { id: string }).id }), 'carried')
    const socket = await near
    await close()
    expect(socket.destroyed).toBe(true)
    await vi.waitFor(() => expect(closed.sort()).toEqual(['carried', 'control']))
  })
})
