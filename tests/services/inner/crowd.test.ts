import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { text } from 'node:stream/consumers'
import { pathToFileURL } from 'node:url'
import { generateCertBundle, type CertBundle } from '../../../services/tls'
import type { Orders } from '../../helpers/crowd'
import { fakeDocker } from '../../helpers/fakeInnerDocker'
import { ROOT } from '../../helpers/importGraph'
import { askedOf } from '../../helpers/reader'
import { readerProcess } from '../../helpers/readerProcess'

/**
 * What several sandboxes can do to the reader together, over many turns and streams, when each keeps to the limits of
 * one: the reader lives, blames nobody else, and a quiet sandbox beside them hardly waits. CROWD_S: for how long,
 * then every mixture is tried
 */
const SECONDS = Number(process.env.CROWD_S ?? 10)
const wait = (ms: number) => new Promise(r => setTimeout(r, ms))
const HOSTILE = Array.from({ length: 10 }, (_, i) => `p9m-bad${i}`)
const closers: Array<() => unknown> = []
afterEach(async () => { while (closers.length) await closers.pop()!() })

/** Beside the whole suite a time says little: there only that nobody waits for good. Exact when it is measured */
const SLACK = process.env.CROWD_S ? 1 : 8

describe.skipIf(process.platform !== 'linux')('a crowd of hostile sandboxes', { timeout: (SECONDS + 60) * 1000 }, () => {
  let keys: CertBundle
  beforeAll(() => { keys = generateCertBundle('127.0.0.1', 'p9m-quiet', 2048, HOSTILE) }, 60_000)

  async function start(names: string[], what: Orders['what'], honest?: string[]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crowd-'))
    closers.push(() => { fs.rmSync(dir, { recursive: true, force: true }) })
    const r = await readerProcess(dir)
    closers.push(() => { r.child.kill('SIGKILL'); return r.end })
    /** What the ones beside it wrote */
    const wrote = { dockers: '', web: '' }
    const beside = async (orders: Orders): Promise<Record<string, number>> => {
      const file = path.join(dir, `${orders.role}.json`)
      fs.writeFileSync(file, JSON.stringify(orders))
      const child = spawn(process.execPath, ['--no-warnings', '--experimental-transform-types', '--import', pathToFileURL(path.join(ROOT, 'tests/helpers/readerHooks.mjs')).href, path.join(ROOT, 'tests/helpers/crowd.ts'), file], { cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'] })
      closers.push(() => { child.kill('SIGKILL') })
      child.stdout.on('data', c => { wrote[orders.role] += c })
      await vi.waitFor(() => expect(wrote[orders.role]).toMatch(/^READY .*\n/m), 30_000)
      return JSON.parse(/^READY (.*)$/m.exec(wrote[orders.role])![1]) as Record<string, number>
    }
    const line = `2026-10-02T09:00:01Z hello\n`
    const quiet = await fakeDocker(keys, (req, res) => {
      if (req.url!.includes('/logs')) return void res.write(line)
      if (req.url!.includes('/exec')) return void res.end('{"Id":"x"}')
      res.end(JSON.stringify(Array.from({ length: req.url!.includes('all=') ? 100 : 3 }, (_, i) => ({ Id: i.toString(16).padStart(64, '0'), Names: [`/q${i}`], State: 'running', Labels: { a: 'x'.repeat(1000) } }))))
    })
    closers.push(() => quiet.close())
    const orders: Orders = { role: 'dockers', what, keys, web: r.web, ports: {}, names, honest }
    const ports = await beside(orders)
    await beside({ ...orders, role: 'web', ports: { ...ports, 'p9m-quiet': quiet.port } })
    const ask = (op: string, name: string, owner: string, args: object = {}) => {
      const s = net.connect(r.ops)
      s.on('error', () => {})
      s.write(`${JSON.stringify({ op, args, ...askedOf(name, keys, owner) })}\n`)
      return s
    }
    return { r, ask, wrote }
  }

  /** Until it says so, or its end; in ms */
  const until = (s: net.Socket, says: RegExp | null) => new Promise<number>(done => {
    const from = performance.now()
    let got = ''
    const on = (c: Buffer) => { got += c; if (says?.test(got)) over() }
    const over = () => { clearTimeout(t); s.off('data', on); s.off('close', over); done(performance.now() - from) }
    const t = setTimeout(over, 20_000)
    s.on('data', on); s.once('close', over)
  })

  const ONE = () => 'eve@x.test', THREE = (i: number) => `eve${i % 3}@x.test`
  const CASES: Array<[Orders['what'], number, string, (i: number) => string]> = process.env.CROWD_S
    ? (['lines', 'lists', 'all', 'json', 'names'] as const).flatMap(what => [3, 10].flatMap(n => [[what, n, 'one owner', ONE], [what, n, 'three owners', THREE]] as Array<[typeof what, number, string, (i: number) => string]>))
    : [['lines', 3, 'three owners', THREE], ['lists', 10, 'one owner', ONE], ['all', 10, 'three owners', THREE], ['json', 10, 'three owners', THREE]]
  /** What is asked of a hostile one all the time, beside its logs */
  const ASKED: Partial<Record<Orders['what'], string[]>> = { lists: ['containers', 'volumes', 'apps', 'apps'], all: ['containers', 'volumes', 'apps', 'apps'], json: ['containers', 'volumes', 'apps'] }
  it.each(CASES)('%s, from %i sandboxes of %s: the reader lives, and a quiet sandbox gets its list, its log and its echo', async (what, n, whose, ownerOf) => {
    const names = HOSTILE.slice(0, n), { r, ask } = await start(names, what)
    let over = false
    closers.push(() => { over = true })
    /** Asked for again whenever it ends; read as fast as it comes */
    const again = async (op: string, name: string, owner: string, args: () => object = () => ({})) => {
      while (!over && r.child.exitCode === null && r.child.signalCode === null) {
        const s = ask(op, name, owner, args())
        s.resume()
        await new Promise(done => s.once('close', done))
        await wait(50)
      }
    }
    for (const [i, name] of names.entries()) {
      const owner = ownerOf(i)
      if (what !== 'lists' && what !== 'json') for (let v = 0; v < 5; v++) void again('logs', name, owner, () => ({ tail: 1000, follow: true }))
      for (const op of ASKED[what] ?? []) void again(op, name, owner)
      if (what === 'all') void again('shell', name, owner, () => ({ id: crypto.randomUUID(), container: 'c1', cols: 80, rows: 24 }))
    }
    let most = 0
    const watch = setInterval(() => { try { most = Math.max(most, r.memory()) } catch { /* it ended */ } }, 50)
    closers.push(() => clearInterval(watch))
    const took: Record<'list' | 'line' | 'echo', number[]> = { list: [], line: [], echo: [] }
    const sh = ask('shell', 'p9m-quiet', 'ann@x.test', { id: crypto.randomUUID(), container: 'web', cols: 80, rows: 24 })
    closers.push(() => sh.destroy())
    let shellSaid = ''
    sh.on('data', c => { shellSaid = (shellSaid + c).slice(0, 200) })
    const opened = Math.round(await until(sh, /\{"ok":true\}\n/))
    const end = Date.now() + SECONDS * 1000
    for (let i = 0; Date.now() < end && r.child.signalCode === null; i++) {
      took.list.push(await until(ask('containers', 'p9m-quiet', 'ann@x.test'), null))
      const logs = ask('logs', 'p9m-quiet', 'ann@x.test', { tail: 1, follow: true })
      took.line.push(await until(logs, /hello/))
      logs.destroy()
      sh.write(`<${i}>`)
      took.echo.push(await until(sh, new RegExp(`<${i}>`)))
      await wait(100)
    }
    over = true
    const said = Object.fromEntries(Object.entries(took).map(([k, v]) => [k, { n: v.length, middle: Math.round(v.sort((a, b) => a - b)[v.length >> 1]), longest: Math.round(v.at(-1)!) }]))
    console.log('CROWD', what, n, whose, JSON.stringify(said), 'memory', Math.round(most), 'terminal after', opened, sh.destroyed ? shellSaid : '', r.child.signalCode ?? 'lives', r.said().split('\n').slice(1).join(' | ').slice(0, 600))
    expect([r.child.exitCode, r.child.signalCode, fs.existsSync(r.blamed)]).toEqual([null, null, false])
    // The machine that runs this has other work too: the middle is what counts, the longest only has an end
    expect(said.list.middle).toBeLessThan(1000 * SLACK)
    // Half a second of it is for the first lines of all containers to come together (logs.ts)
    expect(said.line.middle).toBeLessThan(1500 * SLACK)
    expect(said.echo.middle).toBeLessThan(500 * SLACK)
    expect(Math.max(...took.list, ...took.line, ...took.echo)).toBeLessThan(15_000)
  })

  // What one user with many containers looks at: no share is a reason to end any of it
  it.each(process.env.CROWD_S ? [[10, 100, 0], [3, 1000, 0], [3, 100, 6]] : [[3, 1000, 0]])('one owner, %i sandboxes of 100 containers, a viewer each with %i lines of the past, beside %i hostile ones: nothing of theirs ends, no list is refused', async (n, tail, beside) => {
    const names = HOSTILE.slice(0, n), hostile = HOSTILE.slice(n, n + beside), { r, ask, wrote } = await start([...names, ...hostile], 'lines', names)
    let most = 0, over = false
    const watch = setInterval(() => { try { most = Math.max(most, r.memory()) } catch { /* it ended */ } }, 50)
    closers.push(() => { over = true; clearInterval(watch) })
    for (const [i, name] of hostile.entries()) for (let v = 0; v < 5; v++) void (async () => {
      while (!over) {
        const s = ask('logs', name, `mal${i % 3}@x.test`, { tail: 1000, follow: true })
        s.resume()
        await new Promise(done => s.once('close', done))
        await wait(50)
      }
    })()
    const ended: string[] = [], lines: Record<string, number> = {}
    let lists = 0
    for (const name of names) {
      const s = ask('logs', name, ONE(), { tail, follow: true })
      closers.push(() => s.destroy())
      lines[name] = 0
      let last = ''
      s.on('data', (c: Buffer) => { last = String(c).slice(-300); for (let at = c.indexOf(10); at >= 0; at = c.indexOf(10, at + 1)) lines[name]++ })
      s.once('close', () => { if (!over) ended.push(`logs ${name}: ${last}`) })
      void (async () => {
        while (!over) {
          for (const op of ['containers', 'volumes', 'apps']) {
            const said = await text(ask(op, name, ONE())).catch(() => 'broke')
            if (over) return
            lists++
            if (!said.startsWith('{"ok":true}')) ended.push(`${op} ${name}: ${said.slice(0, 100)}`)
          }
          await wait(500)
        }
      })()
    }
    // Three hundred logs are open for an owner (logs.ts), each with its past
    const all = () => Object.values(lines).reduce((a, b) => a + b), from = Date.now()
    await wait(Math.max(SECONDS, 15) * 1000)
    while (all() <= 300 * tail && !ended.length && Date.now() - from < 120_000) await wait(100)
    const cut = wrote.dockers.split('CUT').length - 1
    over = true
    console.log('HONEST', n, tail, beside, 'after s', Math.round((Date.now() - from) / 1000), 'memory', Math.round(most), 'lists', lists, 'lines', JSON.stringify(Object.values(lines)), 'cut', cut, 'ended', ended.length, ended.slice(0, 3).join(' | '), r.child.signalCode ?? 'lives')
    expect([r.child.exitCode, r.child.signalCode, fs.existsSync(r.blamed)]).toEqual([null, null, false])
    expect([ended, cut]).toEqual([[], 0])
    expect(all()).toBeGreaterThan(300 * tail)
  }, 200_000)
})
