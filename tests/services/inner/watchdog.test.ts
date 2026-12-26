import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { text } from 'node:stream/consumers'
import { startInnerCarrier } from '../../../services/innerCarrier'
import { blame, blamedUntil, forgive, readBlamed } from '../../../services/inner/watchdog.mjs'
import type { FirstLine } from '../../../services/inner/wire'
import { generateCertBundle, type CertBundle } from '../../../services/tls'
import { fakeDocker } from '../../helpers/fakeInnerDocker'
import { ROOT } from '../../helpers/importGraph'
import { askedOf } from '../../helpers/reader'
import { readerProcess, type ReaderProcess } from '../../helpers/readerProcess'

let dir: string
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inner-dog-')) })
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })

describe('who is not asked, and for how long', () => {
  const MIN = 60_000, DAY = 86_400_000
  it('a minute, then 2, 4 … 30; forgotten after a quiet day', () => {
    const file = path.join(dir, 'blamed.json')
    let now = 1e12
    const minutes: number[] = []
    for (let i = 0; i < 8; i++) {
      blame(file, 'p9m-a', now)
      const until = blamedUntil(readBlamed(file)['p9m-a'])
      minutes.push((until - now) / MIN)
      now = until + 1
    }
    expect(minutes).toEqual([1, 2, 4, 8, 16, 30, 30, 30])
    blame(file, 'p9m-b', now)
    expect(readBlamed(file)['p9m-a'].count).toBe(8)
    blame(file, 'p9m-b', now + 2 * DAY)
    expect(readBlamed(file)).toEqual({ 'p9m-b': { count: 1, at: now + 2 * DAY } })
  })
  it('one that is gone is taken off, the others stay', () => {
    const file = path.join(dir, 'blamed.json')
    forgive(file, 'p9m-a')
    expect(fs.existsSync(file)).toBe(false)
    blame(file, 'p9m-a', 1); blame(file, 'p9m-b', 2)
    forgive(file, 'p9m-a')
    expect(readBlamed(file)).toEqual({ 'p9m-b': { count: 1, at: 2 } })
  })
  it('a file that is none, or cut off, blames nobody', () => {
    const file = path.join(dir, 'blamed.json')
    expect(readBlamed(file)).toEqual({})
    for (const odd of ['', '{"p9m-a":', 'null', '[]', '{"p9m-a":{"count":"x","at":1},"p9m-b":null}']) {
      fs.writeFileSync(file, odd)
      expect(readBlamed(file), odd).toEqual({})
    }
  })
})

// It ends its process: a real one, as in its container
describe.skipIf(process.platform !== 'linux')('the watchdog', { timeout: 90_000 }, () => {
  let keys: CertBundle
  const closers: Array<() => unknown> = []
  beforeAll(() => { keys = generateCertBundle('127.0.0.1', 'p9m-bad') }, 60_000)
  afterEach(async () => { while (closers.length) await closers.pop()!() })
  afterAll(() => { vi.restoreAllMocks() })

  async function docker(body: string): Promise<number> {
    const d = await fakeDocker(keys, (_req, res) => { res.end(body) })
    closers.push(() => d.close())
    return d.port
  }
  let web: ReturnType<typeof startInnerCarrier> | undefined
  /** The reader, and the one web beside it: a second would cut off the first one's connections */
  async function start(ports: Record<string, number>): Promise<ReaderProcess> {
    const r = await readerProcess(dir)
    closers.push(() => { r.child.kill('SIGKILL'); return r.end })
    web?.stop()
    const mine = web = startInnerCarrier({ socketPath: r.web, known: () => true, connect: name => net.connect({ host: '127.0.0.1', port: ports[name], allowHalfOpen: true }) })
    closers.push(() => mine.stop())
    return r
  }
  async function ask(r: ReaderProcess, name: string): Promise<{ line: FirstLine | null; rest: string }> {
    const s = net.connect(r.ops)
    s.on('error', () => {})
    s.write(`${JSON.stringify({ op: 'apps', args: {}, ...askedOf(name, keys) })}\n`)
    const all = await text(s).catch(() => ''), at = all.indexOf('\n')
    return at < 0 ? { line: null, rest: all } : { line: JSON.parse(all.slice(0, at)) as FirstLine, rest: all.slice(at + 1) }
  }

  it('a loop without end: the process is gone within 6 s, and blamed.json names the sandbox that had its turn; started again it is refused, the others are asked', async () => {
    const ports = { 'p9m-bad': await docker('["SPIN"]'), 'p9m-good': await docker('[]') }
    // The good one has the same keys, for its own name
    const good = generateCertBundle('127.0.0.1', 'p9m-good')
    const d = await fakeDocker(good, (_req, res) => { res.end('[]') })
    closers.push(() => d.close())
    ports['p9m-good'] = d.port
    const r = await start(ports)
    const from = Date.now()
    expect((await ask(r, 'p9m-bad')).line).toBeNull()
    expect(await r.end).toBe('SIGKILL')
    expect(Date.now() - from).toBeLessThan(7_000)
    expect(Date.now() - from).toBeGreaterThan(4_500)
    expect(JSON.parse(fs.readFileSync(r.blamed, 'utf8'))).toEqual({ 'p9m-bad': { count: 1, at: expect.any(Number) } })
    expect(r.said()).toMatch(/stood still for 5 s in the turn of p9m-bad/)

    const again = await start(ports)
    expect(again.said()).toContain('p9m-bad is not asked until')
    expect((await ask(again, 'p9m-bad')).line).toEqual({ why: 'too slow' })
    const s = net.connect(again.ops)
    s.write(`${JSON.stringify({ op: 'apps', args: {}, ...askedOf('p9m-good', good) })}\n`)
    expect(await text(s)).toBe('{"ok":true}\n[]\0')
  })

  it('memory past the limit ends it too, and does not blame the one whose turn it is', async () => {
    const r = await start({ 'p9m-bad': await docker('["EAT"]') })
    expect((await ask(r, 'p9m-bad')).line).toBeNull()
    expect(await r.end).toBe('SIGKILL')
    expect(readBlamed(r.blamed)).toEqual({})
    expect(r.said()).toMatch(/took \d+ MiB of memory, and what it holds for any one sandbox does not explain that \(.*a hint and no verdict: .*\)\. It ends/)
  })

  it('after such an end the next question is answered within two seconds of its start again, nobody is refused, and the log has a hint', async () => {
    const good = generateCertBundle('127.0.0.1', 'p9m-good'), long = `[${JSON.stringify({ Id: 'x'.repeat(1_900_000) })}]`
    let says = long
    const bad = await fakeDocker(keys, (_req, res) => { res.end(says) }), d = await fakeDocker(good, (_req, res) => { res.end('[]') })
    closers.push(() => { bad.close(); d.close() })
    const r = await start({ 'p9m-bad': bad.port, 'p9m-good': d.port })
    for (let i = 0; i < 3; i++) expect((await ask(r, 'p9m-bad')).line).toEqual({ ok: true })
    says = '["EAT"]'
    await ask(r, 'p9m-bad')
    expect(await r.end).toBe('SIGKILL')
    expect(r.said()).toMatch(/a hint and no verdict: p9m-bad \d+ MiB\)/)
    // Docker starts it a tenth of a second later; the web beside it stayed
    const from = performance.now(), again = await readerProcess(dir), started = performance.now() - from
    closers.push(() => { again.child.kill('SIGKILL'); return again.end })
    const askGood = async (name: string, k: CertBundle) => {
      const s = net.connect(again.ops)
      s.write(`${JSON.stringify({ op: 'apps', args: {}, ...askedOf(name, k) })}\n`)
      return text(s)
    }
    expect(await askGood('p9m-good', good)).toBe('{"ok":true}\n[]\0')
    const after = performance.now() - from
    console.log('listening again after ms:', Math.round(started), 'answered after:', Math.round(after))
    says = '[]'
    const next = performance.now()
    expect(await askGood('p9m-bad', keys)).toMatch(/^\{"ok":true\}/)
    // A busy machine starts it slower, and is slower at a handshake and an answer, as this next one shows: half a second of that at most is left out
    expect(after - started - Math.min(500, performance.now() - next)).toBeLessThan(1_000)
  })

  it('who holds the most of it is the one that is blamed, if that explains it; for standing still, the one whose turn it is', async () => {
    const end = async (memoryMax: number, then: string, holds = 2 ** 40 / 1024) => {
      const file = path.join(dir, 'blamed.json')
      const script = `import { startWatchdog } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'services/inner/watchdog.mjs')).href)}
        const dog = startWatchdog({ file: ${JSON.stringify(file)}, stillMs: 1000, memoryMax: ${memoryMax} })
        dog.most('p9m-most', ${holds}); dog.sent('p9m-loud 90 MiB'); dog.turn('p9m-turn'); setTimeout(() => { ${then} }, 100); setTimeout(() => {}, 20000)`
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'ignore' })
      await new Promise(r => child.once('exit', r))
      const { [Object.keys(readBlamed(file))[0]]: b, ...others } = readBlamed(file)
      const names = Object.keys(readBlamed(file))
      fs.rmSync(file, { force: true })
      return [child.signalCode, names, b?.count, others]
    }
    expect(await end(1024, '')).toEqual(['SIGKILL', ['p9m-most'], 1, {}])
    // It holds much, and most of the memory went elsewhere: nobody is blamed for that
    expect(await end(1024, 'globalThis.x = Buffer.alloc(200 * 1024 * 1024, 1)', 0)).toEqual(['SIGKILL', [], undefined, {}])
    expect(await end(2 ** 40, 'for (;;);')).toEqual(['SIGKILL', ['p9m-turn'], 1, {}])
  })

  it('a process that stood still as a whole (a suspended machine) blames nobody', async () => {
    const r = await start({ 'p9m-bad': await docker('[]') })
    r.child.kill('SIGSTOP')
    await new Promise(done => setTimeout(done, 7_000))
    r.child.kill('SIGCONT')
    await new Promise(done => setTimeout(done, 1_500))
    expect((await ask(r, 'p9m-bad')).line).toEqual({ ok: true })
    expect([r.child.exitCode, r.child.signalCode, fs.existsSync(r.blamed)]).toEqual([null, null, false])
  })

  it('told to stop, it does', async () => {
    const r = await start({})
    r.child.kill('SIGTERM')
    expect(await r.end).toBe(0)
  })
})
