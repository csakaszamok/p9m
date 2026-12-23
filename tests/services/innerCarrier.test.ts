import { describe, it, expect, vi, afterEach } from 'vitest'
import net from 'node:net'
import type { Duplex } from 'node:stream'
import { createCarry, InnerError, type Carry } from '../../services/executor/inner/carry'
import { startExecutorServer } from '../../services/executor/server'
import { startInnerCarrier } from '../../services/innerCarrier'
import { testProofs } from '../helpers/proofs'
import { testSocket } from '../helpers/testSocket'

const closers: Array<() => unknown> = []
afterEach(async () => { while (closers.length) await closers.pop()!() })

async function executor(path: string) {
  const carry = createCarry()
  const no = async () => { throw new Error('nothing is called') }
  const s = await startExecutorServer({ path, exec: { call: no, shell: no, download: no, upload: no } as never, proofs: testProofs().proofs, maxUpload: 1, carry })
  closers.push(() => s.close())
  return { carry, close: () => s.close() }
}

/** A sandbox's Docker: a TCP server; every connection it got */
async function docker(on: (s: net.Socket) => void = s => { s.pipe(s) }) {
  const got: net.Socket[] = []
  const server = net.createServer({ allowHalfOpen: true }, s => { got.push(s); s.on('error', () => {}); on(s) })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  closers.push(() => { for (const s of got) s.destroy(); server.close() })
  return { got, port: (server.address() as net.AddressInfo).port }
}

/** The web: every connection it makes goes to `port` instead; where it wanted to go is kept */
function web(socketPath: string, port: number, known: (n: string) => boolean = () => true) {
  const to: string[] = []
  const made: net.Socket[] = []
  const c = startInnerCarrier({ socketPath, known, connect: (host, p) => { to.push(`${host}:${p}`); const s = net.connect({ host: '127.0.0.1', port, allowHalfOpen: true }); made.push(s); return s } })
  closers.push(() => c.stop())
  return { to, made, stop: () => c.stop() }
}
const read = (s: Duplex) => new Promise<string>(r => s.once('data', c => r(String(c))))
const why = (carry: Carry, name: string) => carry.dial(name).then(() => 'open', (err: unknown) => err instanceof InnerError ? err.why : err)

describe('the web carries connections to the sandboxes', () => {
  it('carries bytes both ways to the port of the sandbox it named', async () => {
    const path = testSocket()
    const { carry } = await executor(path)
    const d = await docker(s => { s.write('first '); s.on('data', c => s.write(`echo ${c}`)) })
    const w = web(path, d.port)
    const s = await carry.dial('p9m-a')
    expect(await read(s)).toBe('first ')
    s.write('hello')
    expect(await read(s)).toBe('echo hello')
    expect(w.to).toEqual(['p9m-a:2376'])
  })

  it('many at once, each its own', async () => {
    const path = testSocket()
    const { carry } = await executor(path)
    const d = await docker()
    web(path, d.port)
    const said = await Promise.all(Array.from({ length: 100 }, async (_, i) => { const s = await carry.dial(`p9m-${i}`); s.write(`n${i}`); return read(s) }))
    expect(said).toEqual(Array.from({ length: 100 }, (_, i) => `n${i}`))
  })

  it('the web connects to no name that is not a sandbox, and to no other port', async () => {
    const path = testSocket()
    const { carry } = await executor(path)
    const d = await docker()
    const w = web(path, d.port, n => { if (n === 'p9m-odd') throw new Error('unreadable'); return n === 'p9m-a' })
    expect([await why(carry, 'p9m-b'), await why(carry, 'traefik'), await why(carry, 'p9m-odd')]).toEqual(['refused', 'refused', 'refused'])
    expect(w.to).toEqual([])
    expect(await why(carry, 'p9m-a')).toBe('open')
    expect(w.to).toEqual(['p9m-a:2376'])
  })

  it("a sandbox's Docker that is not there: refused at once", async () => {
    const path = testSocket()
    const { carry } = await executor(path)
    web(path, 1)
    await expect(carry.dial('p9m-a')).rejects.toMatchObject({ why: 'refused', cause: 'ECONNREFUSED' })
  })

  it('a slow reader stops the sender: at most 1 MiB is held', async () => {
    const path = testSocket()
    const { carry } = await executor(path)
    const chunk = Buffer.alloc(64 * 1024)
    let sent = 0
    const d = await docker(s => { const more = () => { while (!s.destroyed && sent < 256 * 1024 * 1024) { sent += chunk.length; if (!s.write(chunk)) { s.once('drain', more); return } } }; more() })
    const w = web(path, d.port)
    const s = await carry.dial('p9m-a')
    // Until nothing more goes out
    let before = -1
    while (before !== sent) { before = sent; await new Promise(r => setTimeout(r, 200)) }
    expect(sent).toBeLessThan(256 * 1024 * 1024)
    // What the processes hold; the rest is in the kernel's buffers, which have their own bounds
    expect(w.made[0].readableLength + w.made[0].writableLength + s.readableLength + s.writableLength).toBeLessThan(1024 * 1024)
    let got = 0
    s.on('data', (c: Buffer) => { got += c.length })
    await vi.waitFor(() => expect(got).toBeGreaterThan(before), { timeout: 5000 })
  })

  it('one side has said all it had: the other can still answer', async () => {
    const path = testSocket()
    const { carry } = await executor(path)
    const d = await docker(s => { let all = ''; s.on('data', c => { all += c }); s.on('end', () => s.end(`got ${all}`)) })
    web(path, d.port)
    const s = await carry.dial('p9m-a')
    s.end('question')
    expect(await read(s)).toBe('got question')
    await vi.waitFor(() => expect(s.destroyed).toBe(true))
  })

  it('whichever end dies, the other one ends', async () => {
    const path = testSocket()
    const { carry } = await executor(path)
    const d = await docker()
    const w = web(path, d.port)
    const s = await carry.dial('p9m-a')
    s.write('x'); await read(s)
    d.got[0].resetAndDestroy()
    // Over a Unix socket a death looks like an end: the reader sees it at once, and its own end closes the rest
    s.resume()
    await new Promise(r => s.once('end', r))
    expect(w.made[0].destroyed).toBe(true)
    s.end()
    await vi.waitFor(() => expect(s.destroyed).toBe(true))
    const t = await carry.dial('p9m-a')
    t.write('x'); await read(t)
    t.destroy()
    await vi.waitFor(() => expect(w.made[1].destroyed).toBe(true))
  })

  it('a connection nobody waits for any more is closed', async () => {
    const path = testSocket()
    const { carry } = await executor(path)
    const d = await docker()
    const w = web(path, d.port)
    // The one that asked is gone before the web has its connection
    const gone = new AbortController()
    await (await carry.dial('p9m-b')).destroy()
    const asked = carry.dial('p9m-a', gone.signal)
    gone.abort(new Error('gone'))
    await expect(asked).rejects.toThrow('gone')
    await vi.waitFor(() => { expect(w.made).toHaveLength(2); expect(w.made[1].destroyed).toBe(true) })
  })

  it('it may start before the executor, and goes on after its restart', async () => {
    const path = testSocket()
    const d = await docker()
    web(path, d.port)
    await new Promise(r => setTimeout(r, 50))
    const one = await executor(path)
    const s = await one.carry.dial('p9m-a')
    await one.close()
    expect(s.destroyed).toBe(true)
    const two = await executor(path)
    expect(await why(two.carry, 'p9m-a')).toBe('open')
  })

  it("the web's end closes everything, and a new web is served at once", async () => {
    const path = testSocket()
    const { carry } = await executor(path)
    const d = await docker()
    const w = web(path, d.port)
    const s = await carry.dial('p9m-a')
    s.resume()
    w.stop()
    await vi.waitFor(() => expect([s.destroyed, w.made[0].destroyed]).toEqual([true, true]))
    web(path, d.port)
    expect(await why(carry, 'p9m-a')).toBe('open')
  })

  it('a line too long or not of its form ends the control connection', async () => {
    for (const line of ['x'.repeat(600), 'nonsense\n', '{"id":"short","name":"p9m-a"}\n', `{"id":"${'a'.repeat(32)}","name":"p9m-a","port":22}\n`, `{"id":"${'a'.repeat(32)}","name":"${'a'.repeat(600)}"}\n`]) {
      const path = testSocket()
      let ended = false
      const fake = net.createServer(s => { s.on('error', () => {}); s.once('data', () => s.write(`HTTP/1.1 101 Switching Protocols\r\nconnection: Upgrade\r\nupgrade: p9m-inner\r\n\r\n${line}`)); s.once('close', () => { ended = true }) })
      await new Promise<void>(r => fake.listen(path, r))
      const w = web(path, 1)
      await vi.waitFor(() => expect(ended, line.slice(0, 40)).toBe(true))
      expect(w.to).toEqual([])
      w.stop()
      await new Promise(r => fake.close(r))
    }
  })
})
