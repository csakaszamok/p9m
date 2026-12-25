// The executor and the web across restarts, lost answers and reused names: removals, resyncs, one prime per run.
// From code01's review of stage 1 (its draft, folded in). No Docker or network.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const f = vi.hoisted(() => ({
  prime: vi.fn(async () => true), forget: vi.fn(), seen: vi.fn(),
  up: vi.fn(), start: vi.fn(), stop: vi.fn(),
  reserve: vi.fn(async (..._a: unknown[]) => ({ ok: true, release() {} })),
}))
vi.mock('../../../services/docker', () => ({ listManagedContainers: async () => [] }))
vi.mock('../../../services/egress/seen', () => ({ forget: f.seen }))
vi.mock('../../../services/egress/gateways', () => ({ forgetGateways: vi.fn() }))
vi.mock('../../../services/wakeTimes', () => ({ forgetWakeTimes: vi.fn() }))
vi.mock('../../../services/tokens', () => ({ forgetSandbox: f.forget }))
vi.mock('../../../services/lockWatch', () => ({ lockWatch: { look: vi.fn() } }))
vi.mock('../../../services/wake', () => ({
  cancelSablierPrime: vi.fn(), sablierStopDone: vi.fn(), primeSablierSession: f.prime,
  quietForHold: vi.fn(async () => {}), holdQuietEnded: vi.fn(), quietHolds: vi.fn(() => []),
  findSandboxDirByHost: vi.fn(() => null),
}))
vi.mock('../../../services/compose', () => ({
  startUnderWay: () => false, composeUp: f.up, composeStart: f.start, composeStop: f.stop,
}))
vi.mock('../../../services/quota', () => ({ reserveWake: f.reserve }))
vi.mock('../../../services/sleepPrune', () => ({ keepLastPrune: vi.fn(), recreateIfSleepPruneChanged: vi.fn() }))
vi.mock('../../../services/egress/beforeStart', () => ({ envoyBeforeStart: vi.fn(), imageBeforeStop: vi.fn(async () => null) }))

const name = 'p9m-recovery'
let root: string
let dir: string
async function boot() {
  vi.resetModules()
  const events = await import('../../../services/executor/events')
  const rm = await import('../../../services/executor/removals')
  const web = await import('../../../services/executorEvents')
  const { createInProcessExecutor } = await import('../../../services/executor/inProcess')
  // As tests/setup.ts has it, for the modules loaded anew
  const { setLoginForTests } = await import('../../../services/login/index')
  setLoginForTests((await import('../../../services/login/core')).createLoginCore())
  return { events, rm, web, exec: createInProcessExecutor() }
}
let app: Awaited<ReturnType<typeof boot>>
async function restart() {
  await app.events.resetEventsForTests()
  app = await boot()
}
beforeEach(async () => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  root = fs.mkdtempSync(path.join(os.tmpdir(), 's6-recovery-'))
  vi.stubEnv('EXECUTOR_DATA_DIR', path.join(root, 'executor'))
  vi.stubEnv('EXECUTOR_APPLIED_FILE', path.join(root, 'applied.json'))
  vi.stubEnv('SANDBOXES_DIR', path.join(root, 'boxes'))
  vi.stubEnv('TRAEFIK_DYNAMIC_DIR', root)
  dir = path.join(root, 'boxes', 'u', name)
  app = await boot()
})
afterEach(async () => {
  await app?.events.resetEventsForTests()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.useRealTimers()
  fs.rmSync(root, { recursive: true, force: true })
})
function makeFolder() {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), 'services: {}\n')
}
async function gone() {
  const id = app.rm.beginRemoval(name, 'first')
  app.rm.removalGone(id)
  const [event] = await app.events.announcedForTests(null)
  expect(event).toMatchObject({ kind: 'sandbox.removed', deletionId: id })
  return event!
}

it('restart before physical delete cancels the intent without forgetting live grants', async () => {
  makeFolder()
  const id = app.rm.beginRemoval(name, 'first')
  expect(app.rm.removalDone(id)).toBe(false)
  await restart()
  expect(app.rm.pendingRemoval(name)).toBeNull()
  expect(await app.events.announcedForTests(null)).toEqual([])
  expect(fs.existsSync(dir)).toBe(true)
})
it('recovers after directory loss, after gone, and after ACK', async () => {
  makeFolder()
  const id = app.rm.beginRemoval(name, 'first')
  fs.rmSync(dir, { recursive: true })
  await restart()
  expect(app.rm.pendingRemoval(name)).toMatchObject({ phase: 'gone', deletionId: id })
  await restart()
  expect((await app.events.snapshot()).pendingRemovals.map(r => r.deletionId)).toEqual([id])
  const worker = app.web.startExecutorEvents(app.exec)
  try {
    await vi.waitFor(() => expect(app.rm.pendingRemoval(name)).toBeNull())
    await worker.idle()
  } finally { await worker.stop() }
  await restart()
  expect(app.rm.pendingRemoval(name)).toBeNull()
  expect(f.forget).toHaveBeenCalledExactlyOnceWith(name, expect.anything())
})
it('persists cleanup before ACK, retries only ACK after restart, protects reuse', async () => {
  const event = await gone()
  vi.spyOn(app.exec, 'call').mockRejectedValueOnce(new Error('offline'))
  await expect(app.web.applyEvent(event, app.exec)).rejects.toThrow('offline')
  expect(app.rm.pendingRemoval(name)?.phase).toBe('gone')
  await restart()
  await app.web.applyEvent(event, app.exec)
  expect(app.rm.pendingRemoval(name)).toBeNull()
  makeFolder()
  app.web.knowIncarnation(name, 'replacement')
  const next = app.rm.beginRemoval(name, 'replacement')
  await app.web.applyEvent(event, app.exec)
  expect(app.rm.pendingRemoval(name)?.deletionId).toBe(next)
  expect(f.seen).toHaveBeenCalledExactlyOnceWith(name)
  expect(f.forget).toHaveBeenCalledExactlyOnceWith(name, expect.anything())
})
it('guards reused names even without the applied-ID cache', async () => {
  const event = await gone()
  await app.web.applyEvent(event, app.exec)
  fs.unlinkSync(path.join(root, 'applied.json'))
  await restart()
  makeFolder()
  app.web.knowIncarnation(name, 'replacement')
  await app.web.applyEvent(event, app.exec)
  expect(f.forget).toHaveBeenCalledTimes(1)
  expect(f.seen).toHaveBeenCalledTimes(1)
})
it('resyncs a lost boot and resumes exactly after the snapshot head', async () => {
  const event = await gone()
  const cursor = { boot: event.boot, seq: event.seq }
  await restart()
  const answer = await app.events.drain(cursor, 10, undefined, 0)
  if (!('resync' in answer)) throw Error('expected resync')
  expect(answer.boot).not.toBe(cursor.boot)
  expect(answer.resync.pendingRemovals.map(r => r.deletionId)).toEqual([event.deletionId])
  const head = app.events.announce({ name: 'p9m-another', kind: 'sandbox.stopped', incarnation: 'b' })
  const delta = await app.events.drain(answer, 10, undefined, 0)
  expect(delta).toMatchObject({ events: [expect.objectContaining(head)] })
})
it('keeps the name reserved until the third cleanup succeeds', async () => {
  await gone()
  const failure = () => { throw Error('temporary write failure') }
  f.forget.mockImplementationOnce(failure).mockImplementationOnce(failure)
  const worker = app.web.startExecutorEvents(app.exec, { retryMs: 100 })
  try {
    await vi.waitFor(() => expect(f.forget).toHaveBeenCalledTimes(1), { interval: 1 })
    expect(app.rm.pendingRemoval(name)?.phase).toBe('gone')
    await vi.advanceTimersByTimeAsync(100)
    expect(f.forget).toHaveBeenCalledTimes(2)
    expect(app.rm.pendingRemoval(name)?.phase).toBe('gone')
    await vi.advanceTimersByTimeAsync(200)
    await worker.idle()
    expect(f.forget).toHaveBeenCalledTimes(3)
    expect(app.rm.pendingRemoval(name)).toBeNull()
  } finally { await worker.stop() }
})

it('one prime per run for create, start, wake, restart, resume and migration despite duplicate delivery', async () => {
  makeFolder()
  const { sandboxOps } = await import('../../../services/executor/sandboxOps')
  const { primeRun } = await import('../../../services/sleepSession')
  const meta = vi.spyOn(sandboxOps, 'getSandbox')
  type Meta = Awaited<ReturnType<typeof sandboxOps.getSandbox>>
  meta.mockResolvedValue({ name, owner: 'admin', status: 'deep_sleep' } as Meta)
  const revisions = new Set<string>()
  async function check() {
    const all = await app.events.announcedForTests(null)
    expect(all).toHaveLength(revisions.size + 1)
    const e = all.at(-1)!
    expect(e.kind).toBe('sandbox.started')
    expect(e.revision).toBeTruthy()
    expect(revisions.has(e.revision!)).toBe(false)
    revisions.add(e.revision!)
    await Promise.all([app.web.applyEvent(e), app.web.applyEvent(e)])
    expect(f.prime).toHaveBeenCalledTimes(revisions.size)
  }
  // Create and migration enter at their shared production announcement boundary.
  // Their Docker producers are covered by sandbox.test.ts and imageMigration.test.ts.
  const created = app.events.announceStarted(name, dir)!
  await primeRun(name, created)
  await check()
  await sandboxOps.startSandbox(name)
  await check()
  expect((await sandboxOps.wakeSandbox(name)).result).toBe('started')
  expect((await sandboxOps.wakeEnded(name)).ok).toBe(true)
  await check()
  meta.mockResolvedValue({ name, owner: 'admin', status: 'running' } as Meta)
  await sandboxOps.restartSandbox(name)
  await check()
  await sandboxOps.resumeSandbox(name)
  await check()
  app.events.announceStarted(name, dir)
  await check()
  expect(revisions.size).toBe(6)
}, 30000)
it("a wake from deep sleep counts for the sandbox's owner as they are: a $ is $$ in the file", async () => {
  makeFolder()
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), 'services:\n  sandbox:\n    labels:\n      p9m.owner: "a$$b@x"\n')
  const { sandboxOps } = await import('../../../services/executor/sandboxOps')
  vi.spyOn(sandboxOps, 'getSandbox').mockResolvedValue({ name, owner: 'a$b@x', status: 'deep_sleep' } as Awaited<ReturnType<typeof sandboxOps.getSandbox>>)
  await sandboxOps.wakeSandbox(name)
  expect(f.reserve).toHaveBeenCalledWith('a$b@x', name, 'deep_sleep')
})
it('resyncs when the first segment was evicted within the same boot', async () => {
  const journal = await import('../../../services/executor/journal')
  const create = journal.createJournal
  vi.spyOn(journal, 'createJournal').mockImplementation(o => create({ ...o, segmentBytes: 1, segments: 2 }))
  const send = () => app.events.announce({ name, kind: 'sandbox.stopped', incarnation: 'first' })
  const stale = send()
  const id = app.rm.beginRemoval(name, 'first')
  app.rm.removalGone(id)
  send()
  const head = send()
  const reply = await app.events.drain(stale, 20, undefined, 0)
  expect(reply).toMatchObject({ ...head, resync: { pendingRemovals: [expect.objectContaining({ deletionId: id })] } })
})
