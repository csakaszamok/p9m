import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-folder-'))
vi.stubEnv('SANDBOXES_DIR', root)
const calls: string[] = []
const execRun = vi.hoisted(() => vi.fn(async (_name: string, _cmd: string[]) => ({ code: 0, stdout: '', stderr: '' })))
vi.mock('../../../services/docker', () => ({ execRun }))
const writePorts = vi.hoisted(() => vi.fn())
vi.mock('../../../services/declaredPorts', async orig => ({ ...await orig<typeof import('../../../services/declaredPorts')>(), writePorts }))
const migrateEgressOf = vi.hoisted(() => vi.fn(async (_name: string) => false))
vi.mock('../../../services/egress/migration', () => ({ migrateEgressOf }))
const watch = vi.hoisted(() => ({ look: vi.fn(async () => {}), settled: vi.fn(async () => {}) }))
vi.mock('../../../services/lockWatch', () => ({ lockWatch: watch }))

const { executor } = await import('../../../services/executor')
const { LockedError, lockOf } = await import('../../../services/lock')
const { setLock } = await import('../../../services/lockWrite')
const { readGrants } = await import('../../../services/appNames')
const { unlockSandbox } = await import('../../../services/lockActions')

const admin = { sub: 'admin', role: 'admin', via: 'session' } as const
const alice = { sub: 'alice', role: 'user', via: 'session' } as const
const web = { port: 8080, name: 'web', type: 'http', access: 'public' } as const
const dir = path.join(root, 'alice', 'p9m-vm')

beforeEach(() => {
  vi.clearAllMocks()
  calls.length = 0
  execRun.mockImplementation(async () => { calls.push('reload'); return { code: 0, stdout: '', stderr: '' } })
  writePorts.mockImplementation(() => { calls.push('write') })
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), 'services: {}\n')
})
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

describe('sandbox.setPorts', () => {
  it('writes the list, then the machine reads it', async () => {
    expect(await executor().call(admin, 'sandbox.setPorts', { name: 'p9m-vm', ports: [web], reload: true })).toEqual({ applied: true })
    expect(calls).toEqual(['write', 'reload'])
    expect(writePorts).toHaveBeenCalledWith('p9m-vm', [web])
    expect(execRun).toHaveBeenCalledWith('p9m-vm', ['/p9m/bin/frpc', 'reload', '-c', '/run/p9m/frpc.toml'])
  })
  it('reload: false asks the machine nothing; without ports nothing is written', async () => {
    expect(await executor().call(admin, 'sandbox.setPorts', { name: 'p9m-vm', ports: [], reload: false })).toEqual({ applied: false })
    expect(calls).toEqual(['write'])
    expect(await executor().call(admin, 'sandbox.setPorts', { name: 'p9m-vm', reload: true })).toEqual({ applied: true })
    expect(calls).toEqual(['write', 'reload'])
  })
  it('a machine that refuses or does not answer: applied false, no error', async () => {
    execRun.mockResolvedValueOnce({ code: 1, stdout: '', stderr: 'refused' })
    expect(await executor().call(admin, 'sandbox.setPorts', { name: 'p9m-vm', reload: true })).toEqual({ applied: false })
    execRun.mockRejectedValueOnce(new Error('no such container'))
    expect(await executor().call(admin, 'sandbox.setPorts', { name: 'p9m-vm', reload: true })).toEqual({ applied: false })
  })
  it('a list that cannot be written is an error, and the machine is not asked', async () => {
    writePorts.mockImplementationOnce(() => { throw new Error('EACCES') })
    await expect(executor().call(admin, 'sandbox.setPorts', { name: 'p9m-vm', ports: [web], reload: true })).rejects.toThrow('EACCES')
    expect(execRun).not.toHaveBeenCalled()
  })
})

it('sandbox.setAppNames writes the names', async () => {
  await executor().call(admin, 'sandbox.setAppNames', { name: 'p9m-vm', grants: ['shop', 'shop-*'] })
  expect(readGrants('p9m-vm')).toEqual(['shop', 'shop-*'])
})

describe('the lock', () => {
  it('is set and taken away, and what waited for that is done', async () => {
    expect(await executor().call(alice, 'sandbox.lock', { name: 'p9m-vm', by: 'alice', role: 'user' })).toMatchObject({ by: 'alice', role: 'user' })
    expect(lockOf('p9m-vm')).toMatchObject({ by: 'alice' })
    await executor().call(alice, 'sandbox.unlock', { name: 'p9m-vm', role: 'user' })
    expect(lockOf('p9m-vm')).toBeNull()
    await vi.waitFor(() => expect(migrateEgressOf).toHaveBeenCalledWith('p9m-vm'))
  })
  it('an admin\'s is not its owner\'s to take away or to take over, whatever the web looked at', async () => {
    setLock('p9m-vm', 'admin', 'admin')
    await expect(executor().call(alice, 'sandbox.unlock', { name: 'p9m-vm', role: 'user' })).rejects.toThrow(LockedError)
    await expect(executor().call(alice, 'sandbox.lock', { name: 'p9m-vm', by: 'alice', role: 'user' })).rejects.toThrow(LockedError)
    expect(lockOf('p9m-vm')).toMatchObject({ by: 'admin', role: 'admin' })
    expect(migrateEgressOf).not.toHaveBeenCalled()
  })
  it('unlocked, the web answers once a round of the watch that began meanwhile has ended', async () => {
    setLock('p9m-vm', 'alice', 'user')
    const locked: boolean[] = []
    watch.settled.mockImplementation(async () => { locked.push(lockOf('p9m-vm') !== null) })
    await unlockSandbox(alice, 'p9m-vm')
    expect(locked).toEqual([true, false])
  })
})
