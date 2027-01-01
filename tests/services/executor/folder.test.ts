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
const { checked } = await import('../../../services/executor/checks')
const { createInProcessExecutor } = await import('../../../services/executor/inProcess')
const { forgetSandboxDir } = await import('../../../services/sandboxPaths')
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

it('sandbox.setTitle writes it, leaves one that is there when asked to, and checks it itself', async () => {
  const { titleOf } = await import('../../../services/title')
  const set = (a: { title: string; onlyIfNone?: boolean }) => executor().call(admin, 'sandbox.setTitle', { name: 'p9m-vm', ...a })
  expect(await set({ title: 'My folder', onlyIfNone: true })).toEqual({ title: 'My folder' })
  expect(await set({ title: 'Other', onlyIfNone: true })).toEqual({ title: 'My folder' })
  expect(await set({ title: ' Shop ' })).toEqual({ title: 'Shop' })
  await expect(set({ title: 'a\nb' })).rejects.toMatchObject({ status: 400 })
  expect(titleOf('p9m-vm')).toBe('Shop')
  expect(await set({ title: '' })).toEqual({ title: '' })
  expect(titleOf('p9m-vm')).toBe('')
})

it('sandbox.setAppNames writes the names', async () => {
  await executor().call(admin, 'sandbox.setAppNames', { name: 'p9m-vm', grants: ['shop', 'shop-*'] })
  expect(readGrants('p9m-vm')).toEqual(['shop', 'shop-*'])
})

it('sandbox.setAppNames checks them itself: what may not be granted is refused with the reason, and nothing is written', async () => {
  const other = path.join(root, 'bob', 'p9m-other')
  fs.mkdirSync(other, { recursive: true })
  fs.writeFileSync(path.join(other, 'docker-compose.yml'), 'services: {}\n')
  forgetSandboxDir()
  try {
    await executor().call(admin, 'sandbox.setAppNames', { name: 'p9m-other', grants: ['blog'] })
    await executor().call(admin, 'sandbox.setAppNames', { name: 'p9m-vm', grants: ['shop'] })
    for (const [grants, why] of [[['other-web'], /other-web: it overlaps the addresses of sandbox other/], [['blog'], /granted to another sandbox/], [['ok', 'x-docker'], /TCP address/], [['p9m'], /Purgatorium's own name/], [['a b'], /not a name/]] as const) {
      await expect(executor().call(admin, 'sandbox.setAppNames', { name: 'p9m-vm', grants: [...grants] })).rejects.toMatchObject({ status: 400, message: expect.stringMatching(why) })
      expect(readGrants('p9m-vm')).toEqual(['shop'])
    }
    // As the web writes them: once each, in small letters
    await executor().call(admin, 'sandbox.setAppNames', { name: 'p9m-vm', grants: ['Shop', 'shop', ' news-* '] })
    expect(readGrants('p9m-vm')).toEqual(['shop', 'news-*'])
  } finally { fs.rmSync(path.join(root, 'bob'), { recursive: true }); forgetSandboxDir() }
})

describe('the lock', () => {
  it('is set and taken away, and what waited for that is done', async () => {
    expect(await executor().call(alice, 'sandbox.lock', { name: 'p9m-vm' })).toMatchObject({ by: 'alice', role: 'user' })
    expect(lockOf('p9m-vm')).toMatchObject({ by: 'alice' })
    await executor().call(alice, 'sandbox.unlock', { name: 'p9m-vm' })
    expect(lockOf('p9m-vm')).toBeNull()
    await vi.waitFor(() => expect(migrateEgressOf).toHaveBeenCalledWith('p9m-vm'))
  })
  it('an admin\'s is not its owner\'s to take away or to take over, whatever the web looked at', async () => {
    setLock('p9m-vm', 'admin', 'admin')
    await expect(executor().call(alice, 'sandbox.unlock', { name: 'p9m-vm' })).rejects.toThrow(LockedError)
    await expect(executor().call(alice, 'sandbox.lock', { name: 'p9m-vm' })).rejects.toThrow(LockedError)
    expect(lockOf('p9m-vm')).toMatchObject({ by: 'admin', role: 'admin' })
    expect(migrateEgressOf).not.toHaveBeenCalled()
  })
  it('with an access token neither is done: 403; with a session, by the session\'s sub', async () => {
    fs.writeFileSync(path.join(dir, 'docker-compose.yml'), 'services:\n  sandbox:\n    labels:\n      p9m.owner: "alice"\n')
    forgetSandboxDir('p9m-vm')
    const exec = checked(createInProcessExecutor())
    const tokens = [{ sub: 'alice', role: 'user', via: 'token', tokenId: 't1' }, { sub: 'admin', role: 'admin', via: 'admin-token' }] as const
    for (const t of tokens) await expect(exec.call(t, 'sandbox.lock', { name: 'p9m-vm' })).rejects.toMatchObject({ status: 403, rule: 'only from a browser session: sandbox.lock' })
    expect(await exec.call(alice, 'sandbox.lock', { name: 'p9m-vm' })).toMatchObject({ by: 'alice', role: 'user' })
    for (const t of tokens) await expect(exec.call(t, 'sandbox.unlock', { name: 'p9m-vm' })).rejects.toMatchObject({ status: 403 })
    expect(lockOf('p9m-vm')).toMatchObject({ by: 'alice' })
    // Who did it is not the web's to say
    await expect(exec.call(alice, 'sandbox.unlock', { name: 'p9m-vm', role: 'admin' } as never)).rejects.toMatchObject({ status: 400 })
    await exec.call(alice, 'sandbox.unlock', { name: 'p9m-vm' })
    expect(lockOf('p9m-vm')).toBeNull()
  })
  it('unlocked, the web answers once a round of the watch that began meanwhile has ended', async () => {
    setLock('p9m-vm', 'alice', 'user')
    const locked: boolean[] = []
    watch.settled.mockImplementation(async () => { locked.push(lockOf('p9m-vm') !== null) })
    await unlockSandbox(alice, 'p9m-vm')
    expect(locked).toEqual([true, false])
  })
})
