import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { HostMount } from '../../../services/hostMounts'

const inside = vi.hoisted(() => ({ statusOf: vi.fn(), setMounts: vi.fn(), applyLimits: vi.fn(), setDiskLimit: vi.fn(), updateSleepSettings: vi.fn() }))
vi.mock('../../../services/executor/settings', () => inside)
vi.mock('../../../services/sleepSession', () => ({ primeSablierSession: vi.fn(async () => true), openSleepSession: vi.fn() }))
const listed = vi.hoisted(() => ({ rows: [] as unknown[] }))
vi.mock('../../../services/executor/list', async orig => ({ ...(await orig<object>()), listSandboxes: async () => listed.rows }))
vi.mock('../../../services/sleepTimes', () => ({ sleepTimes: vi.fn(async () => ({ stops_in: null })) }))
vi.mock('../../../services/hostMounts', async orig => ({ ...(await orig<typeof import('../../../services/hostMounts')>()), mountsOf: () => [{ host: '/srv/shared', target: '/data', readonly: true }] }))

const { executor } = await import('../../../services/executor')
const { MountError, readMounts, withMounts } = await import('../../../services/hostMounts')
const { forgetSandboxDir } = await import('../../../services/sandboxPaths')
const { addMount, removeMount, setSleep } = await import('../../../services/sandboxSettings')
const { openSleepSession, primeSablierSession } = await import('../../../services/sleepSession')
const admin = { sub: 'admin', role: 'admin', via: 'admin-token' } as const
const A = 'p9m-a'
const mount = { host: '/srv/shared', target: '/data', readonly: true }

beforeEach(() => {
  vi.clearAllMocks()
  inside.statusOf.mockResolvedValue('running')
  inside.setMounts.mockImplementation(async (_n: string, _s: string, mounts: unknown) => mounts)
})

describe('the operations: with the status the sandbox has now, not the caller\'s', () => {
  it('sandbox.setMounts', async () => {
    expect(await executor().call(admin, 'sandbox.setMounts', { name: A, mounts: [mount] })).toEqual([mount])
    expect(inside.setMounts).toHaveBeenCalledExactlyOnceWith(A, 'running', [mount])
  })
  it('a refused mount reaches the caller as it is', async () => {
    const refused = new MountError('target is a system folder', 400)
    inside.setMounts.mockRejectedValue(refused)
    await expect(executor().call(admin, 'sandbox.setMounts', { name: A, mounts: [mount] })).rejects.toBe(refused)
  })
  it('sandbox.setLimits, sandbox.setSleep, sandbox.setDiskLimit', async () => {
    inside.statusOf.mockResolvedValue('exited')
    inside.applyLimits.mockResolvedValue({ cpus: 3, memory: 1 })
    expect(await executor().call(admin, 'sandbox.setLimits', { name: A, limits: { cpus: 3 } })).toEqual({ cpus: 3, memory: 1 })
    expect(inside.applyLimits).toHaveBeenCalledExactlyOnceWith(A, 'exited', { cpus: 3 })
    await executor().call(admin, 'sandbox.setSleep', { name: A, changes: { idle_timeout: '1h' } })
    expect(inside.updateSleepSettings).toHaveBeenCalledExactlyOnceWith(A, 'exited', { idle_timeout: '1h' })
    await executor().call(admin, 'sandbox.setDiskLimit', { name: A, bytes: 5 })
    expect(inside.setDiskLimit).toHaveBeenCalledExactlyOnceWith(A, 5)
  })
})

describe('the web around them', () => {
  it('a new sleep time of a running sandbox renews its session, else nothing does', async () => {
    const settings = { idle_timeout: 'off', deep_sleep_after: '7d' }
    inside.updateSleepSettings.mockResolvedValue({ settings, renew: true })
    expect(await setSleep(admin, A, { idle_timeout: 'off' })).toEqual(settings)
    expect(primeSablierSession).toHaveBeenCalledExactlyOnceWith(A, 3)
    vi.mocked(primeSablierSession).mockClear()
    inside.updateSleepSettings.mockResolvedValue({ settings, renew: false })
    await setSleep(admin, A, { deep_sleep_after: '7d' })
    expect(primeSablierSession).not.toHaveBeenCalled()
  })
  it('a session that cannot be renewed does not fail the change', async () => {
    const settings = { idle_timeout: 'off', deep_sleep_after: '7d' }
    inside.updateSleepSettings.mockResolvedValue({ settings, renew: true })
    vi.mocked(primeSablierSession).mockRejectedValueOnce(new Error('no router'))
    expect(await setSleep(admin, A, { idle_timeout: 'off' })).toEqual(settings)
  })
  it('a running sandbox made anew with other mounts gets its session, also when Docker refused them; an asleep one none', async () => {
    expect(await removeMount(admin, A, 'running', '/data/')).toEqual({ mounts: [], also: [] })
    expect(inside.setMounts).toHaveBeenCalledWith(A, 'running', [])
    inside.setMounts.mockRejectedValueOnce(new MountError('Docker refused it', 409))
    await expect(removeMount(admin, A, 'running', '/data')).rejects.toBeInstanceOf(MountError)
    expect(openSleepSession).toHaveBeenCalledTimes(2)
    await removeMount(admin, A, 'exited', '/data')
    expect(openSleepSession).toHaveBeenCalledTimes(2)
    await expect(removeMount(admin, A, 'running', '/other')).rejects.toMatchObject({ status: 404 })
  })
  it('one that was asleep and is in deep sleep since: said, with what keeps it from starting', async () => {
    listed.rows = [{ name: A, owner: 'admin', status: 'deep_sleep', not_moved: 'a disk is below /srv/x' }]
    try {
      expect(await removeMount(admin, A, 'exited', '/data')).toEqual({ mounts: [], also: [], deepSleep: { why: 'a disk is below /srv/x' } })
      expect(await removeMount(admin, A, 'deep_sleep', '/data')).toEqual({ mounts: [], also: [] })
      listed.rows = [{ name: A, owner: 'admin', status: 'exited' }]
      expect(await removeMount(admin, A, 'exited', '/data')).toEqual({ mounts: [], also: [] })
    } finally { listed.rows = [] }
  })
  it('refused before anything was made anew: its session is left as it is', async () => {
    for (const err of [new MountError('mount it read-only', 400), new Error('held')]) {
      inside.setMounts.mockRejectedValueOnce(err)
      await expect(removeMount(admin, A, 'running', '/data')).rejects.toBe(err)
    }
    expect(openSleepSession).not.toHaveBeenCalled()
  })
})

describe('mounts changed at the same moment', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-mounts-'))
  const dir = path.join(root, 'alice', A)
  afterAll(() => { vi.unstubAllEnvs(); forgetSandboxDir(); fs.rmSync(root, { recursive: true, force: true }) })
  it('each starts from what the one before wrote: none is lost, also after one that was refused', async () => {
    vi.stubEnv('SANDBOXES_DIR', root)
    vi.stubEnv('HOST_MOUNT_ROOTS', '/srv')
    forgetSandboxDir()
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'docker-compose.yml')
    fs.writeFileSync(file, 'services:\n  sandbox:\n    image: x\n')
    inside.setMounts.mockImplementation(async (_n: string, _s: string, mounts: HostMount[]) => {
      await new Promise(r => setTimeout(r, 5))
      if (mounts.some(m => m.target === '/bad')) throw new MountError('Docker refused it', 409)
      fs.writeFileSync(file, withMounts(fs.readFileSync(file, 'utf8'), mounts, { stack: 'p9m', roots: ['/srv'] }))
      return mounts
    })
    const r = await Promise.allSettled(['/a', '/bad', '/b', '/a'].map(target => addMount(admin, A, 'exited', { host: '/srv/x', target })))
    expect(r.map(x => x.status)).toEqual(['fulfilled', 'rejected', 'fulfilled', 'rejected'])
    expect(readMounts(fs.readFileSync(file, 'utf8')).map(m => m.target)).toEqual(['/a', '/b'])
  })
})
