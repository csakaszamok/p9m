import fs from 'fs'
import path from 'path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../services/docker', () => ({ listManagedContainers: vi.fn(async () => []) }))
// A write that fails once, when a test says so
const disk = vi.hoisted(() => ({ fail: false }))
vi.mock('../../../services/atomicWrite', async orig => {
  const real = await orig<typeof import('../../../services/atomicWrite')>()
  return { ...real, writeFileDurable: vi.fn((...a: Parameters<typeof real.writeFileDurable>) => { if (disk.fail) { disk.fail = false; throw new Error('disk full') } return real.writeFileDurable(...a) }) }
})

const removals = await import('../../../services/executor/removals')
const events = await import('../../../services/executor/events')
const { inProcessOps } = await import('../../../services/executor/inProcess')
const { systemCaller } = await import('../../../services/executor')
import type { Caller } from '../../../services/executor/types'

const dirOf = (name: string) => path.join(process.env.SANDBOXES_DIR!, 'u', name)
const removedEvents = async () => (await events.announcedForTests(null)).filter(e => e.kind === 'sandbox.removed')
const file = () => path.join(process.env.EXECUTOR_DATA_DIR!, 'removals.json')

beforeEach(async () => {
  fs.rmSync(file(), { force: true })
  removals.reloadRemovalsForTests()
  await events.resetEventsForTests()
})

describe('a write that fails', () => {
  it('leaves nothing seen that the file does not have, at each phase', async () => {
    disk.fail = true
    expect(() => removals.beginRemoval('p9m-w1', 'i')).toThrow('disk full')
    expect(removals.pendingRemoval('p9m-w1')).toBeNull()
    const id = removals.beginRemoval('p9m-w1', 'i')
    disk.fail = true
    expect(() => removals.removalGone(id)).toThrow('disk full')
    expect(removals.pendingRemoval('p9m-w1')).toMatchObject({ phase: 'deleting' })
    expect(await removedEvents()).toEqual([])
    removals.removalGone(id)
    disk.fail = true
    expect(() => removals.removalDone(id)).toThrow('disk full')
    expect(removals.pendingRemoval('p9m-w1')).toMatchObject({ phase: 'gone' })
    removals.reloadRemovalsForTests()
    expect(removals.pendingRemoval('p9m-w1')).toMatchObject({ phase: 'gone' })
  })
})

describe('a removal in phases', () => {
  it('deleting, then gone and announced; the name is taken until the web is done, then free', async () => {
    const id = removals.beginRemoval('p9m-r1', 'inc1')
    expect(removals.pendingRemoval('p9m-r1')).toMatchObject({ deletionId: id, phase: 'deleting', incarnation: 'inc1' })
    expect(await removedEvents()).toEqual([])
    removals.removalGone(id)
    expect(await removedEvents()).toEqual([expect.objectContaining({ name: 'p9m-r1', incarnation: 'inc1', deletionId: id })])
    expect(removals.removalDone(id)).toBe(true)
    expect(removals.pendingRemoval('p9m-r1')).toBeNull()
  })
  it('a removal that failed with the sandbox still there did not happen; one not gone yet cannot be done', () => {
    const id = removals.beginRemoval('p9m-r2', 'i')
    expect(removals.removalDone(id)).toBe(false)
    removals.removalFailed(id)
    expect(removals.pendingRemoval('p9m-r2')).toBeNull()
  })
  it('an old deletionId after the name was removed again changes nothing', () => {
    const first = removals.beginRemoval('p9m-r3', 'a'); removals.removalGone(first); removals.removalDone(first)
    const second = removals.beginRemoval('p9m-r3', 'b'); removals.removalGone(second)
    expect(removals.removalDone(first)).toBe(false)
    expect(removals.pendingRemoval('p9m-r3')).toMatchObject({ deletionId: second })
  })
  it('is on the disk: after a restart, one cut short whose folder is gone is gone and announced; one still there did not happen', async () => {
    fs.mkdirSync(dirOf('p9m-r5'), { recursive: true })
    const gone = removals.beginRemoval('p9m-r4', 'i4')
    removals.beginRemoval('p9m-r5', 'i5')
    removals.reloadRemovalsForTests(); await events.resetEventsForTests()
    expect(removals.pendingRemoval('p9m-r4')).toMatchObject({ deletionId: gone, phase: 'gone' })
    expect(removals.pendingRemoval('p9m-r5')).toBeNull()
    expect(await removedEvents()).toEqual([expect.objectContaining({ name: 'p9m-r4', deletionId: gone })])
    fs.rmSync(dirOf('p9m-r5'), { recursive: true })
  })
  it('the snapshot holds the removals the web is not done with', async () => {
    const id = removals.beginRemoval('p9m-r6', 'i6'); removals.removalGone(id)
    expect((await events.snapshot()).pendingRemovals).toEqual([expect.objectContaining({ name: 'p9m-r6', deletionId: id })])
  })
})

describe('a create of a name being cleaned up', () => {
  it('is refused with a 409 the caller can try again after', () => {
    const err = new removals.CleaningUpError('p9m-x')
    expect(err).toMatchObject({ code: 'CLEANING_UP', message: 'p9m-x is still being cleaned up: try again in a moment' })
  })
})

describe('sandbox.removalDone', () => {
  it('only the event worker; its answer says whether it was the current one', async () => {
    const done = inProcessOps['sandbox.removalDone']
    for (const caller of [{ sub: 'admin', role: 'admin', via: 'admin-token' }, systemCaller('backup')] as Caller[]) {
      await expect(done(caller, { deletionId: 'x' })).rejects.toMatchObject({ status: 403 })
    }
    const id = removals.beginRemoval('p9m-r7', 'i'); removals.removalGone(id)
    expect(await done(systemCaller('events'), { deletionId: 'nope' })).toEqual({ done: false })
    expect(await done(systemCaller('events'), { deletionId: id })).toEqual({ done: true })
  })
})
