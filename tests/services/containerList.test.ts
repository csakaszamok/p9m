import { describe, it, expect, vi, beforeEach } from 'vitest'

let asked = 0
vi.mock('../../services/docker', () => ({ listManagedContainersAfresh: vi.fn(async () => { asked++; return [{ name: 'p9m-a', status: 'running' }] }) }))

const { keptContainerList, forgetContainerList } = await import('../../services/containerList')
const { createInProcessExecutor } = await import('../../services/executor/inProcess')
const { announce } = await import('../../services/executor/events')
const sys = { sub: 'system', role: 'system', via: 'system', task: 'wake' } as const

beforeEach(() => { forgetContainerList(); asked = 0 })

describe('the shared container list', () => {
  it('the calls of a moment share one list of Docker', async () => {
    await Promise.all([keptContainerList(), keptContainerList(), keptContainerList()])
    await keptContainerList()
    expect(asked).toBe(1)
  })

  it('a read through the executor keeps it; an operation that changes something forgets it before and after', async () => {
    let seenInside = 0
    const ex = createInProcessExecutor({
      'sandboxes.list': async () => { await keptContainerList(); return [] },
      'sandbox.stop': async () => { await keptContainerList(); seenInside = asked; return undefined as never },
    } as never)
    await ex.call(sys, 'sandboxes.list', {})
    await ex.call(sys, 'sandboxes.list', {})
    expect(asked).toBe(1)
    await ex.call(sys, 'sandbox.stop', { name: 'p9m-a' })
    // Asked afresh inside (the list from before may be out of date), and again after (the stop changed it)
    expect(seenInside).toBe(2)
    await ex.call(sys, 'sandboxes.list', {})
    expect(asked).toBe(3)
  })

  it('the web\'s drains keep it; an event announced forgets it (a job in the background is no operation)', async () => {
    const ex = createInProcessExecutor({
      'sandboxes.list': async () => { await keptContainerList(); return [] },
      'audit.drain': async () => ({}), 'events.drain': async () => ({}),
    } as never)
    await ex.call(sys, 'sandboxes.list', {})
    await ex.call(sys, 'audit.drain', {} as never)
    await ex.call(sys, 'events.drain', {} as never)
    await ex.call(sys, 'sandboxes.list', {})
    expect(asked).toBe(1)
    announce({ kind: 'sandbox.stopped', name: 'p9m-a', incarnation: 'i' })
    await ex.call(sys, 'sandboxes.list', {})
    expect(asked).toBe(2)
  })

  it('giving out a sandbox\'s generated key keeps it', async () => {
    const ex = createInProcessExecutor({ 'sandboxes.list': async () => { await keptContainerList(); return [] }, 'sandbox.generatedKey': async () => null } as never)
    await ex.call(sys, 'sandboxes.list', {})
    await ex.call(sys, 'sandbox.generatedKey', { name: 'p9m-a' })
    await ex.call(sys, 'sandboxes.list', {})
    expect(asked).toBe(1)
  })

  it('a failing operation forgets it too', async () => {
    const ex = createInProcessExecutor({
      'sandboxes.list': async () => { await keptContainerList(); return [] },
      'sandbox.stop': async () => { throw new Error('docker says no') },
    } as never)
    await ex.call(sys, 'sandboxes.list', {})
    await expect(ex.call(sys, 'sandbox.stop', { name: 'p9m-a' })).rejects.toThrow('docker says no')
    await ex.call(sys, 'sandboxes.list', {})
    expect(asked).toBe(2)
  })

  it.each(['host.info', 'host.webNetworks', 'backup.config', 'backup.view', 'backup.brief', 'backup.overview', 'backup.page', 'egress.dropped', 'egress.gatewayStarted', 'egress.ping', 'claudeLogin.refresh', 'files.list', 'files.readText', 'audit.drain', 'events.drain', 'sandbox.removalPending'] as const)(
    '%s changes no container: it keeps the list', async op => {
      const ex = createInProcessExecutor({
        'sandboxes.list': async () => { await keptContainerList(); return [] },
        [op]: async () => null,
      } as never)
      await ex.call(sys, 'sandboxes.list', {})
      await ex.call(sys, op, {} as never)
      await ex.call(sys, 'sandboxes.list', {})
      expect(asked).toBe(1)
    })
})
