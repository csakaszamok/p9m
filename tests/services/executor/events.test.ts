import fs from 'fs'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../services/docker', () => ({ listManagedContainers: vi.fn(async () => []) }))

const { listManagedContainers } = await import('../../../services/docker')
const events = await import('../../../services/executor/events')
const { inProcessOps } = await import('../../../services/executor/inProcess')
const { systemCaller } = await import('../../../services/executor')
import type { Caller } from '../../../services/executor/types'

const worker = systemCaller('events')
const drain = inProcessOps['events.drain']

const dirOf = (name: string) => path.join(process.env.SANDBOXES_DIR!, 'u', name)
function sandbox(name: string): void { fs.mkdirSync(dirOf(name), { recursive: true }) }

beforeEach(async () => { await events.resetEventsForTests(); vi.mocked(listManagedContainers).mockResolvedValue([]) })
afterEach(async () => { await events.resetEventsForTests() })

describe('events.drain', () => {
  it('only the event worker may drain: not the admin, an owner, or another task of Purgatorium', async () => {
    for (const caller of [{ sub: 'admin', role: 'admin', via: 'admin-token' }, { sub: 'u@x', role: 'user', via: 'session' }, systemCaller('backup')] as Caller[]) {
      await expect(drain(caller, { after: null })).rejects.toMatchObject({ status: 403, rule: 'only the event worker' })
    }
  })
  it('with no cursor: a snapshot of the running sandboxes, with their run, and where the journal is', async () => {
    sandbox('p9m-run1')
    vi.mocked(listManagedContainers).mockResolvedValue([{ name: 'p9m-run1', status: 'running' }, { name: 'p9m-off', status: 'exited' }] as never)
    const run = events.announceStarted('p9m-run1', dirOf('p9m-run1'))!
    const answer = await drain(worker, { after: null })
    expect(answer).toMatchObject({ seq: 1, resync: { running: [{ name: 'p9m-run1', ...run }] } })
  })
  it('gives what came after the cursor, in a versioned envelope', async () => {
    sandbox('p9m-ev1')
    const first = await drain(worker, { after: null })
    const run = events.announceStarted('p9m-ev1', dirOf('p9m-ev1'))!
    events.announceStopped('p9m-ev1', dirOf('p9m-ev1'))
    const answer = await drain(worker, { after: { boot: first.boot, seq: first.seq } })
    expect(answer).toMatchObject({ seq: 2, events: [
      { v: 1, kind: 'sandbox.started', name: 'p9m-ev1', incarnation: run.incarnation, revision: run.revision, seq: 1 },
      { v: 1, kind: 'sandbox.stopped', name: 'p9m-ev1', incarnation: run.incarnation, seq: 2 },
    ] })
    const e = (answer as { events: Array<{ eventId: string; at: string }> }).events[0]
    expect(e.eventId).toMatch(/^[0-9a-f-]{36}$/)
    expect(Date.parse(e.at)).not.toBeNaN()
  })
  it('a cursor of an earlier start (the executor restarted): a snapshot', async () => {
    const first = await drain(worker, { after: null })
    await events.resetEventsForTests()
    const answer = await drain(worker, { after: { boot: first.boot, seq: 0 } })
    expect(answer).toHaveProperty('resync')
    expect(answer.boot).not.toBe(first.boot)
  })
  it('a snapshot says which runs this executor started itself: a web that drained before a restart has missed those starts', async () => {
    sandbox('p9m-mine'); sandbox('p9m-before')
    vi.mocked(listManagedContainers).mockResolvedValue([{ name: 'p9m-mine', status: 'running' }, { name: 'p9m-before', status: 'running' }] as never)
    const run = events.announceStarted('p9m-mine', dirOf('p9m-mine'))!
    const answer = await drain(worker, { after: { boot: 'an-earlier-one', seq: 7 } }) as unknown as { resync: { running: Array<{ name: string }> } }
    expect(answer.resync.running).toEqual([{ name: 'p9m-mine', ...run, startedHere: true }, { name: 'p9m-before', incarnation: expect.any(String), revision: expect.any(String) }])
  })
  it('waits for an event, and answers as soon as there is one', async () => {
    sandbox('p9m-wait')
    const first = await drain(worker, { after: null })
    const t0 = Date.now()
    const waiting = drain(worker, { after: { boot: first.boot, seq: first.seq } })
    setTimeout(() => events.announceStopped('p9m-wait', dirOf('p9m-wait')), 30)
    const answer = await waiting
    expect((answer as { events: unknown[] }).events).toHaveLength(1)
    expect(Date.now() - t0).toBeLessThan(5000)
  })
  it('one drain at a time: a second while one waits is refused', async () => {
    const first = await drain(worker, { after: null })
    const ac = new AbortController()
    const waiting = drain(worker, { after: { boot: first.boot, seq: first.seq } }, { signal: ac.signal })
    await expect(drain(worker, { after: { boot: first.boot, seq: first.seq } })).rejects.toMatchObject({ status: 409 })
    expect(events.workerLive(1)).toBe(true)
    ac.abort()
    await expect(waiting).resolves.toMatchObject({ events: [] })
    expect(events.workerLive(1000)).toBe(true)
  })
  it('at most 500 events in one answer', async () => {
    sandbox('p9m-many')
    const first = await drain(worker, { after: null })
    for (let i = 0; i < 600; i++) events.announceStopped('p9m-many', dirOf('p9m-many'))
    const answer = await drain(worker, { after: { boot: first.boot, seq: first.seq }, max: 10_000 })
    expect((answer as { events: unknown[] }).events).toHaveLength(500)
    expect(answer.seq).toBe(500)
  })
})
