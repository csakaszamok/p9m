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

  /** A viewer of each one's logs, and its lists asked for all the time, in so many loops with a pause between; ended: what broke or was refused */
  function view(ask: (op: string, name: string, owner: string, args?: object) => net.Socket, names: string[], ownerOf: (i: number) => string, o: { tail: number; ops: string[]; loops: number; pause: number }) {
    const seen = { ended: [] as string[], lines: {} as Record<string, number>, lists: 0, over: false }
    closers.push(() => { seen.over = true })
    for (const [i, name] of names.entries()) {
      const s = ask('logs', name, ownerOf(i), { tail: o.tail, follow: true })
      closers.push(() => s.destroy())
      seen.lines[name] = 0
      let last = ''
      s.on('data', (c: Buffer) => { last = String(c).slice(-300); for (let at = c.indexOf(10); at >= 0; at = c.indexOf(10, at + 1)) seen.lines[name]++ })
      s.once('close', () => { if (!seen.over) seen.ended.push(`logs ${name}: ${last}`) })
      for (let l = 0; l < o.loops; l++) void (async () => {
        while (!seen.over) {
          for (const op of o.ops) {
            const said = await text(ask(op, name, ownerOf(i))).catch(() => 'broke')
            if (seen.over) return
            seen.lists++
            if (!said.startsWith('{"ok":true}')) seen.ended.push(`${op} ${name}: ${said.slice(0, 100)}`)
          }
          await wait(o.pause)
        }
      })()
    }
    return seen
  }

  // Nobody does anything odd: many people look at their own at once. least: what each sandbox's viewer has by the end
  const OWNERS = (n: number) => (i: number) => `u${i % n}@x.test`
  const PEOPLE: Array<[string, number, (i: number) => string, number, number, number, number]> = [
    ['ten owners', 10, OWNERS(10), 200, 1, 3000, 100],
    ['four owners', 10, OWNERS(4), 1000, 1, 3000, 0],
    // Its lists come before its logs, and are not all it gets
    ['one owner, with lists without a pause', 1, OWNERS(1), 1000, 2, 50, 1000],
    ...process.env.CROWD_S ? [
      ['eight owners', 8, OWNERS(8), 200, 1, 3000, 100], ['nine owners', 9, OWNERS(9), 100, 1, 3000, 100],
      ['three of one owner beside seven others', 10, (i: number) => i < 7 ? `u${i}@x.test` : 'ann@x.test', 1000, 1, 3000, 0],
    ] as Array<[string, number, (i: number) => string, number, number, number, number]> : [],
  ]
  it.each(PEOPLE)('%s, %i honest sandboxes of 100 containers: nothing ends, nobody is named', async (whose, n, ownerOf, tail, loops, pause, least) => {
    const names = HOSTILE.slice(0, n), { r, ask, wrote } = await start(names, 'lines', names)
    let most = 0
    const watch = setInterval(() => { try { most = Math.max(most, r.memory()) } catch { /* it ended */ } }, 50)
    closers.push(() => clearInterval(watch))
    const seen = view(ask, names, ownerOf, { tail, ops: ['containers'], loops, pause })
    await wait(Math.max(SECONDS, 20) * 1000)
    seen.over = true
    const cut = wrote.dockers.split('CUT').length - 1, named = r.said().split('\n').filter(l => l.includes('p9m-bad'))
    console.log('PEOPLE', whose, n, tail, 'memory', Math.round(most), 'lists', seen.lists, 'lines', JSON.stringify(Object.values(seen.lines)), 'cut', cut, 'ended', seen.ended.length, seen.ended.slice(0, 3).join(' | '), named.join(' | ').slice(0, 400), r.child.signalCode ?? 'lives')
    expect([r.child.exitCode, r.child.signalCode, fs.existsSync(r.blamed)]).toEqual([null, null, false])
    expect([seen.ended, cut, named]).toEqual([[], 0, []])
    // Beside the whole suite the last ones' logs may not be open yet
    if (process.env.CROWD_S || n === 1) expect(Math.min(...Object.values(seen.lines))).toBeGreaterThan(least)
  }, 200_000)

  // What one user with many containers looks at: no share is a reason to end any of it
  it.each(process.env.CROWD_S ? [[10, 100, 0], [3, 1000, 0], [3, 100, 6]] : [[3, 1000, 0]])('one owner, %i sandboxes of 100 containers, a viewer each with %i lines of the past, beside %i hostile ones: nothing of theirs ends, no list is refused', async (n, tail, beside) => {
    const names = HOSTILE.slice(0, n), hostile = HOSTILE.slice(n, n + beside), { r, ask, wrote } = await start([...names, ...hostile], 'lines', names)
    let most = 0
    const watch = setInterval(() => { try { most = Math.max(most, r.memory()) } catch { /* it ended */ } }, 50)
    closers.push(() => clearInterval(watch))
    const seen = view(ask, names, ONE, { tail, ops: ['containers', 'volumes', 'apps'], loops: 1, pause: 500 }), { ended, lines } = seen
    for (const [i, name] of hostile.entries()) for (let v = 0; v < 5; v++) void (async () => {
      while (!seen.over) {
        const s = ask('logs', name, `mal${i % 3}@x.test`, { tail: 1000, follow: true })
        s.resume()
        await new Promise(done => s.once('close', done))
        await wait(50)
      }
    })()
    // Three hundred logs are open for an owner (logs.ts), each with its past; beside others who have theirs, some
    const least = (beside ? 20 : 300) * tail
    const all = () => Object.values(lines).reduce((a, b) => a + b), from = Date.now()
    await wait(Math.max(SECONDS, 15) * 1000)
    while (all() <= least && !ended.length && Date.now() - from < 120_000) await wait(100)
    const cut = wrote.dockers.split('CUT').length - 1
    seen.over = true
    console.log('HONEST', n, tail, beside, 'after s', Math.round((Date.now() - from) / 1000), 'memory', Math.round(most), 'lists', seen.lists, 'lines', JSON.stringify(Object.values(lines)), 'cut', cut, 'ended', ended.length, ended.slice(0, 3).join(' | '), r.child.signalCode ?? 'lives')
    expect([r.child.exitCode, r.child.signalCode, fs.existsSync(r.blamed)]).toEqual([null, null, false])
    expect([ended, cut]).toEqual([[], 0])
    expect(all()).toBeGreaterThan(least)
  }, 200_000)
})
