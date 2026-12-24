import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IncomingMessage, ServerResponse } from 'node:http'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import v8 from 'node:v8'
import vm from 'node:vm'
import type { LogEvent } from '../../../services/innerTypes'
import { checked, SYSTEM_OPS } from '../../../services/executor/checks'
import { createSocketExecutor } from '../../../services/executor/client'
import { systemCaller } from '../../../services/executor/index'
import { createInProcessExecutor } from '../../../services/executor/inProcess'
import { createCarry, InnerError } from '../../../services/inner/carry'
import { dropPool, setDial } from '../../../services/inner/docker'
import { containersFrom, followLogs, LINES_IN_TURN, logsOf, STREAMS_MAX, VIEWERS_MAX, type FollowOptions, type LogContainer } from '../../../services/inner/logs'
import type { Executor } from '../../../services/executor/ops'
import { startExecutorServer, type CallRecord } from '../../../services/executor/server'
import type { Caller, SystemTask } from '../../../services/executor/types'
import { PROOF_SECONDS } from '../../../services/login/seal'
import { NO_DOCKER } from '../../../services/noDocker'
import { forgetSandboxDir } from '../../../services/sandboxPaths'
import { generateCertBundle, type CertBundle } from '../../../services/tls'
import { fakeCarrier, fakeDocker, type FakeDocker } from '../../helpers/fakeInnerDocker'
import { testProofs } from '../../helpers/proofs'
import { askedOf, startTestReader } from '../../helpers/reader'
import { testSocket } from '../../helpers/testSocket'

const wait = (ms: number) => new Promise(r => setTimeout(r, ms))
const frame = (stream: 1 | 2, s: string | Buffer) => {
  const b = Buffer.from(s as string), h = Buffer.alloc(8)
  h[0] = stream; h.writeUInt32BE(b.length, 4)
  return Buffer.concat([h, b])
}
const at = (s: number, text: string) => `2026-10-02T09:00:${String(s).padStart(2, '0')}Z ${text}\n`
const text = (e: LogEvent) => 'line' in e ? `${e.container}:${e.stream}:${e.line}` : `# ${e.container ? `${e.container} ` : ''}${e.note}`

const WEB: LogContainer = { id: 'a'.repeat(64), name: 'web' }, DB: LogContainer = { id: 'b'.repeat(64), name: 'db' }

/** A sandbox's Docker in memory */
function fake(initial: LogContainer[]) {
  let containers = initial, failing = false
  const streams = new Map<string, PassThrough>()
  const calls: Array<[string, { follow: boolean; tail?: number; since?: number }]> = []
  const nameOf = (id: string) => [WEB, DB].find(c => c.id === id)?.name ?? id
  const source = {
    list: vi.fn(async () => { if (failing) throw new Error('connect ECONNREFUSED'); return containers }),
    logs: vi.fn(async (id: string, o: { follow: boolean; tail?: number; since?: number }) => {
      calls.push([nameOf(id), o])
      const s = new PassThrough()
      streams.set(nameOf(id), s)
      return s
    }),
  }
  return { source, streams, calls, set: (c: LogContainer[]) => { containers = c }, fail: () => { failing = true } }
}
const running: Array<{ stop(): void }> = []
function run(f: ReturnType<typeof fake>, o: Partial<FollowOptions> = {}) {
  const events: LogEvent[] = []
  const h = followLogs(f.source as never, e => events.push(e), { tail: 100, follow: true, relistMs: 1e9, settleMs: 0, ...o })
  running.push(h)
  return { events, h, texts: () => events.map(text) }
}
afterEach(() => { while (running.length) running.pop()!.stop() })

describe('followLogs', () => {
  it('opens the last lines of every container and gives the first ones in time order', async () => {
    const f = fake([WEB, DB])
    const { h, texts } = run(f, { settleMs: 60 })
    await h.ready
    expect(f.calls).toEqual([['web', { follow: true, tail: 100 }], ['db', { follow: true, tail: 100 }]])
    f.streams.get('web')!.write(frame(1, at(2, 'GET /')))
    f.streams.get('db')!.write(frame(2, '2026-10-02T09:00:01.5Z ready\n'))
    await vi.waitFor(() => expect(texts()).toEqual(['# following', 'db:err:ready', 'web:out:GET /']))
    f.streams.get('web')!.write(frame(1, at(0, 'late but live')))
    await vi.waitFor(() => expect(texts().at(-1)).toBe('web:out:late but live')) // after the start: as they come
  })

  it('picks up a new container, tells of one that went, and goes on with a broken log from where it was', async () => {
    const f = fake([WEB])
    const { h, texts } = run(f)
    await h.ready
    f.streams.get('web')!.write(frame(1, at(5, 'hi')))
    await vi.waitFor(() => expect(texts()).toContain('web:out:hi'))
    f.streams.get('web')!.destroy(new Error('socket hang up'))
    await wait(20)
    f.set([WEB, DB])
    await h.relist()
    expect(f.calls.slice(1)).toEqual([['web', { follow: true, since: Date.parse('2026-10-02T09:00:05Z') / 1000 + 0.001 }], ['db', { follow: true, tail: 100 }]])
    f.set([DB])
    await h.relist()
    // Its last lines may still be on their way
    expect(texts()).not.toContain('# web stopped')
    f.streams.get('web')!.end(frame(1, at(6, 'the last one')))
    await vi.waitFor(() => expect(texts().slice(-2)).toEqual(['web:out:the last one', '# web stopped']))
    expect(f.streams.get('web')!.destroyed).toBe(true)
    f.streams.get('db')!.write(frame(1, at(6, 'still here')))
    await vi.waitFor(() => expect(texts().at(-1)).toBe('db:out:still here'))
  })

  it('says when there are no apps yet, once, and follows them when they come', async () => {
    const f = fake([])
    const { h, texts } = run(f)
    await h.ready
    await h.relist()
    expect(texts()).toEqual(['# no apps running in this sandbox yet'])
    f.set([WEB])
    await h.relist()
    expect(texts().at(-1)).toBe('# following')
  })

  it('ends with error when its Docker cannot be reached at the start, with stopped when it goes later', async () => {
    const none = fake([WEB]); none.fail()
    const first = run(none)
    await first.h.done
    expect(first.events).toEqual([{ status: 'error', note: 'cannot reach the apps in this sandbox right now' }])
    const f = fake([WEB, DB])
    const { events, h } = run(f)
    await h.ready
    f.fail()
    await h.relist()
    await h.done
    expect(events.at(-1)).toEqual({ status: 'stopped', note: 'stopped following: the sandbox is asleep or stopped' })
    expect([...f.streams.values()].map(s => s.destroyed)).toEqual([true, true])
  })

  it('stop() closes every log and tells nothing after', async () => {
    const f = fake([WEB])
    const { events, h } = run(f)
    await h.ready
    const n = events.length
    f.streams.get('web')!.write(frame(1, at(0, 'after')))
    h.stop()
    await h.done
    await wait(20)
    expect([events.length, f.streams.get('web')!.destroyed]).toEqual([n, true])
  })

  it('one that does not answer holds up neither the others nor the next list', async () => {
    const f = fake([WEB])
    let answer!: (s: PassThrough) => void
    f.source.logs.mockImplementationOnce(() => new Promise<PassThrough>(r => { answer = r }))
    const { h, texts } = run(f)
    await h.ready
    f.set([WEB, DB])
    await h.relist()
    expect(f.calls.map(c => c[0])).toEqual(['db']) // web is not asked a second time meanwhile
    const late = new PassThrough()
    late.write(frame(1, at(1, 'at last')))
    answer(late)
    await vi.waitFor(() => expect(texts()).toContain('web:out:at last'))
  })

  it('a quiet container whose log did not begin in 30 s is asked for again, and is not taken for a broken one', async () => {
    const f = fake([WEB])
    const { h, texts } = run(f, { now: () => 0 })
    f.source.logs.mockRejectedValue(new InnerError('too slow', 'p9m-a'))
    await h.ready
    for (let i = 0; i < 5; i++) { await wait(5); await h.relist() }
    expect(f.source.logs).toHaveBeenCalledTimes(6)
    expect(texts()).toEqual(['# following'])
  })

  it('a log that breaks at once, again and again, is asked for less and less often; one that lasted, at once', async () => {
    const f = fake([WEB])
    let now = 0
    const { h } = run(f, { now: () => now })
    await h.ready
    const asked: number[] = []
    for (let s = 5; s <= 120; s += 5) {
      f.streams.get('web')!.destroy()
      await wait(5)
      now = s * 1000
      const before = f.calls.length
      await h.relist()
      if (f.calls.length > before) asked.push(s)
    }
    expect(asked).toEqual([5, 10, 20, 40, 70, 100])
    now = 200_000
    f.streams.get('web')!.destroy()
    await wait(5)
    await h.relist()
    expect(f.calls).toHaveLength(8)
  })

  it('a place it had is kept for a container that starts again, also when others wait for one; not for ever', async () => {
    const f = fake([WEB, DB])
    let free = 2
    // As with owners near their share: what is given back is nobody's to take again
    const place = () => { if (!free) return null; free--; let held = true; return () => { if (held) back++; held = false } }
    let back = 0
    const { h } = run(f, { place, keptMs: 300 })
    await h.ready
    f.set([WEB]); f.streams.get('db')!.end()
    await vi.waitFor(() => expect(f.streams.get('db')!.destroyed).toBe(true))
    await h.relist()
    f.set([WEB, { id: 'c'.repeat(64), name: 'db' }])
    await h.relist()
    expect(f.calls).toHaveLength(3)
    expect(back).toBe(0)
    f.set([WEB]); f.streams.get('c'.repeat(64))!.end()
    await vi.waitFor(() => expect(back).toBe(1), 3000)
    h.stop()
    await vi.waitFor(() => expect(back).toBe(2))
  })

  it('stopped, it gives back the places it kept', async () => {
    const f = fake([WEB])
    let back = 0
    const { h } = run(f, { place: () => () => { back++ } })
    await h.ready
    f.streams.get('web')!.end()
    await vi.waitFor(() => expect(f.streams.get('web')!.destroyed).toBe(true))
    expect(back).toBe(0)
    h.stop()
    expect(back).toBe(1)
  })

  it('more containers than there are places: says so, and follows the others when one goes', async () => {
    const f = fake([WEB, DB])
    let free = 1
    const { h, texts } = run(f, { place: () => { if (!free) return null; free--; let held = true; return () => { if (held) free++; held = false } } })
    await h.ready
    await h.relist()
    expect(texts()).toEqual(['# following 1 of 2 containers: 1 more are not shown'])
    f.set([DB])
    f.streams.get('web')!.end()
    await h.relist()
    await vi.waitFor(() => expect(f.streams.get('web')!.destroyed).toBe(true))
    await h.relist()
    expect([f.calls.map(c => c[0]), texts().at(-1)]).toEqual([['web', 'db'], '# following'])
  })

  it('a container with a terminal has no frames: its text is read as it is', async () => {
    const f = fake([WEB])
    const { h, texts } = run(f)
    await h.ready
    f.streams.get('web')!.write(at(1, 'hello').replace(/\n$/, '\r\n'))
    await vi.waitFor(() => expect(texts()).toContain('web:out:hello'))
  })

  it('a flood in the first moment is not held back in memory', async () => {
    const f = fake([WEB])
    const { h, texts } = run(f, { settleMs: 1e6 })
    await h.ready
    for (let i = 0; i < 2500; i++) f.streams.get('web')!.write(frame(1, at(0, 'x'.repeat(1000))))
    await vi.waitFor(() => expect(texts().length).toBeGreaterThan(2000), 10_000)
  })

  it('not followed: ends when all is told, in time order; at its time also without the rest', async () => {
    const f = fake([WEB, DB])
    const { h, texts } = run(f, { follow: false, tail: 5 })
    await h.ready
    expect(f.calls.map(c => c[1])).toEqual([{ follow: false, tail: 5 }, { follow: false, tail: 5 }])
    f.streams.get('web')!.end(frame(1, at(2, 'two')))
    f.streams.get('db')!.end(frame(1, at(1, 'one')))
    await h.done
    expect(texts()).toEqual(['db:out:one', 'web:out:two'])

    const g = fake([WEB, DB])
    const late = run(g, { follow: false, onceMs: 100 })
    await late.h.ready
    g.streams.get('web')!.end(frame(1, at(2, 'two')))
    await late.h.done
    expect(late.texts()).toEqual(['web:out:two', '# not every log could be read in time'])

    const none = run(fake([]), { follow: false })
    await none.h.done
    expect(none.texts()).toEqual(['# no apps running in this sandbox yet'])
  })
})

describe('followLogs, to the end of each log', () => {
  const wrote = (f: ReturnType<typeof fake>, n: string, ...lines: string[]) => { for (const l of lines) f.streams.get(n)!.write(frame(1, l)) }

  it('a container that ended is read to its last line, for a few seconds at most', async () => {
    const f = fake([WEB, DB])
    const { h, texts } = run(f, { lastMs: 200 })
    await h.ready
    f.set([])
    await h.relist()
    wrote(f, 'web', at(1, 'its last words')); f.streams.get('web')!.end()
    await vi.waitFor(() => expect(texts()).toContain('# web stopped'))
    expect(texts().indexOf('web:out:its last words')).toBe(texts().indexOf('# web stopped') - 1)
    // One that goes on although its container is gone
    expect(texts()).not.toContain('# db stopped')
    await vi.waitFor(() => expect(texts()).toContain('# db stopped'))
    expect(f.streams.get('db')!.destroyed).toBe(true)
  })

  it('the first lines are in the order of their time also when one log opens late; one that does not open is waited for a few seconds', async () => {
    const f = fake([WEB, DB])
    let answer!: (s: PassThrough) => void
    f.source.logs.mockImplementationOnce(() => new Promise<PassThrough>(r => { answer = r }))
    const { h, texts } = run(f, { settleMs: 50 })
    await h.ready
    wrote(f, 'db', at(2, 'second'))
    await wait(700)
    expect(texts()).toEqual(['# following'])
    const late = new PassThrough()
    late.write(frame(1, at(1, 'first')))
    answer(late)
    await vi.waitFor(() => expect(texts()).toEqual(['# following', 'web:out:first', 'db:out:second']))

    const g = fake([WEB, DB])
    g.source.logs.mockImplementationOnce(() => new Promise<PassThrough>(() => {}))
    const never = run(g, { settleMs: 50 }), from = performance.now()
    await never.h.ready
    wrote(g, 'db', at(2, 'second'))
    await vi.waitFor(() => expect(never.texts()).toContain('db:out:second'), 6000)
    expect(performance.now() - from).toBeLessThan(5000)
  })

  it('what is no log is let go at its first impossible frame', async () => {
    const f = fake([WEB])
    const { h } = run(f)
    await h.ready
    const s = f.streams.get('web')!
    s.write(frame(1, at(1, 'fine')))
    s.write(Buffer.from([1, 0, 0, 0, 255, 255, 255, 255]))
    await vi.waitFor(() => expect(s.destroyed).toBe(true))
  })

  it('without follow, one that broke off in the middle is not taken for told', async () => {
    const f = fake([WEB, DB])
    const { h, texts } = run(f, { follow: false })
    await h.ready
    f.streams.get('db')!.end(frame(1, at(1, 'all of it')))
    f.streams.get('web')!.write(frame(1, at(2, 'a part')))
    await wait(20)
    f.streams.get('web')!.destroy(new Error('reset'))
    await h.done
    expect(texts()).toEqual(['db:out:all of it', 'web:out:a part', '# the logs of 1 containers could not be read to their end'])
  })

  it('gone before anybody listened to it: closed like any other', async () => {
    const f = fake([WEB])
    f.source.logs.mockImplementationOnce(async () => { const s = new PassThrough(); s.destroy(); await wait(5); return s })
    const { h, texts } = run(f, { follow: false })
    await h.done
    expect(texts()).toEqual(['# the logs of 1 containers could not be read to their end'])
  })

  it('at most 1000 lines in a turn, none lost, and nothing more is read meanwhile', async () => {
    const f = fake([WEB]), turns: Array<() => void> = []
    const { h, events } = run(f, { turn: work => { turns.push(work) } })
    await h.ready
    const s = f.streams.get('web')!, lines = () => events.filter(e => 'line' in e).length
    await wait(10)
    s.write(frame(1, '\n'.repeat(3500)))
    const seen: Array<[number, boolean]> = []
    for (;;) {
      await wait(5)
      seen.push([lines(), s.isPaused()])
      const next = turns.shift()
      if (!next) break
      next()
    }
    expect(seen).toEqual([[LINES_IN_TURN, true], [2 * LINES_IN_TURN, true], [3 * LINES_IN_TURN, true], [3500, false]])
  })
})

describe('what waits for the viewers', () => {
  const asked = (i: number) => ({ name: `p9m-q${i}`, owner: `u${i}@x.test`, keys: { ca: '', cert: '', key: '' } })
  /** A viewer that reads nothing; its log */
  async function idle(i: number) {
    const s = new PassThrough({ highWaterMark: 1 << 24 }), gone = new AbortController()
    closers.push(() => gone.abort())
    const events = await logsOf(asked(i), FOLLOW, gone.signal, () => ({ list: async () => [WEB], logs: async () => s }))
    await wait(1)
    return { s, events }
  }
  const some = (n: number) => Buffer.concat(Array.from({ length: n }, () => frame(1, at(1, 'x'.repeat(8000)))))

  it('all together at most what the ledger allows: past that the one with the most is ended, the others go on', async () => {
    // Each stops being read for at 1 MiB; what came in the same piece still counts
    const viewers: Array<Awaited<ReturnType<typeof idle>>> = []
    for (let i = 0; i < 54; i++) viewers.push(await idle(i))
    await wait(600)
    viewers[7].s.write(some(480))
    for (const [i, v] of viewers.entries()) if (i !== 7) v.s.write(some(420))
    await vi.waitFor(() => expect(viewers[7].s.destroyed).toBe(true), 5000)
    const ended = viewers.filter(v => v.s.destroyed).length
    expect(ended).toBeLessThan(12)
    await expect((async () => { for await (const _ of viewers[7].events); })()).rejects.toMatchObject({ status: 409, message: 'logs: not read fast enough' })
  }, 30_000)

  it('a viewer that is behind is not read for, and is ended after 5 s', async () => {
    const v = await idle(50)
    await wait(600)
    v.s.write(some(200))
    await vi.waitFor(() => expect(v.s.isPaused()).toBe(true))
    expect(v.s.destroyed).toBe(false)
    await vi.waitFor(() => expect(v.s.destroyed).toBe(true), 8000)
  }, 30_000)

  it('one that catches up is read for again', async () => {
    const v = await idle(51)
    await wait(600)
    v.s.write(some(200))
    await vi.waitFor(() => expect(v.s.isPaused()).toBe(true))
    let n = 0
    void (async () => { for await (const e of v.events) if ('line' in e) n++ })().catch(() => {})
    await vi.waitFor(() => expect([n, v.s.isPaused()]).toEqual([200, false]))
  }, 30_000)
})

/** Every kind of value JSON has, for a field that should be another */
const ODD: unknown[] = [undefined, null, 0, 7, -1.5, true, '', 'x', [], [null], [7], [[]], [{}], {}, { x: 1 }, { length: 2 }, { replace: 1 }]

describe('containersFrom, what a sandbox lists', () => {
  it('a name or a service cut out of a long text does not keep all of it', () => {
    v8.setFlagsFromString('--expose-gc')
    const gc = vm.runInNewContext('gc') as () => void, used = () => { gc(); return process.memoryUsage().heapUsed / 1024 / 1024 }
    const long = (i: number) => `/${i}${'n'.repeat(1024 * 1024)}`, list = (i: number, service?: string) => JSON.parse(JSON.stringify([{ Id: i.toString(16).padStart(64, '0'), Names: [long(i)], Labels: service ? { 'com.docker.compose.service': long(i) } : {} }])) as unknown
    const before = used(), kept = Array.from({ length: 50 }, (_, i) => containersFrom(list(i, i % 2 ? 'x' : undefined)))
    expect(used() - before).toBeLessThan(10)
    expect(kept.flat().map(c => c.name.length)).toEqual(Array(50).fill(255))
  })
  const id = 'c'.repeat(64)
  it('any field of any type: containers with an id and a name, no error', () => {
    const list = [...ODD, ...['Names', 'Labels'].flatMap(f => ODD.map((o, i) => ({ Id: String(i % 10).repeat(64), Names: ['/n'], [f]: o }))),
      ...ODD.map(o => ({ Id: id, Labels: { 'com.docker.compose.service': o } })), ...ODD.map(Id => ({ Id, Names: ['/n'] }))]
    const got = containersFrom(list)
    expect(got.length).toBe(11)
    for (const c of got) expect([c.id, typeof c.name, c.name !== '']).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/), 'string', true])
  })
  it('no list, or one without end: an error; an id that is part of an address: left out', () => {
    for (const odd of [null, {}, 'x', 7, Buffer.from('x'), Array(20_001).fill({ Id: id })]) expect(() => containersFrom(odd)).toThrow('no list')
    expect(containersFrom(['../../x', `${id}/../../info`, `${id}?x`, `${id}\r\n`, id.toUpperCase()].map(Id => ({ Id })))).toEqual([])
  })
  it('a name has a limit, and one may be asked for by its service or its own name', () => {
    const all = [{ Id: id, Names: ['/shop-web-1'], Labels: { 'com.docker.compose.service': 'web' } }, { Id: 'd'.repeat(64), Names: [`/${'x'.repeat(5000)}`] }]
    expect(containersFrom(all).map(c => c.name.length)).toEqual([3, 255])
    for (const only of ['web', 'shop-web-1']) expect(containersFrom(all, only)).toEqual([{ id, name: 'web' }])
    expect(containersFrom(all, 'shop')).toEqual([])
  })
})

// ---- The whole way: the web's client, the socket, the checks, a carried connection, a sandbox's Docker

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'inner-logs-'))
const ANN: Caller = { sub: 'ann@x.test', role: 'user', via: 'session' }, BOB: Caller = { sub: 'bob@x.test', role: 'user', via: 'session' }
const { proofs, prove, proofFor } = testProofs()
let keys: CertBundle
const ports = new Map<string, number>()
const names = new Set<string>()
const closers: Array<() => unknown> = []

function sandbox(name: string, docker = true): void {
  const dir = path.join(root, 'ann@x.test', name)
  fs.mkdirSync(path.join(dir, 'certs/client'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), `services:\n  sandbox:\n    labels:\n      p9m.owner: "ann@x.test"\n      p9m.docker: "${docker}"\n      p9m.apps: "${docker ? 'labels' : 'declared'}"\n`)
  for (const [f, v] of [['ca.pem', keys.caCert], ['cert.pem', keys.clientCert], ['key.pem', keys.clientKey]]) fs.writeFileSync(path.join(dir, 'certs/client', f), v)
  names.add(name)
}

type Answer = (req: IncomingMessage, res: ServerResponse) => void
async function theWay(list: () => unknown, logs: Answer): Promise<{ exec: Executor; docker: FakeDocker; calls: CallRecord[]; socket: string; server: { close(): Promise<void> }; asked: () => string[] }> {
  const docker = await fakeDocker(keys, (req, res) => {
    if (req.url!.startsWith('/containers/json')) return void res.end(JSON.stringify(list()))
    logs(req, res)
  })
  closers.push(() => docker.close())
  sandbox('p9m-shop')
  ports.set('p9m-shop', docker.port)
  const socket = testSocket(), calls: CallRecord[] = []
  const server = await startExecutorServer({ path: socket, exec: checked(createInProcessExecutor()), proofs, maxUpload: 1000, onCall: c => calls.push(c) })
  closers.push(() => server.close())
  return { exec: createSocketExecutor({ path: socket, proofFor }), docker, calls, socket, server, asked: () => docker.requests.filter(r => r.includes('/logs')) }
}
const listed = (...cs: LogContainer[]) => cs.map(c => ({ Id: c.id, Names: [`/shop-${c.name}-1`], Labels: { 'com.docker.compose.service': c.name }, State: 'running' }))
const many = (n: number) => listed(...Array.from({ length: n }, (_, i) => ({ id: i.toString(16).padStart(64, '0'), name: `c${i}` })))
/** Reads on; got grows */
function reading(events: AsyncIterable<LogEvent>) {
  const got: string[] = []
  const end = (async () => { try { for await (const e of events) got.push(text(e)); return 'ended' } catch (err) { return (err as Error).message } })()
  return { got, end }
}
const FOLLOW = { tail: 100, follow: true }
function watch(exec: Executor, o: { container?: string; tail: number; follow: boolean } = FOLLOW, who = ANN) {
  const gone = new AbortController()
  closers.push(() => gone.abort())
  return { gone, events: exec.logs(who, 'p9m-shop', o, gone.signal) }
}

beforeAll(() => { keys = generateCertBundle('127.0.0.1', 'p9m-shop') }, 60_000)
beforeEach(async () => {
  vi.stubEnv('SANDBOXES_DIR', root)
  const reader = await startTestReader()
  const { carry } = reader
  closers.push(() => reader.close())
  fakeCarrier(carry, ports)
})
afterEach(async () => {
  while (closers.length) await closers.pop()!()
  for (const n of names) { dropPool(n); forgetSandboxDir(n) }
  names.clear(); ports.clear()
  vi.unstubAllEnvs(); vi.restoreAllMocks()
  fs.rmSync(path.join(root, 'ann@x.test'), { recursive: true, force: true })
})
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }) })

describe('inner.logs', { timeout: 30_000 }, () => {
  it('gives the last lines of each container, then follows, and finds one started later', async () => {
    let now = listed(WEB)
    const open: ServerResponse[] = []
    const { exec, asked, calls } = await theWay(() => now, (_req, res) => { open.push(res); res.write(frame(1, at(open.length, `log ${open.length}`))) })
    const { got } = reading(await watch(exec).events)
    await vi.waitFor(() => expect(got).toEqual(['# following', 'web:out:log 1']), 5000)
    open[0].write(frame(2, at(3, 'árvíz'.repeat(3))))
    await vi.waitFor(() => expect(got.at(-1)).toBe('web:err:árvízárvízárvíz'))
    now = listed(WEB, DB)
    await vi.waitFor(() => expect(got.at(-1)).toBe('db:out:log 2'), 8000)
    expect(asked()).toEqual([WEB, DB].map(c => `GET /containers/${c.id}/logs?follow=true&stdout=true&stderr=true&timestamps=true&tail=100`))
    expect(calls.map(c => [c.op, c.status, c.target])).toEqual([['inner.logs', 200, 'p9m-shop']])
  })

  it('the viewer goes: every log\'s connection is closed within a second', async () => {
    const { exec, docker } = await theWay(() => many(5), (_req, res) => { res.write(frame(1, at(1, 'x'))) })
    const { gone, events } = watch(exec)
    const { got, end } = reading(await events)
    await vi.waitFor(() => expect(got).toHaveLength(6), 5000)
    expect(docker.open.size).toBe(6)
    gone.abort()
    expect(await end).toBe('ended')
    // The list's is kept for the next question, as after any other
    await vi.waitFor(() => expect(docker.open.size).toBe(1), 1000)
  })

  it('the web is cut off, or the executor closes: the logs\' connections go too', async () => {
    const { exec, docker, server } = await theWay(() => many(3), (_req, res) => { res.write(frame(1, at(1, 'x'))) })
    const { got, end } = reading(await watch(exec).events)
    await vi.waitFor(() => expect(got).toHaveLength(4), 5000)
    await server.close()
    expect(await end).not.toBe('ended')
    await vi.waitFor(() => expect(docker.open.size).toBe(1), 1000)
  })

  it('a viewer that does not read is ended before 4 MiB wait for it, and the executor\'s memory stays', async () => {
    let sent = 0
    const some = frame(1, at(1, 'x'.repeat(8000)))
    const { docker, socket, calls } = await theWay(() => listed(WEB), (_req, res) => {
      const more = () => { while (!res.destroyed && res.write(some)) sent += some.length }
      res.on('drain', more)
      more()
    })
    const closed = new Promise<void>(resolve => {
      const req = http.request({ socketPath: socket, method: 'POST', path: '/v1/inner.logs', agent: false, headers: { 'x-p9m-proof': prove(ANN) } }, res => { res.on('error', () => {}); res.pause() })
      req.on('error', () => {})
      req.on('close', resolve)
      closers.push(() => req.destroy())
      req.end(JSON.stringify({ name: 'p9m-shop', ...FOLLOW }))
    })
    await vi.waitFor(() => expect(calls).toHaveLength(1), 5000)
    await vi.waitFor(() => expect(sent).toBeGreaterThan(1024 * 1024), 5000)
    await vi.waitFor(() => expect(docker.open.size).toBe(1), 25_000)
    // What was read, and what is under way in the sockets between
    expect(sent).toBeLessThan(16 * 1024 * 1024)
    void closed
  })

  it('needs a proof for that sandbox; no system task may', async () => {
    const { exec, socket, docker } = await theWay(() => listed(WEB), () => {})
    const { signal } = new AbortController()
    for (const task of Object.keys(SYSTEM_OPS) as SystemTask[]) await expect(exec.logs(systemCaller(task), 'p9m-shop', FOLLOW, signal), task).rejects.toMatchObject({ status: 403 })
    await expect(exec.logs(BOB, 'p9m-shop', FOLLOW, signal)).rejects.toThrow('Sandbox not found: p9m-shop')
    await expect(exec.logs({ ...ANN, sandbox: 'p9m-other' } as Caller, 'p9m-shop', FOLLOW, signal)).rejects.toThrow('Sandbox not found: p9m-shop')
    const post = (headers: Record<string, string>, body: object) => new Promise<number>((resolve, reject) => {
      const req = http.request({ socketPath: socket, method: 'POST', path: '/v1/inner.logs', agent: false, headers }, res => { res.resume(); resolve(res.statusCode!); req.destroy() })
      req.on('error', reject)
      req.end(JSON.stringify(body))
    })
    expect(await post({}, { name: 'p9m-shop', ...FOLLOW })).toBe(401)
    const mine = { 'x-p9m-proof': prove(ANN) }
    for (const odd of [{ tail: 1001, follow: true }, { tail: -1, follow: true }, { tail: 1 }, { follow: true }, { ...FOLLOW, container: '../x' }, { ...FOLLOW, since: 1 }]) expect([odd, await post(mine, { name: 'p9m-shop', ...odd })]).toEqual([odd, 400])
    expect(docker.requests).toEqual([])
  })

  it('a sandbox without Docker is refused, and nothing is dialled', async () => {
    const { exec, calls } = await theWay(() => [], () => {})
    sandbox('p9m-vm', false)
    await expect(exec.logs(ANN, 'p9m-vm', FOLLOW, new AbortController().signal)).rejects.toThrow(NO_DOCKER)
    expect(calls.at(-1)).toMatchObject({ op: 'inner.logs', status: 409 })
  })

  it('goes on after the proof ran out', async () => {
    let res!: ServerResponse
    const { socket } = await theWay(() => listed(WEB), (_req, r) => { res = r; r.write(frame(1, at(1, 'before'))) })
    // It has two seconds left
    const old = createSocketExecutor({ path: socket, proofFor: async p => prove(p, Date.now() - (PROOF_SECONDS - 2) * 1000) })
    const { got } = reading(await watch(old).events)
    await vi.waitFor(() => expect(got).toContain('web:out:before'), 5000)
    await wait(3500)
    res.write(frame(1, at(2, 'and after')))
    await vi.waitFor(() => expect(got.at(-1)).toBe('web:out:and after'))
  })

  it('the sixth viewer of a sandbox is refused, also when the web does not count; a place comes back at once', async () => {
    const { exec } = await theWay(() => [], () => {})
    const five = Array.from({ length: VIEWERS_MAX }, () => watch(exec))
    await Promise.all(five.map(v => v.events))
    await expect(watch(exec).events).rejects.toMatchObject({ status: 409, message: 'logs: too many viewers for this sandbox' })
    for (let i = 0; i < 3; i++) {
      five.shift()!.gone.abort()
      const next = watch(exec)
      await next.events
      five.push(next)
    }
  })

  it('no more logs are open than a sandbox has places for, all its viewers together', async () => {
    const { exec, docker, asked } = await theWay(() => many(STREAMS_MAX + 1), (_req, res) => { res.write(frame(1, at(1, 'x'))) })
    const one = watch(exec), first = reading(await one.events)
    await vi.waitFor(() => expect(first.got).toHaveLength(1 + STREAMS_MAX), 15_000)
    expect(first.got[0]).toBe(`# following ${STREAMS_MAX} of ${STREAMS_MAX + 1} containers: 1 more are not shown`)
    const second = reading(await watch(exec).events)
    await vi.waitFor(() => expect(second.got).toEqual([`# following 0 of ${STREAMS_MAX + 1} containers: ${STREAMS_MAX + 1} more are not shown`]))
    expect(asked()).toHaveLength(STREAMS_MAX)
    one.gone.abort()
    await vi.waitFor(() => expect(second.got.length).toBeGreaterThan(STREAMS_MAX), 15_000)
    expect(docker.open.size).toBeLessThanOrEqual(STREAMS_MAX + 4)
  })

  it('without follow: ends by itself, one container when it is named', async () => {
    const { exec, asked } = await theWay(() => listed(WEB, DB), (req, res) => { res.end(frame(1, at(1, req.url!.includes(DB.id) ? 'of db' : 'of web'))) })
    const all = reading(await watch(exec, { tail: 7, follow: false }).events)
    expect(await all.end).toBe('ended')
    expect(all.got.sort()).toEqual(['db:out:of db', 'web:out:of web'])
    const one = reading(await watch(exec, { container: 'shop-db-1', tail: 7, follow: false }).events)
    expect([await one.end, one.got]).toEqual(['ended', ['db:out:of db']])
    expect(asked().at(-1)).toBe(`GET /containers/${DB.id}/logs?follow=false&stdout=true&stderr=true&timestamps=true&tail=7`)
  })

  it('a quiet container: its log is asked for once and stays, whatever its silence', async () => {
    let res!: ServerResponse
    const { exec, asked } = await theWay(() => listed(WEB), (_req, r) => { res = r; r.flushHeaders() })
    const { got } = reading(await watch(exec).events)
    await vi.waitFor(() => expect(asked()).toHaveLength(1), 5000)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try { await vi.advanceTimersByTimeAsync(3_600_000) } finally { vi.useRealTimers() }
    res.write(frame(1, at(1, 'an hour later')))
    await vi.waitFor(() => expect(got.at(-1)).toBe('web:out:an hour later'))
    expect(asked()).toHaveLength(1)
  })

  it.each<[string, Answer]>([
    ['a reset before anything', req => { req.socket.destroy() }],
    ['a reset right after the headers', (req, res) => { res.flushHeaders(); setImmediate(() => req.socket.destroy()) }],
    ['a frame of 4 GiB', (_req, res) => { res.write(Buffer.from([1, 0, 0, 0, 255, 255, 255, 255])); res.write(Buffer.alloc(100_000, 'x')) }],
    ['half a frame, and the end', (_req, res) => { res.end(frame(1, 'x'.repeat(100)).subarray(0, 50)) }],
    ['no log but an error that is no text', (_req, res) => { res.statusCode = 500; res.end('{"message":{"toString":1}}') }],
    ['a redirect', (_req, res) => { res.statusCode = 302; res.setHeader('location', 'nowhere://x'); res.end() }],
    ['an upgrade', req => { req.socket.end('HTTP/1.1 101 X\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n') }],
    ['a year that is none', (_req, res) => { res.write(frame(1, '2026-99-99T99:99:99Z a\n')); setTimeout(() => res.destroy(), 700) }],
  ])('%s: the others go on, and so does the executor', async (_what, odd) => {
    const { exec, asked } = await theWay(() => listed(WEB, DB), (req, res) => { if (req.url!.includes(WEB.id)) odd(req, res); else res.write(frame(1, at(1, 'fine'))) })
    const { gone, events } = watch(exec)
    const { got, end } = reading(await events)
    await vi.waitFor(() => expect(got).toContain('db:out:fine'), 5000)
    await wait(1000)
    if (_what !== 'a frame of 4 GiB') await vi.waitFor(() => expect(asked().length).toBeGreaterThan(2), 8000)
    expect(asked().every(u => !/NaN|null/.test(u))).toBe(true)
    gone.abort()
    expect(await end).toBe('ended')
  })

  it('a list that is none: an error for the viewer, not for the executor', async () => {
    let list: unknown = { length: 3 }
    const { exec } = await theWay(() => list, () => {})
    for (const odd of [{ length: 3 }, null, 'x', 7]) {
      list = odd
      const { got, end } = reading(await watch(exec).events)
      expect([await end, got]).toEqual(['ended', ['# cannot reach the apps in this sandbox right now']])
    }
  })

  it('a flood of empty lines from many containers leaves the executor its time', async () => {
    const piece = Buffer.concat([Buffer.from([1, 0, 0, 0, 0, 1, 0, 0]), Buffer.alloc(65_536, '\n')])
    const { exec } = await theWay(() => many(20), (_req, res) => {
      const more = () => { if (res.destroyed) return; for (let i = 0; i < 4 && res.write(piece); i++); setTimeout(more, 5) }
      more()
    })
    const { gone, events } = watch(exec)
    let lines = 0
    void (async () => { try { for await (const e of await events) if ('line' in e) lines++ } catch { /* ended */ } })()
    await vi.waitFor(() => expect(lines).toBeGreaterThan(1000), 10_000)
    // Everything of the test runs in this process too: what the executor alone needs is less
    let longest = 0, last = performance.now()
    const t = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last); last = now }, 10)
    await wait(2000)
    clearInterval(t)
    gone.abort()
    expect(longest).toBeLessThan(500)
  })

  it('the longest line there is stays under 64 KiB on the wire', async () => {
    vi.stubEnv('SANDBOXES_DIR', root)
    sandbox('p9m-shop')
    const s = new PassThrough(), gone = new AbortController()
    const it = (await logsOf(askedOf('p9m-shop', keys), FOLLOW, gone.signal, () => ({ list: async () => containersFrom([{ Id: WEB.id, Names: [`/${'\u0001'.repeat(9000)}`] }]), logs: async () => s })))[Symbol.asyncIterator]()
    await it.next()
    s.write(frame(1, `2026-10-02T09:00:00.${'1'.repeat(50_000)}Z ${'\u0001'.repeat(100_000)}\n`))
    s.write(frame(1, `2026-10-02T09:00:00.123456789Z ${'\u0001'.repeat(100_000)}\n`))
    for (let i = 0; i < 2; i++) {
      const { value } = await it.next()
      expect(value).toHaveProperty('line')
      expect(Buffer.byteLength(JSON.stringify(value))).toBeLessThan(64 * 1024)
    }
    gone.abort()
    expect((await it.next()).done).toBe(true)
  })
})
