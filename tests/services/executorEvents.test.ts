import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createdCompose } from '../helpers/createdCompose'

vi.mock('../../services/sleepSession', () => ({ primeRun: vi.fn(async () => true), removeDynamicConfig: vi.fn(), forgetRunPrime: vi.fn() }))
vi.mock('../../services/egress/seen', () => ({ forget: vi.fn() }))
vi.mock('../../services/egress/gateways', () => ({ forgetGateways: vi.fn() }))
vi.mock('../../services/wakeTimes', () => ({ forgetWakeTimes: vi.fn() }))
vi.mock('../../services/tokens', () => ({ forgetSandbox: vi.fn() }))
vi.mock('../../services/lockWatch', () => ({ lockWatch: { look: vi.fn(async () => {}) } }))
vi.mock('../../services/wake', async orig => ({ ...await orig<typeof import('../../services/wake')>(), quietForHold: vi.fn(async () => {}), holdQuietEnded: vi.fn(), quietHolds: vi.fn(() => []) }))

const { applyEvent, applySnapshot, knowIncarnation, startExecutorEvents, waitForgotten } = await import('../../services/executorEvents')
const { primeRun, removeDynamicConfig } = await import('../../services/sleepSession')
const { lockWatch } = await import('../../services/lockWatch')
const { forget: forgetSeen } = await import('../../services/egress/seen')
const { forgetSandbox } = await import('../../services/tokens')
const { forgetSandboxDir, listSandboxDirs, ownerDirName, ownerOfSandbox } = await import('../../services/sandboxPaths')
const { accessOfHost } = await import('../../services/appAccess/hosts')
const { rebuildAccessIndex } = await import('../../services/appAccess/traefik')
const { lastSeen, rememberLastSeen, _resetLastSeen } = await import('../../services/lastSeen')
const { setExecutorForTests } = await import('../../services/executor')
const { readOps } = await import('../../services/executor/inProcess/reads')
const { createInProcessExecutor } = await import('../../services/executor/inProcess')
const { setKeys } = await import('../../services/keys/web')
const { quietForHold, holdQuietEnded, quietHolds } = await import('../../services/wake')
import type { DrainAnswer, Envelope } from '../../services/executor/events'

let seq = 0
const ev = (kind: Envelope['kind'], name: string, incarnation: string, more: Partial<Envelope> = {}): Envelope =>
  ({ v: 1, kind, eventId: `e${++seq}`, boot: 'b', seq, at: new Date().toISOString(), name, incarnation, ...more })

beforeEach(() => { vi.mocked(primeRun).mockClear(); vi.mocked(removeDynamicConfig).mockReset(); vi.mocked(lockWatch.look).mockClear(); vi.mocked(quietForHold).mockClear(); vi.mocked(holdQuietEnded).mockClear() })

describe('applying an event', () => {
  it('a start opens the session of that run', async () => {
    await applyEvent(ev('sandbox.started', 'p9m-a1', 'i1', { revision: 'r1' }))
    expect(primeRun).toHaveBeenCalledWith('p9m-a1', { incarnation: 'i1', revision: 'r1' })
  })
  it('a stop drops its route and lets the lock watch look', async () => {
    await applyEvent(ev('sandbox.stopped', 'p9m-a2', 'i2'))
    expect(removeDynamicConfig).toHaveBeenCalledWith('p9m-a2')
    expect(lockWatch.look).toHaveBeenCalledWith('p9m-a2')
  })
})

describe('a held sandbox', () => {
  it('holding: its probes are ended first, then the quiet for that hold is sent', async () => {
    const order: string[] = []
    vi.mocked(quietForHold).mockImplementationOnce(async () => { order.push('cancel') })
    const quiet = vi.fn(async () => { order.push('quiet'); return { counted: true } })
    await applyEvent(ev('sandbox.holding', 'p9m-h1', 'i', { holdId: 'h1' }), createInProcessExecutor({ 'sandbox.quiet': quiet as never }))
    expect(order).toEqual(['cancel', 'quiet'])
    expect(quiet).toHaveBeenCalledWith(expect.anything(), { name: 'p9m-h1', holdId: 'h1' }, undefined)
  })
  it('holdEnded: it may be probed again', async () => {
    await applyEvent(ev('sandbox.holdEnded', 'p9m-h2', 'i', { holdId: 'h2' }))
    expect(holdQuietEnded).toHaveBeenCalledWith('p9m-h2', 'h2')
  })
})

describe('what the web knows of a name', () => {
  it('a start of another incarnation than the web knows: the event counts (the web missed an end)', async () => {
    knowIncarnation('p9m-k1', 'old')
    await applyEvent(ev('sandbox.started', 'p9m-k1', 'new', { revision: 'r2' }))
    expect(primeRun).toHaveBeenCalledWith('p9m-k1', { incarnation: 'new', revision: 'r2' })
  })
  it('a snapshot: pauses for holds that are over end, those for holds there begin', async () => {
    vi.mocked(quietHolds).mockReturnValueOnce([['p9m-over', 'h0'], ['p9m-newer', 'old']])
    await applySnapshot({ running: [], pendingRemovals: [], activeHolds: [], holds: [{ name: 'p9m-newer', holdId: 'new' }, { name: 'p9m-still', holdId: 'h5' }] })
    expect(vi.mocked(holdQuietEnded).mock.calls).toEqual([['p9m-over', 'h0'], ['p9m-newer', 'old']])
    expect(vi.mocked(quietForHold).mock.calls).toEqual(expect.arrayContaining([['p9m-newer', 'new'], ['p9m-still', 'h5']]))
  })
})

describe('a removed sandbox', () => {
  const acks = (pending = true) => {
    const done = vi.fn(async () => ({ done: true }))
    return { done, exec: createInProcessExecutor({ 'sandbox.removalDone': done as never, 'sandbox.removalPending': (async () => ({ pending })) as never }) }
  }
  beforeEach(() => { vi.mocked(forgetSeen).mockReset(); vi.mocked(forgetSandbox).mockReset() })

  it('is forgotten, then the executor is told; a repeat only tells it again', async () => {
    const { done, exec } = acks()
    const e = ev('sandbox.removed', 'p9m-x1', 'i1', { deletionId: 'd1' })
    await applyEvent(e, exec)
    expect(removeDynamicConfig).toHaveBeenCalledWith('p9m-x1')
    expect(forgetSeen).toHaveBeenCalledWith('p9m-x1')
    expect(forgetSandbox).toHaveBeenCalledWith('p9m-x1', expect.anything())
    expect(done).toHaveBeenCalledWith(expect.objectContaining({ task: 'events' }), { deletionId: 'd1' }, undefined)
    await applyEvent(e, exec)
    expect(forgetSeen).toHaveBeenCalledTimes(1)
    expect(done).toHaveBeenCalledTimes(2)
  })
  it('its token goes from p9m-keys; one that does not answer holds up nothing', async () => {
    const call = vi.fn(async () => true)
    setKeys({ call } as never)
    try {
      await applyEvent(ev('sandbox.removed', 'p9m-x7', 'i7', { deletionId: 'd7' }), acks().exec)
      expect(call).toHaveBeenCalledWith('github.forget', { name: 'p9m-x7' })
      call.mockRejectedValueOnce(new Error('down'))
      const { done, exec } = acks()
      await applyEvent(ev('sandbox.removed', 'p9m-x8', 'i8', { deletionId: 'd8' }), exec)
      expect(done).toHaveBeenCalledTimes(1)
      // Nor one that never does
      call.mockReturnValueOnce(new Promise(() => {}))
      await applyEvent(ev('sandbox.removed', 'p9m-x9', 'i9', { deletionId: 'd9' }), exec)
      expect(done).toHaveBeenCalledTimes(2)
    } finally { setKeys(null) }
  })
  it('a forget that fails: the executor is not told, and the event is applied again', async () => {
    const { done, exec } = acks()
    vi.mocked(forgetSandbox).mockImplementationOnce(() => { throw new Error('token file unwritable') })
    const e = ev('sandbox.removed', 'p9m-x2', 'i2', { deletionId: 'd2' })
    await expect(applyEvent(e, exec)).rejects.toThrow('token file unwritable')
    expect(done).not.toHaveBeenCalled()
    await applyEvent(e, exec)
    expect(done).toHaveBeenCalledTimes(1)
  })
  // The name is held until the ACK: no newer one of it can be there, so another incarnation known is a missed end
  it('of another incarnation than the web knows: the executor\'s record counts, all of the name is forgotten', async () => {
    const { done, exec } = acks()
    knowIncarnation('p9m-x3', 'new')
    await applyEvent(ev('sandbox.removed', 'p9m-x3', 'old', { deletionId: 'd3' }), exec)
    expect(forgetSeen).toHaveBeenCalledWith('p9m-x3')
    expect(forgetSandbox).toHaveBeenCalledWith('p9m-x3', expect.anything())
    expect(holdQuietEnded).toHaveBeenCalledWith('p9m-x3')
    expect(done).toHaveBeenCalledTimes(1)
  })
  it('an old removal delivered again after its ACK, while a new sandbox of the name runs: nothing of the new one goes', async () => {
    const { done, exec } = acks(false)
    knowIncarnation('p9m-x5', 'new')
    await applyEvent(ev('sandbox.removed', 'p9m-x5', 'old', { deletionId: 'd5' }), exec)
    expect(forgetSeen).not.toHaveBeenCalled()
    expect(forgetSandbox).not.toHaveBeenCalled()
    expect(done).not.toHaveBeenCalled()
  })
  it('an old removal delivered again while the web knows nothing of the name (a stopped new one, a restart): nothing goes', async () => {
    const { done, exec } = acks(false)
    await applyEvent(ev('sandbox.removed', 'p9m-x6', 'old', { deletionId: 'd6' }), exec)
    expect(forgetSeen).not.toHaveBeenCalled()
    expect(forgetSandbox).not.toHaveBeenCalled()
    expect(done).not.toHaveBeenCalled()
  })
  it('a delete waits for it: at once when it was forgotten already, else until it is, or its time', async () => {
    const { exec } = acks()
    const since = Date.now()
    const waiting = waitForgotten('p9m-x4', since, 5000)
    await applyEvent(ev('sandbox.removed', 'p9m-x4', 'i', { deletionId: 'd4' }), exec)
    await waiting
    await waitForgotten('p9m-x4', since, 5000)
    const t0 = Date.now()
    await waitForgotten('p9m-x4', Date.now() + 1000, 30)
    expect(Date.now() - t0).toBeGreaterThanOrEqual(25)
  })
})

describe('whose sandbox it is, after a removal', () => {
  it("a new one of its name in the same folder (ann+x@ and ann_x@ share one) is its new owner's, also when the folders were listed in between", async () => {
    const boxes = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-events-'))
    vi.stubEnv('SANDBOXES_DIR', boxes)
    vi.stubEnv('APPS_DOMAIN', 'apps.test')
    try {
      const make = (owner: string) => {
        const dir = path.join(boxes, ownerDirName(owner), 'p9m-o1')
        fs.mkdirSync(dir, { recursive: true })
        fs.writeFileSync(path.join(dir, 'docker-compose.yml'), createdCompose('p9m-o1', owner, '2026-12-22T10:00:00.000Z'))
        return dir
      }
      const dir = make('ann+x@x.test')
      // Its private app was just opened: known from the last round, and another address of it from a look at its files
      fs.writeFileSync(path.join(dir, 'access.json'), JSON.stringify({ 'o1-web': 'owner' }))
      rebuildAccessIndex()
      const ownersOf = async () => [(await accessOfHost('o1-web.apps.test'))?.owner, (await accessOfHost('o1-api.apps.test'))?.owner]
      expect(await ownersOf()).toEqual(['ann+x@x.test', 'ann+x@x.test'])
      expect(ownerOfSandbox('p9m-o1')).toBe('ann+x@x.test')
      fs.rmSync(dir, { recursive: true })
      expect(listSandboxDirs()).toEqual([])
      await applyEvent(ev('sandbox.removed', 'p9m-o1', 'i', { deletionId: 'o1' }), createInProcessExecutor({ 'sandbox.removalDone': (async () => ({})) as never, 'sandbox.removalPending': (async () => ({ pending: true })) as never }))
      expect(make('ann_x@x.test')).toBe(dir)
      expect(ownerOfSandbox('p9m-o1')).toBe('ann_x@x.test')
      expect(await ownersOf()).toEqual(['ann_x@x.test', 'ann_x@x.test'])
    } finally { vi.unstubAllEnvs(); fs.rmSync(boxes, { recursive: true, force: true }) }
  })
})

describe('the levels of its apps, after a removal', () => {
  let boxes = '', pending = true
  const dir = () => path.join(boxes, ownerDirName('ann@x.test'), 'p9m-l1')
  const make = () => {
    fs.mkdirSync(dir(), { recursive: true })
    fs.writeFileSync(path.join(dir(), 'docker-compose.yml'), createdCompose('p9m-l1', 'ann@x.test', '2026-12-22T10:00:00.000Z'))
    forgetSandboxDir('p9m-l1')
  }
  const written = () => { try { return JSON.parse(fs.readFileSync(path.join(dir(), 'access.json'), 'utf8')) as unknown } catch { return null } }
  const level = async () => (await accessOfHost('l1-web.apps.test'))?.access
  const exec = createInProcessExecutor({ 'sandbox.removalDone': (async () => ({})) as never, 'sandbox.removalPending': (async () => ({ pending })) as never, 'sandbox.state': (async () => null) as never, 'sandbox.remember': readOps['sandbox.remember'] })
  const PUBLIC = { 'l1-web': 'public' }
  beforeEach(async () => {
    boxes = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-events-'))
    pending = true
    vi.stubEnv('SANDBOXES_DIR', boxes)
    vi.stubEnv('APPS_DOMAIN', 'apps.test')
    _resetLastSeen()
    setExecutorForTests(exec)
    make()
    rememberLastSeen(dir(), 'access', PUBLIC)
    rememberLastSeen(dir(), 'allow', { 'l1-api': ['bob@x.test'] })
    await vi.waitFor(() => expect(written()).toEqual(PUBLIC))
    rebuildAccessIndex()
    expect(await level()).toBe('public')
  })
  afterEach(() => { setExecutorForTests(null); _resetLastSeen(); vi.unstubAllEnvs(); fs.rmSync(boxes, { recursive: true, force: true }); forgetSandboxDir() })

  it('a new one of its name in the same folder is closed until its own labels are read, and what they say is written, also when it is the same', async () => {
    fs.rmSync(dir(), { recursive: true })
    await applyEvent(ev('sandbox.removed', 'p9m-l1', 'l-old', { deletionId: 'l1' }), exec)
    make()
    rebuildAccessIndex()
    expect(await level()).toBe('owner')
    expect(lastSeen(dir(), 'allow')).toBeNull()
    rememberLastSeen(dir(), 'access', PUBLIC)
    await vi.waitFor(() => expect(written()).toEqual(PUBLIC))
    rebuildAccessIndex()
    expect(await level()).toBe('public')
  })
  it('a removal that comes again when the new one is there leaves what is known of the new one', async () => {
    pending = false
    knowIncarnation('p9m-l1', 'l-new')
    await applyEvent(ev('sandbox.removed', 'p9m-l1', 'l-old', { deletionId: 'l2' }), exec)
    fs.rmSync(path.join(dir(), 'access.json')) // from memory, not from the file
    rebuildAccessIndex()
    expect(await level()).toBe('public')
  })
})

describe('the worker', () => {
  let stop: (() => Promise<void>) | null = null
  afterEach(async () => { await stop?.(); stop = null })

  function fakeExecutor(answers: Array<DrainAnswer | Error>, more: Record<string, unknown> = {}) {
    const calls: unknown[] = []
    const drain = vi.fn(async (_c: unknown, args: unknown, opts?: { signal?: AbortSignal }) => {
      calls.push(args)
      const next = answers.shift()
      if (next instanceof Error) throw next
      if (next) return next
      return new Promise<never>((_r, reject) => opts?.signal?.addEventListener('abort', () => reject(new Error('aborted'))))
    })
    return { exec: createInProcessExecutor({ 'events.drain': drain as never, 'sandbox.removalPending': (async () => ({ pending: true })) as never, ...more }), calls, drain }
  }

  it('starts with a snapshot, then drains from where it is, with the event worker as the caller', async () => {
    const { exec, calls, drain } = fakeExecutor([
      { boot: 'b', seq: 4, resync: { running: [], pendingRemovals: [], activeHolds: [], holds: [] } },
      { boot: 'b', seq: 5, events: [ev('sandbox.stopped', 'p9m-w1', 'i')] },
    ])
    const w = startExecutorEvents(exec, { retryMs: 1 }); stop = w.stop
    await vi.waitFor(() => expect(calls).toHaveLength(3))
    expect(calls.slice(0, 3)).toEqual([{ after: null }, { after: { boot: 'b', seq: 4 } }, { after: { boot: 'b', seq: 5 } }])
    expect(drain.mock.calls[0][0]).toMatchObject({ sub: 'system', task: 'events' })
    await w.idle()
    expect(removeDynamicConfig).toHaveBeenCalledWith('p9m-w1')
  })
  it('a failed apply is tried again, and holds up only its own sandbox, in order', async () => {
    const order: string[] = []
    vi.mocked(removeDynamicConfig).mockImplementation((name: string) => {
      order.push(name)
      if (name === 'p9m-bad' && order.filter(n => n === 'p9m-bad').length < 3) throw new Error('not yet')
    })
    const { exec } = fakeExecutor([{ boot: 'b', seq: 3, events: [ev('sandbox.stopped', 'p9m-bad', 'i'), ev('sandbox.stopped', 'p9m-ok', 'i'), ev('sandbox.stopped', 'p9m-bad', 'i')] }])
    const w = startExecutorEvents(exec, { retryMs: 1 }); stop = w.stop
    await vi.waitFor(() => expect(order.filter(n => n === 'p9m-bad')).toHaveLength(4))
    expect(order.indexOf('p9m-ok')).toBeLessThan(order.lastIndexOf('p9m-bad'))
    expect(order.slice(-1)).toEqual(['p9m-bad'])
  })
  it('the login service does not forget a removed one yet: its name stays held until it does, another sandbox goes on', async () => {
    const order: string[] = []
    vi.mocked(forgetSandbox).mockReset().mockImplementationOnce(() => { order.push('failed'); throw new Error('down') }).mockImplementation(name => { order.push(`forgot ${name}`) })
    vi.mocked(removeDynamicConfig).mockImplementation((name: string) => { if (name === 'p9m-other') order.push('other') })
    const done = vi.fn(async () => { order.push('done'); return { done: true } })
    const { exec } = fakeExecutor([{ boot: 'b', seq: 2, events: [ev('sandbox.removed', 'p9m-gone', 'i', { deletionId: 'dg' }), ev('sandbox.stopped', 'p9m-other', 'i')] }], { 'sandbox.removalDone': done, 'sandbox.removalPending': async () => ({ pending: true }) })
    const w = startExecutorEvents(exec, { retryMs: 20 }); stop = w.stop
    await vi.waitFor(() => expect(done).toHaveBeenCalled())
    expect(order.filter(o => o !== 'other')).toEqual(['failed', 'forgot p9m-gone', 'done'])
    expect(order.indexOf('other')).toBeLessThan(order.indexOf('forgot p9m-gone'))
  })
  it('the removals of a snapshot are forgotten as their events are', async () => {
    const done = vi.fn(async () => ({ done: true }))
    const { exec } = fakeExecutor([{ boot: 'b', seq: 1, resync: { running: [], pendingRemovals: [{ deletionId: 'ds', name: 'p9m-snap', incarnation: 'i', phase: 'gone', at: '' }], activeHolds: [], holds: [] } }], { 'sandbox.removalDone': done })
    const w = startExecutorEvents(exec, { retryMs: 1 }); stop = w.stop
    await vi.waitFor(() => expect(done).toHaveBeenCalledWith(expect.anything(), { deletionId: 'ds' }, undefined))
    expect(forgetSeen).toHaveBeenCalledWith('p9m-snap')
  })
  it('a hold of a snapshot: its probes end and the quiet is sent, as for its event', async () => {
    const quiet = vi.fn(async () => ({ counted: true }))
    const { exec } = fakeExecutor([{ boot: 'b', seq: 1, resync: { running: [], pendingRemovals: [], activeHolds: [{ name: 'p9m-held', holdId: 'h1', deadline: '' }], holds: [{ name: 'p9m-held', holdId: 'h1' }] } }], { 'sandbox.quiet': quiet })
    const w = startExecutorEvents(exec, { retryMs: 1 }); stop = w.stop
    await vi.waitFor(() => expect(quiet).toHaveBeenCalledWith(expect.anything(), { name: 'p9m-held', holdId: 'h1' }, undefined))
    expect(quietForHold).toHaveBeenCalledWith('p9m-held', 'h1')
  })
  it('what was queued before a resync is not applied: its snapshot says what still counts', async () => {
    vi.mocked(removeDynamicConfig).mockImplementationOnce(() => { throw new Error('busy disk') })
    const { exec } = fakeExecutor([
      { boot: 'b', seq: 2, events: [ev('sandbox.stopped', 'p9m-f1', 'i'), ev('sandbox.started', 'p9m-f1', 'i', { revision: 'stale' })] },
      { boot: 'c', seq: 1, resync: { running: [], pendingRemovals: [], activeHolds: [], holds: [] } },
    ])
    const w = startExecutorEvents(exec, { retryMs: 5 }); stop = w.stop
    await vi.waitFor(() => expect(removeDynamicConfig).toHaveBeenCalledTimes(1)) // failed; its retry crosses the resync
    await new Promise(r => setTimeout(r, 50))
    expect(removeDynamicConfig).toHaveBeenCalledTimes(1)
    expect(primeRun).not.toHaveBeenCalledWith('p9m-f1', expect.objectContaining({ revision: 'stale' }))
  })
  it('a retry that waits across a resync is not applied after it', async () => {
    vi.mocked(removeDynamicConfig).mockImplementationOnce(() => { throw new Error('busy disk') })
    let resync!: () => void
    const gate = new Promise<void>(r => { resync = r })
    const answers: DrainAnswer[] = [
      { boot: 'b', seq: 1, events: [ev('sandbox.stopped', 'p9m-r1', 'i')] },
      { boot: 'c', seq: 1, resync: { running: [], pendingRemovals: [], activeHolds: [], holds: [] } },
    ]
    let n = 0
    const exec = createInProcessExecutor({ 'events.drain': (async (_c: unknown, _a: unknown, o?: { signal?: AbortSignal }) => {
      if (n === 1) await gate
      const next = answers[n++]
      if (next) return next
      return new Promise<never>((_r, reject) => o?.signal?.addEventListener('abort', () => reject(new Error('aborted'))))
    }) as never })
    const w = startExecutorEvents(exec, { retryMs: 300 }); stop = w.stop
    await vi.waitFor(() => expect(removeDynamicConfig).toHaveBeenCalledTimes(1), { interval: 5 }) // failed, its retry waits 300 ms
    resync()
    await new Promise(r => setTimeout(r, 450))
    expect(removeDynamicConfig).toHaveBeenCalledTimes(1) // not again after the resync
  })
  it('a resync after a restart of the executor: the sessions of those it has started since are opened, as on the events missed', async () => {
    const running = [{ name: 'p9m-again', incarnation: 'i', revision: 'r9', startedHere: true as const }, { name: 'p9m-ran-on', incarnation: 'j', revision: 'r8' }]
    const { exec, calls } = fakeExecutor([
      { boot: 'b', seq: 4, resync: { running: [], pendingRemovals: [], activeHolds: [], holds: [] } },
      { boot: 'c', seq: 1, resync: { running, pendingRemovals: [], activeHolds: [], holds: [] } },
    ])
    const w = startExecutorEvents(exec, { retryMs: 1 }); stop = w.stop
    await vi.waitFor(() => expect(calls).toHaveLength(3))
    expect(vi.mocked(primeRun).mock.calls).toEqual([['p9m-again', { incarnation: 'i', revision: 'r9' }]])
  })
  it("the snapshot of the web's own start opens none: the session watch does, for those without one", async () => {
    const { exec, calls } = fakeExecutor([{ boot: 'b', seq: 4, resync: { running: [{ name: 'p9m-long', incarnation: 'i', revision: 'r', startedHere: true }], pendingRemovals: [], activeHolds: [], holds: [] } }])
    const w = startExecutorEvents(exec, { retryMs: 1 }); stop = w.stop
    await vi.waitFor(() => expect(calls).toHaveLength(2))
    expect(primeRun).not.toHaveBeenCalled()
  })
  it('a failed drain is asked again (from the same place)', async () => {
    const { exec, calls } = fakeExecutor([new Error('executor away'), { boot: 'b', seq: 1, resync: { running: [], pendingRemovals: [], activeHolds: [], holds: [] } }])
    const w = startExecutorEvents(exec, { retryMs: 1 }); stop = w.stop
    await vi.waitFor(() => expect(calls.length).toBeGreaterThanOrEqual(3))
    expect(calls.slice(0, 3)).toEqual([{ after: null }, { after: null }, { after: { boot: 'b', seq: 1 } }])
  })
})
