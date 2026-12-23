import { describe, it, expect, vi, afterEach } from 'vitest'
import { BETWEEN_PROCESSES, createInProcessExecutor, directDial, ExecutorError, inProcessOps } from '../../../services/executor/inProcess'
import type { OpName } from '../../../services/executor/ops'
import { executor, setExecutorForTests } from '../../../services/executor'
import type { Caller } from '../../../services/executor/types'

const admin: Caller = { sub: 'admin', role: 'admin', via: 'admin-token' }
afterEach(() => setExecutorForTests(null))

describe('the in-process executor', () => {
  it('refuses what is not wired yet, by its name', async () => {
    const e = createInProcessExecutor({})
    await expect(e.call(admin, 'host.info', {})).rejects.toBeInstanceOf(ExecutorError)
    await expect(e.call(admin, 'host.info', {})).rejects.toMatchObject({ status: 501, rule: 'not wired: host.info' })
  })
  it('calls the handler with the caller and what it was given; its error comes back as it is', async () => {
    const err = new TypeError('no')
    const stop = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(err)
    const e = createInProcessExecutor({ 'sandbox.stop': stop })
    await expect(e.call(admin, 'sandbox.stop', { name: 'p9m-a' })).resolves.toBeUndefined()
    expect(stop).toHaveBeenCalledWith(admin, { name: 'p9m-a' }, undefined)
    await expect(e.call(admin, 'sandbox.stop', { name: 'p9m-a' })).rejects.toBe(err)
  })
  it('does not begin what was given up already', async () => {
    const stop = vi.fn()
    await expect(createInProcessExecutor({ 'sandbox.stop': stop }).call(admin, 'sandbox.stop', { name: 'p9m-a' }, { signal: AbortSignal.abort() })).rejects.toThrow()
    expect(stop).not.toHaveBeenCalled()
  })
})

describe('executor()', () => {
  it('is one and the same, or the one a test gives', () => {
    const usual = executor()
    expect(executor()).toBe(usual)
    const other = createInProcessExecutor({})
    setExecutorForTests(other)
    expect(executor()).toBe(other)
    setExecutorForTests(null)
    expect(executor()).not.toBe(other)
  })
})

// Every operation by its name: a new one in ops.ts that is left out here fails to compile (satisfies), one listed that
// is not there too
const ALL_OPS = [
  'host.info',
  'host.webNetworks',
  'sandboxes.list',
  'sandbox.state',
  'sandbox.busy',
  'sandbox.stats',
  'sandbox.usage',
  'sandbox.disk',
  'sandbox.lastPrune', 'sandbox.remember',
  'sandbox.start',
  'sandbox.wake',
  'sandbox.wakeEnded',
  'sandbox.stop',
  'sandbox.restart',
  'sandbox.resume',
  'sandbox.deepSleep',
  'sandbox.create',
  'sandbox.created',
  'sandbox.remove',
  'timers.enforceLock',
  'timers.restartCompanions',
  'timers.keepPrune',
  'sandbox.setLimits',
  'sandbox.setSleep',
  'sandbox.setDiskLimit',
  'sandbox.setMounts',
  'sandbox.setAuthorizedKeys',
  'sandbox.addExtraKey',
  'sandbox.createGeneratedKey',
  'sandbox.generatedKey',
  'claudeCode.keys',
  'dockerKeys.rotate',
  'copyConsent.set',
  'copyConsent.take',
  'claudeLogin.forget',
  'claudeLogin.refresh',
  'sandbox.setAppNames',
  'sandbox.setPorts',
  'sandbox.lock',
  'sandbox.unlock',
  'files.list',
  'files.readText',
  'files.mkdir',
  'files.remove',
  'claudeCode.up',
  'inner.apps',
  'inner.containers',
  'inner.volumes',
  'inner.keys',
  'egress.change',
  'egress.dropped',
  'egress.ping',
  'egress.gatewayStarted',
  'egress.ready',
  'egress.setRanges',
  'egress.applyAll',
  'backup.config',
  'backup.view',
  'backup.brief',
  'backup.overview',
  'backup.page',
  'backup.setSchedule',
  'backup.run',
  'backup.restore',
  'events.drain',
  'sandbox.removalDone', 'sandbox.removalPending',
  'sandbox.quiet',
  'backup.restoreJob',
  'backup.restoreCreated',
  'backup.restoreCommit',
  'backup.restoreAbandon',
  'registry.token',
  'names.removed', 'names.clear', 'names.forget',
  'audit.drain', 'audit.event',
] as const satisfies readonly OpName[]
type Missing = Exclude<OpName, typeof ALL_OPS[number]>
const everyOpListed: [Missing] extends [never] ? true : Missing = true

describe('the operations', () => {
  it('each has its handler, but those between two processes', () => {
    expect(everyOpListed).toBe(true)
    expect(Object.keys(inProcessOps).sort()).toEqual(ALL_OPS.filter(op => !(BETWEEN_PROCESSES as readonly string[]).includes(op)).sort())
    expect([...new Set(ALL_OPS)]).toHaveLength(ALL_OPS.length)
  })
})

it("the tests' own way to a sandbox's Docker: refused where nothing listens, given up when asked to", async () => {
  await expect(directDial('127.0.0.1')).rejects.toMatchObject({ name: 'InnerError', why: 'refused' })
  await expect(directDial('127.0.0.1', AbortSignal.abort(new Error('gave up')))).rejects.toThrow('gave up')
})
