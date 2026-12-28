import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import net, { type AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { duplexPair, PassThrough, type Duplex } from 'node:stream'
import tls from 'node:tls'
import type { LogEvent } from '../../../services/innerTypes'
import { startInnerCarrier } from '../../../services/innerCarrier'
import { createCarry } from '../../../services/inner/carry'
import { dropPool, innerDocker, setDial } from '../../../services/inner/docker'
import { gated, inTurn, SLICE, watchTurns } from '../../../services/inner/gate'
import { ANSWER_MAX } from '../../../services/inner/limits'
import { containerRows } from '../../../services/inner/lists'
import { logsOf, STREAMS_OF_OWNER, type LogSource } from '../../../services/inner/logs'
import { generateCertBundle, type CertBundle } from '../../../services/tls'
import { fakeCarrier } from '../../helpers/fakeInnerDocker'
import { askedOf } from '../../helpers/reader'
import { readerProcess } from '../../helpers/readerProcess'

const closers: Array<() => unknown> = []
afterEach(async () => { while (closers.length) await closers.pop()!(); watchTurns(() => {}); vi.restoreAllMocks() })
const of = (name: string) => ({ name, owner: '' })
const wait = (ms: number) => new Promise(r => setTimeout(r, ms))

describe('a sandbox\'s bytes', () => {
  it('come in slices, one sandbox after another, whole and in order', async () => {
    const got: Record<string, Buffer[]> = { a: [], b: [] }, turns: string[] = []
    watchTurns(n => { if (n) turns.push(n) })
    const ends = await Promise.all(['a', 'b'].map(async n => {
      const [far, near] = duplexPair({ highWaterMark: 1 << 20 })
      const g = gated(of(n), near)
      far.end(Buffer.alloc(100_000, n))
      g.on('data', (c: Buffer) => got[n].push(c))
      await new Promise(r => g.once('end', r))
      return Buffer.concat(got[n]).equals(Buffer.alloc(100_000, n))
    }))
    expect(ends).toEqual([true, true])
    expect(Math.max(...Object.values(got).flat().map(c => c.length))).toBeLessThanOrEqual(SLICE)
    // Neither is read out before the other begins
    expect(turns.slice(0, 10)).toEqual(expect.arrayContaining(['a', 'b']))
  })
  it('that were there before the connection broke are still read', async () => {
    const [far, near] = duplexPair({ highWaterMark: 1 << 20 })
    const g = gated(of('a'), near)
    far.write(Buffer.alloc(50_000, 'x'))
    let size = 0
    g.on('data', (c: Buffer) => { size += c.length })
    const closed = new Promise(r => g.once('close', r))
    await new Promise(r => setImmediate(r))
    near.destroy()
    await closed
    expect(size).toBe(50_000)
  })
  it('one pays for what it cost with three times as long; another does not wait', async () => {
    const at: Array<[string, number]> = []
    // As long by the processor's time as by the clock's, as the lesser of them is paid for: on a busy machine the clock's is
    // more, and while the process's other threads work (its garbage, its compiler) the processor's is
    const work = (n: string, ms: number) => () => { const t = performance.now(); at.push([n, t]); const from = process.cpuUsage(), used = () => { const c = process.cpuUsage(from); return (c.user + c.system) / 1000 }; while (used() < ms || performance.now() - t < ms); }
    const done = new Promise<void>(r => { inTurn(of('dear'), work('dear', 200)); inTurn(of('dear'), () => { at.push(['dear', performance.now()]); r() }) })
    await wait(20)
    inTurn(of('cheap'), work('cheap', 0))
    await done
    expect(at.map(a => a[0])).toEqual(['dear', 'cheap', 'dear'])
    expect(at[2][1] - at[0][1]).toBeGreaterThan(500)
  })
  it('of one sandbox, what somebody waits for goes before its logs', async () => {
    const at: string[] = []
    await new Promise<void>(r => {
      for (let i = 0; i < 3; i++) inTurn(of('a'), () => { at.push('log'); if (i === 2) r() })
      inTurn(of('a'), () => at.push('list'), true)
    })
    expect(at).toEqual(['list', 'log', 'log', 'log'])
  })
  it('and is not all it does: of what never ends, some turns are its logs\'', async () => {
    let lists = 0, logs = 0
    const list = () => { lists++; if (logs < 5) inTurn(of('a'), list, true) }
    for (let i = 0; i < 3; i++) inTurn(of('a'), list, true)
    for (let i = 0; i < 5; i++) inTurn(of('a'), () => { logs++ })
    await vi.waitFor(() => expect(logs).toBe(5), 5000)
    expect(lists).toBeGreaterThan(logs)
  })
  it('what waits for its turn under it is no silence of its own', async () => {
    const [, near] = duplexPair(), [, far] = duplexPair()
    const under = gated(of('a'), near), over = gated(of('a'), far, undefined, 0, { under })
    expect(over.waits).toBe(false)
    under.hold(true)
    expect(over.waits).toBe(true)
  })
  it('what is thrown in a turn ends nothing', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => {})
    inTurn(of('a'), () => { throw new Error('odd') })
    await new Promise<void>(r => { inTurn(of('a'), r) })
    expect(said).toHaveBeenCalledTimes(1)
  })
})

/** A sandbox's Docker that answers each question with these bytes, as they are */
async function raw(keys: CertBundle, say: (s: tls.TLSSocket, question: string) => void): Promise<number> {
  const open = new Set<Duplex>()
  const s = tls.createServer({ ca: keys.caCert, cert: keys.serverCert, key: keys.serverKey, requestCert: true }, c => {
    open.add(c)
    c.on('error', () => {}); c.on('data', d => say(c, String(d)))
  })
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r))
  closers.push(() => { for (const c of open) c.destroy(); s.close() })
  return (s.address() as AddressInfo).port
}
const CHUNKED = 'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n'
/** Each byte a chunk of its own */
const drops = (text: Buffer): Buffer => {
  const out = Buffer.alloc(text.length * 6)
  text.forEach((b, i) => { out.write('1\r\n', i * 6); out[i * 6 + 3] = b; out.write('\r\n', i * 6 + 4) })
  return out
}

describe('answers made to be dear', { timeout: 120_000 }, () => {
  let keys: CertBundle, quiet: CertBundle
  beforeAll(() => { keys = generateCertBundle('127.0.0.1', 'p9m-loud'); quiet = generateCertBundle('127.0.0.1', 'p9m-quiet') }, 60_000)
  /** The longest turn so far, in ms; the processor's time where that is less: the machine has other work too */
  function longest(each: number[] = []): () => number {
    let from = performance.now(), cpu = process.cpuUsage(), most = 0
    watchTurns(n => {
      if (n) { from = performance.now(); cpu = process.cpuUsage(); return }
      const used = process.cpuUsage(cpu)
      each.push(Math.min(performance.now() - from, (used.user + used.system) / 1000))
      most = Math.max(most, each.at(-1)!)
    })
    return () => most
  }
  function reach(port: number): void {
    const carry = createCarry()
    setDial(carry.dial)
    fakeCarrier(carry, new Map([['p9m-loud', port]]))
    closers.push(() => dropPool('p9m-loud'))
  }

  it('a list of 1-byte chunks: the median turn under 100 ms, none over 500 ms', async () => {
    const body = Buffer.concat([Buffer.from(CHUNKED), drops(Buffer.from(JSON.stringify([{ Id: 'x'.repeat(1024 * 1024) }]))), Buffer.from('0\r\n\r\n')])
    reach(await raw(keys, s => { s.write(body) }))
    // Twice, each turn's lesser time, counted from the last: Node's own cleaning up falls into another turn each time,
    // what the answer costs into the same one
    const runs: number[][] = [[], []]
    for (const each of runs) {
      longest(each)
      expect(await innerDocker(askedOf('p9m-loud', keys)).listContainers()).toHaveLength(1)
      await wait(10)
      dropPool('p9m-loud')
      each.reverse()
    }
    expect(runs[0].length).toBeGreaterThan(1000)
    const turns = runs[0].map((ms, i) => Math.min(ms, runs[1][i] ?? ms)).sort((a, b) => a - b)
    expect(turns[turns.length >> 1]).toBeLessThan(100)
    expect(turns.at(-1)).toBeLessThan(500)
  })

  const WORST: Record<string, (n: number) => string> = {
    'empty lists': n => `[${'[],'.repeat(n / 3 - 2)}[]]`,
    'empty objects': n => `[${'{},'.repeat(n / 3 - 2)}{}]`,
    numbers: n => `[${'0,'.repeat(n / 2 - 2)}0]`,
    'objects with a key': n => `[${'{"a":0},'.repeat(n / 8 - 2)}{"a":0}]`,
    'an object of many keys': n => `[{${Array.from({ length: Math.floor(n / 11) - 3 }, (_, i) => `"${i.toString(36).padStart(5, '_')}":0`).join(',')}}]`,
    'lists within lists': n => `${'['.repeat(n / 2)}${']'.repeat(n / 2)}`,
    'objects of a shape each': n => `[${Array.from({ length: Math.floor(n / 13) - 3 }, (_, i) => `{"${i.toString(36).padStart(6, '_')}":0}`).join(',')}]`,
    escapes: n => `["${'\\u00e9'.repeat(n / 6 - 1)}"]`,
  }
  it.each(Object.keys(WORST))('an answer as long as may be of the worst JSON: under 1 s; %s', async what => {
    const json = WORST[what](ANSWER_MAX)
    expect(json.length).toBeLessThanOrEqual(ANSWER_MAX)
    expect(json.length).toBeGreaterThan(ANSWER_MAX * 0.9)
    reach(await raw(keys, s => { s.write(`HTTP/1.1 200 OK\r\nContent-Length: ${json.length}\r\n\r\n`); s.write(json) }))
    const most = longest()
    await innerDocker(askedOf('p9m-loud', keys)).listContainers().then(l => containerRows(l)).catch(() => {})
    // The turn ends after all it left to do
    await wait(10)
    // Counting its parts alone takes some, on the fastest machine too (0.95 ms was seen): it was looked at
    expect(most()).toBeGreaterThan(0.2)
    expect(most()).toBeLessThan(1000)
  })

  describe.skipIf(process.platform !== 'linux')('in a process of its own', () => {
    let dir: string
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inner-gate-')) })
    afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })
    async function start(ports: Record<string, number>) {
      const r = await readerProcess(dir)
      closers.push(() => { r.child.kill('SIGKILL'); return r.end })
      const web = startInnerCarrier({ socketPath: r.web, known: () => true, connect: name => net.connect({ host: '127.0.0.1', port: ports[name], allowHalfOpen: true }) })
      closers.push(() => web.stop())
      const ask = (op: string, name: string, k: CertBundle, args: object) => {
        const s = net.connect(r.ops)
        s.on('error', () => {})
        s.write(`${JSON.stringify({ op, args, ...askedOf(name, k) })}\n`)
        closers.push(() => s.destroy())
        return s
      }
      return { r, ask }
    }

    it('100 logs of 1-byte chunks beside a quiet sandbox: the median of its lines is there within 500 ms, each within 5 s', async () => {
      const id = (i: number) => i.toString(16).padStart(64, '0')
      const answers = (n: number) => { const json = JSON.stringify(Array.from({ length: n }, (_, i) => ({ Id: id(i), Names: [`/c${i}`] }))); return `HTTP/1.1 200 OK\r\nContent-Length: ${json.length}\r\n\r\n${json}` }
      const flood = drops(Buffer.from('2026-10-02T09:00:01Z x\n'.repeat(400)))
      const loud = await raw(keys, (s, q) => {
        if (!q.includes('/logs')) return void s.write(answers(100))
        s.write(CHUNKED)
        const more = () => { while (!s.destroyed && s.write(flood)); }
        s.on('drain', more); more()
      })
      let say!: (text: string) => void
      const calm = await raw(quiet, (s, q) => {
        if (!q.includes('/logs')) return void s.write(answers(1))
        s.write(CHUNKED)
        say = text => { const line = `2026-10-02T09:00:01Z ${text}\n`; s.write(`${line.length.toString(16)}\r\n${line}\r\n`) }
      })
      const { ask, r } = await start({ 'p9m-loud': loud, 'p9m-quiet': calm })
      let heard = 0
      ask('logs', 'p9m-loud', keys, { tail: 100, follow: true }).on('data', (c: Buffer) => { heard += c.length })
      let got = ''
      ask('logs', 'p9m-quiet', quiet, { tail: 100, follow: true }).on('data', (c: Buffer) => { got += c })
      await vi.waitFor(() => { expect(heard).toBeGreaterThan(100_000); expect(say).toBeDefined(); expect(got).toContain('following') }, 60_000)
      const took: number[] = []
      for (let i = 0; i < 9; i++) {
        const from = performance.now()
        say(`line-${i}`)
        while (!got.includes(`line-${i}"`)) { if (performance.now() - from > 10_000) break; await wait(5) }
        took.push(performance.now() - from)
      }
      console.log('quiet lines after ms:', took.map(Math.round).join(' '), 'memory', Math.round(r.memory()))
      // The middle one: the machine that runs this has other work too, and the flood is made here
      expect(took.sort((a, b) => a - b)[4]).toBeLessThan(500)
      expect(took[8]).toBeLessThan(5000)
      expect(r.child.exitCode).toBeNull()
    })

    it('a list of 1-byte chunks: at most 32 MiB more memory', async () => {
      const list = (n: number) => Buffer.concat([Buffer.from(CHUNKED), drops(Buffer.from(JSON.stringify([{ Id: 'x'.repeat(n) }]))), Buffer.from('0\r\n\r\n')])
      const small = list(200_000), big = list(ANSWER_MAX - 1000)
      let body = small
      const { r, ask } = await start({ 'p9m-loud': await raw(keys, s => { s.write(body) }) })
      const read = async () => {
        let most = 0
        const t = setInterval(() => { most = Math.max(most, r.memory()) }, 20)
        const s = ask('apps', 'p9m-loud', keys, {})
        s.resume()
        await new Promise(done => s.once('close', done))
        clearInterval(t)
        return most
      }
      // What a first answer costs is the program's own
      const before = await read()
      body = big
      const most = await read()
      console.log(`memory before ${Math.round(before)}, most ${Math.round(most)}`)
      expect(most - before).toBeLessThan(32)
    })
  })
})

it('one owner with ten sandboxes leaves room for another\'s logs', async () => {
  const opened: string[] = []
  const make = ((asked: { name: string }): LogSource => ({
    list: async () => Array.from({ length: 40 }, (_, i) => ({ id: i.toString(16).padStart(64, '0'), name: `c${i}` })),
    logs: async () => { opened.push(asked.name); return new PassThrough() },
  })) as never
  const gone = new AbortController()
  closers.push(() => gone.abort())
  const asked = (name: string, owner: string) => ({ name, owner, keys: { ca: '', cert: '', key: '' } })
  const said: string[] = []
  const follow = async (name: string, owner: string) => {
    const events = await logsOf(asked(name, owner), { tail: 1, follow: true }, gone.signal, make)
    void (async () => { for await (const e of events as AsyncIterable<LogEvent>) if (name === 'p9m-bob') said.push('note' in e ? e.note! : '') })()
  }
  for (let i = 0; i < 10; i++) await follow(`p9m-ann${i}`, 'ann@x.test')
  await vi.waitFor(() => expect(opened).toHaveLength(STREAMS_OF_OWNER), 10_000)
  await follow('p9m-bob', 'bob@x.test')
  await vi.waitFor(() => expect(opened.filter(n => n === 'p9m-bob')).toHaveLength(40))
  expect(opened).toHaveLength(STREAMS_OF_OWNER + 40)
  expect(said).toEqual(['following'])
})

it('whoever comes after owners with as many logs as they may have still gets some', async () => {
  const opened = new Map<string, number>(), gone = new AbortController()
  closers.push(() => gone.abort())
  const make = ((asked: { name: string }): LogSource => ({
    list: async () => Array.from({ length: 100 }, (_, i) => ({ id: i.toString(16).padStart(64, '0'), name: `c${i}` })),
    logs: async () => { opened.set(asked.name, (opened.get(asked.name) ?? 0) + 1); return new PassThrough() },
  })) as never
  const follow = (name: string, owner: string) => logsOf({ name, owner, keys: { ca: '', cert: '', key: '' } }, { tail: 1, follow: true }, gone.signal, make)
  for (const owner of ['eve', 'mal', 'joe']) {
    const before = [...opened.values()].reduce((a, b) => a + b, 0)
    for (let i = 0; i < 3; i++) await follow(`p9m-${owner}${i}`, `${owner}@x.test`)
    await vi.waitFor(() => expect([...opened.values()].reduce((a, b) => a + b, 0)).toBeGreaterThan(before + 70), 10_000)
  }
  await wait(1500)
  await follow('p9m-ann', 'ann@x.test')
  await vi.waitFor(() => expect(opened.get('p9m-ann')).toBeGreaterThan(20), 10_000)
}, 45_000)
