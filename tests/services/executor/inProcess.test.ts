import { describe, it, expect, vi, afterEach } from 'vitest'
import { createInProcessExecutor, ExecutorError } from '../../../services/executor/inProcess'
import { executor, setExecutorForTests } from '../../../services/executor'
import type { Caller } from '../../../services/executor/types'

const admin: Caller = { sub: 'admin', role: 'admin', via: 'admin-token' }
afterEach(() => setExecutorForTests(null))

describe('the in-process executor', () => {
  it('refuses what is not wired yet, by its name', async () => {
    const e = createInProcessExecutor({})
    await expect(e.call(admin, 'host.info', {})).rejects.toBeInstanceOf(ExecutorError)
    await expect(e.call(admin, 'host.info', {})).rejects.toMatchObject({ status: 501, rule: 'not wired: host.info' })
    await expect(e.shell(admin, 'p9m-a', { cols: 80, rows: 24 })).rejects.toMatchObject({ status: 501, rule: 'not wired: shell' })
    await expect(e.download(admin, 'p9m-a', '/root/x')).rejects.toMatchObject({ status: 501, rule: 'not wired: download' })
    await expect(e.upload(admin, 'p9m-a', '/root/x', Buffer.from('x'))).rejects.toMatchObject({ status: 501, rule: 'not wired: upload' })
  })
  it('calls the handler with the caller and what it was given; its error comes back as it is', async () => {
    const err = new TypeError('no')
    const stop = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(err)
    const e = createInProcessExecutor({ 'sandbox.stop': stop })
    await expect(e.call(admin, 'sandbox.stop', { name: 'p9m-a' })).resolves.toBeUndefined()
    expect(stop).toHaveBeenCalledWith(admin, { name: 'p9m-a' })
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
