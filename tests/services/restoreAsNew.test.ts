import { describe, expect, it, vi } from 'vitest'
import { abandonMessage, askRestore, driveRestore, isRefusal } from '../../services/restoreAsNew'
import { systemCaller } from '../../services/executor'
import { OP_SCHEMAS } from '../../services/executor/wire'
import type { Executor, RestoreJobView } from '../../services/executor/ops'
import type { Principal } from '../../services/principal'

const ANN = { sub: 'ann@x', role: 'user', via: 'session' } as Principal

/** The executor's answers, in order per op; what it was asked */
function fakeExecutor(answers: Record<string, Array<unknown | Error>>) {
  const calls: Array<[string, unknown]> = []
  const exec = {
    call: vi.fn(async (_caller: unknown, op: string, args: unknown) => {
      calls.push([op, args])
      const list = answers[op] ?? []
      const next = list.length > 1 ? list.shift() : list[0]
      if (next instanceof Error) throw next
      return next
    }),
  } as unknown as Executor
  return { exec, calls, ops: () => calls.map(c => c[0]) }
}
const view = (phase: RestoreJobView['phase'], more: Partial<RestoreJobView> = {}): RestoreJobView => ({ phase, name: 'p9m-new', ...more })
const SETTINGS = { name: 'new', create_inner_stack: false, runtime: 'sysbox' }
const created = () => vi.fn(async () => Response.json({ name: 'p9m-new' }, { status: 201 }))
const quick = { pollMs: 1, waitMs: 1000 }

describe('a restore as new, driven by the web', () => {
  it('waits until it is prepared, makes it as the person who asked with the job, then created and commit', async () => {
    const { exec, ops, calls } = fakeExecutor({ 'backup.restoreJob': [view('preparing'), view('preparing'), view('prepared', { settings: SETTINGS })], 'backup.restoreCreated': [undefined], 'backup.restoreCommit': [{ phase: 'committed' }] })
    const create = created()
    await driveRestore(ANN, 'j1', 'p9m-new', exec, { ...quick, create })
    expect(create).toHaveBeenCalledWith(ANN, SETTINGS, { restoreJob: 'j1' })
    expect(ops()).toEqual(['backup.restoreJob', 'backup.restoreJob', 'backup.restoreJob', 'backup.restoreCreated', 'backup.restoreCommit'])
    expect(calls[3][1]).toEqual({ jobId: 'j1', name: 'p9m-new' })
  })
  // The one change of policy: the web's create checks the quota, keys and creator token, as for any create
  it("refused by the web's create (over the quota): given up with that reason, before anything is loaded", async () => {
    const { exec, ops, calls } = fakeExecutor({ 'backup.restoreJob': [view('prepared', { settings: SETTINGS })], 'backup.restoreAbandon': [undefined] })
    const create = vi.fn(async () => Response.json({ error: 'You have reached your quota of 2 sandboxes' }, { status: 403 }))
    await driveRestore(ANN, 'j1', 'p9m-new', exec, { ...quick, create })
    expect(ops()).toEqual(['backup.restoreJob', 'backup.restoreAbandon'])
    expect(calls[1][1]).toEqual({ jobId: 'j1', message: 'You have reached your quota of 2 sandboxes' })
  })
  it.each<[string, () => Promise<Response>]>([
    ['answers 500', async () => Response.json({ error: 'reason X' }, { status: 500 })],
    ['throws', async () => { throw new Error('reason X') }],
  ])('the create %s: the executor is asked whether the job\'s sandbox is there; not: given up, saying the name may be taken', async (_, make) => {
    const notThere = Object.assign(new Error('p9m-new is not the sandbox made for this restore'), { code: 'INVALID' })
    const { exec, calls, ops } = fakeExecutor({ 'backup.restoreJob': [view('prepared', { settings: SETTINGS })], 'backup.restoreCreated': [notThere], 'backup.restoreAbandon': [undefined] })
    const create = vi.fn(make)
    await driveRestore(ANN, 'j1', 'p9m-new', exec, { ...quick, create })
    expect(create).toHaveBeenCalledTimes(1) // never made twice
    expect(ops()).toEqual(['backup.restoreJob', 'backup.restoreJob', 'backup.restoreCreated', 'backup.restoreAbandon'])
    expect(calls.at(-1)).toEqual(['backup.restoreAbandon', { jobId: 'j1', message: expect.stringMatching(/^reason X\. The name p9m-new may be taken now/) }])
  })
  it('an unsure create still under way in the executor: asked about only once it is over', async () => {
    const { exec, ops } = fakeExecutor({ 'backup.restoreJob': [view('prepared', { settings: SETTINGS }), view('prepared', { making: true }), view('prepared', { making: true }), view('created')], 'backup.restoreCreated': [undefined], 'backup.restoreCommit': [{ phase: 'committed' }] })
    await driveRestore(ANN, 'j1', 'p9m-new', exec, { ...quick, create: vi.fn(async () => { throw new Error('timed out') }) })
    expect(ops()).toEqual(['backup.restoreJob', 'backup.restoreJob', 'backup.restoreJob', 'backup.restoreJob', 'backup.restoreCreated', 'backup.restoreCommit'])
  })
  it('the create\'s answer lost, the sandbox made all the same: taken as made, and filled', async () => {
    const { exec, ops } = fakeExecutor({ 'backup.restoreJob': [view('prepared', { settings: SETTINGS })], 'backup.restoreCreated': [undefined], 'backup.restoreCommit': [{ phase: 'committed' }] })
    await driveRestore(ANN, 'j1', 'p9m-new', exec, { ...quick, create: vi.fn(async () => { throw new Error('socket hang up') }) })
    expect(ops()).toEqual(['backup.restoreJob', 'backup.restoreJob', 'backup.restoreCreated', 'backup.restoreCommit'])
  })
  it('a socket\'s error code is no refusal: asked again', async () => {
    const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
    const { exec, ops } = fakeExecutor({ 'backup.restoreJob': [view('prepared', { settings: SETTINGS })], 'backup.restoreCreated': [reset, undefined], 'backup.restoreCommit': [{ phase: 'committed' }] })
    await driveRestore(ANN, 'j1', 'p9m-new', exec, { ...quick, create: created() })
    expect(ops()).toEqual(['backup.restoreJob', 'backup.restoreCreated', 'backup.restoreCreated', 'backup.restoreCommit'])
  })
  it('a job that failed while it was prepared: nothing is made', async () => {
    const { exec, ops } = fakeExecutor({ 'backup.restoreJob': [view('failed', { message: 'no longer in the storage' })] })
    const create = created()
    await driveRestore(ANN, 'j1', 'p9m-new', exec, { ...quick, create })
    expect(create).not.toHaveBeenCalled()
    expect(ops()).toEqual(['backup.restoreJob'])
  })
  it('a step the executor did not answer is asked again; a refusal is not', async () => {
    const busy = Object.assign(new Error('refused'), { code: 'INVALID' })
    const lost = fakeExecutor({ 'backup.restoreJob': [view('prepared', { settings: SETTINGS })], 'backup.restoreCreated': [new Error('socket hang up'), undefined], 'backup.restoreCommit': [new Error('timeout'), { phase: 'committed' }] })
    await driveRestore(ANN, 'j1', 'p9m-new', lost.exec, { ...quick, create: created() })
    expect(lost.ops()).toEqual(['backup.restoreJob', 'backup.restoreCreated', 'backup.restoreCreated', 'backup.restoreCommit', 'backup.restoreCommit'])
    const refused = fakeExecutor({ 'backup.restoreJob': [view('prepared', { settings: SETTINGS })], 'backup.restoreCreated': [busy], 'backup.restoreAbandon': [undefined] })
    await driveRestore(ANN, 'j1', 'p9m-new', refused.exec, { ...quick, create: created() })
    expect(refused.ops()).toEqual(['backup.restoreJob', 'backup.restoreCreated', 'backup.restoreAbandon'])
  })
  it('not prepared in time: given up', async () => {
    const { exec, calls } = fakeExecutor({ 'backup.restoreJob': [view('preparing')], 'backup.restoreAbandon': [undefined] })
    await driveRestore(ANN, 'j1', 'p9m-new', exec, { pollMs: 1, waitMs: 5, create: created() })
    expect(calls.at(-1)).toEqual(['backup.restoreAbandon', { jobId: 'j1', message: 'The backup was not looked at in time' }])
  })
  it('askRestore: in place, nothing more; as new, its job is driven and the name answered at once', async () => {
    const inPlace = fakeExecutor({ 'backup.restore': [{ name: 'p9m-shop' }] })
    expect(await askRestore(ANN, { of: { sandbox: 'p9m-shop' }, entryId: 'e', way: { how: 'restore_in_place', typed: null } }, inPlace.exec)).toEqual({ name: 'p9m-shop' })
    expect(inPlace.ops()).toEqual(['backup.restore'])
    const asNew = fakeExecutor({ 'backup.restore': [{ name: 'p9m-new', jobId: 'j1' }], 'backup.restoreJob': [view('failed')] })
    expect(await askRestore(ANN, { of: { sandbox: 'p9m-shop' }, entryId: 'e', way: { how: 'restore_as_new' } }, asNew.exec)).toEqual({ name: 'p9m-new' })
    await vi.waitFor(() => expect(asNew.ops()).toEqual(['backup.restore', 'backup.restoreJob']))
  })
})

describe('a restore as new whose person signed out', () => {
  it('only the request itself is made as them; every step after it is the follow-up the executor opened', async () => {
    const { exec } = fakeExecutor({ 'backup.restore': [{ name: 'p9m-new', jobId: 'j1' }], 'backup.restoreJob': [view('prepared', { settings: SETTINGS })], 'backup.restoreCreated': [undefined], 'backup.restoreCommit': [{ phase: 'committed' }] })
    await driveRestore(ANN, 'j1', 'p9m-new', exec, { ...quick, create: created() })
    const { exec: refused } = fakeExecutor({ 'backup.restoreJob': [view('prepared', { settings: SETTINGS })], 'backup.restoreAbandon': [undefined] })
    await driveRestore(ANN, 'j1', 'p9m-new', refused, { ...quick, create: vi.fn(async () => Response.json({ error: 'x' }, { status: 409 })) })
    const callers = [exec, refused].flatMap(e => vi.mocked(e.call).mock.calls.map(c => c[0]))
    expect(callers).toHaveLength(5)
    expect(callers.every(c => JSON.stringify(c) === JSON.stringify(systemCaller('follow-up')))).toBe(true)
    await askRestore(ANN, { of: { sandbox: 'p9m-shop' }, entryId: 'e', way: { how: 'restore_as_new' } }, fakeExecutor({ 'backup.restore': [{ name: 'p9m-new' }] }).exec)
  })
  it('a step refused because the job is over (its answer was lost, or it failed there): nothing more, and no error', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const closed = Object.assign(new Error('follow-up: this restore is over'), { status: 403 })
      const done = fakeExecutor({ 'backup.restoreJob': [view('prepared', { settings: SETTINGS }), view('done')], 'backup.restoreCreated': [undefined], 'backup.restoreCommit': [new Error('socket hang up'), closed] })
      await driveRestore(ANN, 'j1', 'p9m-new', done.exec, { ...quick, create: created() })
      expect(done.ops()).toEqual(['backup.restoreJob', 'backup.restoreCreated', 'backup.restoreCommit', 'backup.restoreCommit', 'backup.restoreJob'])
      expect(errors).not.toHaveBeenCalled()
      // The executor started again: it knows no such job, which is said
      const gone = fakeExecutor({ 'backup.restoreJob': [view('prepared', { settings: SETTINGS }), closed], 'backup.restoreCreated': [closed], 'backup.restoreAbandon': [closed] })
      await driveRestore(ANN, 'j1', 'p9m-new', gone.exec, { ...quick, create: created() })
      expect(errors.mock.calls.length).toBeGreaterThan(0)
    } finally { errors.mockRestore() }
  })
})

describe("a restore's reason to give up", () => {
  const takes = (message: string) => OP_SCHEMAS['backup.restoreAbandon']({ jobId: '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f', message }, 'args').ok
  it('always fits what the executor takes: 2000 kept, 2001 cut, NUL taken out, empty given words', () => {
    expect(abandonMessage('a'.repeat(2000))).toBe('a'.repeat(2000))
    expect(abandonMessage('a'.repeat(2001))).toHaveLength(2000)
    expect(takes('a'.repeat(2001))).toBe(false)
    for (const raw of ['a'.repeat(2001), 'x\u0000y', '', 'b'.repeat(50_000)]) expect(takes(abandonMessage(raw)), raw.slice(0, 10)).toBe(true)
  })
})

it("the executor's codes that refuse, as they come over the wire", () => {
  for (const code of ['OFF', 'NOT_FOUND', 'NO_BACKUP', 'NOT_ALLOWED', 'CONSENT_REQUIRED', 'INVALID', 'BUSY', 'UNAVAILABLE']) expect(isRefusal({ code }), code).toBe(true)
  expect(isRefusal({ code: 'ECONNRESET' })).toBe(false)
})
