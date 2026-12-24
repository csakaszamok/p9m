import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-boost-'))
vi.stubEnv('SANDBOXES_DIR', path.join(root, 'sandboxes'))
vi.stubEnv('HOST_CGROUP_ROOT', path.join(root, 'cgroup'))
afterAll(() => { vi.useRealTimers(); fs.rmSync(root, { recursive: true, force: true }) })

const ID = 'a'.repeat(64)
/** Docker, which outlives an executor: the shares each container has, by name; `fail`: its next updates fail so */
const docker = vi.hoisted(() => ({ shares: new Map<string, number>(), fail: [] as object[], unseen: 0, runtime: 'sysbox-runc', set: [] as number[] }))
vi.mock('../../../services/dockerClient', () => ({ dockerSocketPath: () => '', dockerode: () => ({ getContainer: (id: string) => {
  const name = id.length === 64 ? 'p9m-a' : id
  const there = () => { if (!docker.shares.has(name)) throw Object.assign(new Error('no such container'), { statusCode: 404 }) }
  return {
    inspect: async () => {
      if (docker.unseen > 0) { docker.unseen--; throw new Error('Docker is busy') }
      there(); return { Id: 'a'.repeat(64), HostConfig: { CpuShares: docker.shares.get(name), Runtime: docker.runtime } }
    },
    update: async (body: { CpuShares: number }) => {
      const err = docker.fail.shift()
      if (err) throw err
      there()
      expect(Object.keys(body)).toEqual(['CpuShares'])
      docker.shares.set(name, body.CpuShares); docker.set.push(body.CpuShares)
    },
  }
} }) }))

const FILE = path.join(root, 'sandboxes/admin/p9m-a/docker-compose.yml')
const write = (text: string) => { fs.mkdirSync(path.dirname(FILE), { recursive: true }); fs.writeFileSync(FILE, text) }
/** What the kernel has for it, as the runtime reckons 4096 shares; null: it does not run */
const weight = (n: number | null) => {
  const dir = path.join(root, 'cgroup', `system.slice/docker-${ID}.scope`)
  fs.rmSync(dir, { recursive: true, force: true })
  if (n !== null) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'cpu.stat'), ''); fs.writeFileSync(path.join(dir, 'cpu.weight'), `${n}\n`) }
}
/** A new executor: nothing in its memory */
const executor = async () => { vi.resetModules(); return import('../../../services/executor/startBoost') }
const never = async () => false

beforeEach(() => {
  vi.useFakeTimers()
  docker.shares = new Map([['p9m-a', 0]]); docker.fail = []; docker.unseen = 0; docker.runtime = 'sysbox-runc'; docker.set = []
  write('services: {sandbox: {image: x}}')
  fs.mkdirSync(path.join(root, 'cgroup'), { recursive: true }); fs.writeFileSync(path.join(root, 'cgroup/cgroup.controllers'), 'cpu')
  weight(157)
})

describe('the CPU weight of a new sandbox', () => {
  it('goes back once its Docker answers, to what weighs as much as none set', async () => {
    // No weight to read, it does not run: as its runtime reckons
    for (const [now, runtime, back] of [[157, 'sysbox-runc', 2598], [302, 'runc', 1024], [157, 'runc', 2598], [null, 'sysbox-runc', 2598], [null, 'runc', 1024], [null, 'kata', 1024]] as const) {
      weight(now); docker.runtime = runtime
      const { boostStart } = await executor()
      let up = false
      await boostStart('p9m-a', FILE, ID, async () => up)
      expect(docker.shares.get('p9m-a')).toBe(4096)
      await vi.advanceTimersByTimeAsync(5000)
      expect(docker.shares.get('p9m-a')).toBe(4096)
      up = true
      await vi.advanceTimersByTimeAsync(1000)
      expect(docker.shares.get('p9m-a')).toBe(back)
    }
  })

  it('after a minute at the latest; with cgroup v1 to 1024', async () => {
    fs.rmSync(path.join(root, 'cgroup/cgroup.controllers'))
    await (await executor()).boostStart('p9m-a', FILE, ID, never)
    await vi.advanceTimersByTimeAsync(58_000)
    expect(docker.shares.get('p9m-a')).toBe(4096)
    await vi.advanceTimersByTimeAsync(3000)
    expect(docker.shares.get('p9m-a')).toBe(1024)
  })

  it('one of its own in the file stays, and there is no other', async () => {
    const { boostStart, dropLeftBoosts } = await executor()
    for (const text of ['services: {sandbox: {cpu_shares: 4096}}', 'services: {sandbox: {extends: {service: b}}, b: {cpu_shares: 4096}}', 'include: [b.yml]\nservices: {sandbox: {}}', '{']) {
      write(text)
      docker.shares.set('p9m-a', 4096)
      await boostStart('p9m-a', FILE, ID, never)
      await dropLeftBoosts()
      expect(docker.set, text).toEqual([])
    }
  })

  it('a Docker that refuses it: the start goes on; one that does not put it back is asked again', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { boostStart } = await executor()
    docker.fail = [new Error('refused')]
    await boostStart('p9m-a', FILE, ID, async () => true)
    expect(warned).toHaveBeenCalledWith(expect.stringContaining('refused'))
    await vi.advanceTimersByTimeAsync(1000)
    await boostStart('p9m-a', FILE, ID, async () => true)
    docker.fail = [new Error('busy'), new Error('busy')]
    await vi.advanceTimersByTimeAsync(2000)
    expect(docker.shares.get('p9m-a')).toBe(4096)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(docker.shares.get('p9m-a')).toBe(2598)
    warned.mockRestore()
  })

  it('an executor killed in between: the next one puts it back at its start, and leaves its own new ones', async () => {
    const first = await executor()
    await first.boostStart('p9m-a', FILE, ID, never)
    vi.clearAllTimers() // killed
    const next = await executor()
    await next.dropLeftBoosts()
    expect(docker.shares.get('p9m-a')).toBe(2598)
    await next.boostStart('p9m-a', FILE, ID, never)
    await next.dropLeftBoosts()
    expect(docker.shares.get('p9m-a')).toBe(4096)
    docker.shares.clear() // removed meanwhile
    await next.dropLeftBoosts()
    await vi.advanceTimersByTimeAsync(62_000)
    expect(docker.shares.size).toBe(0)
  })

  it('a Docker too busy at the executor\'s start is asked again, for the one left too', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {})
    docker.shares.set('p9m-a', 4096)
    docker.unseen = 2; docker.fail = [new Error('busy')]
    const left = (await executor()).dropLeftBoosts()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(docker.shares.get('p9m-a')).toBe(4096)
    await vi.advanceTimersByTimeAsync(10_000)
    await left
    expect(docker.shares.get('p9m-a')).toBe(2598)
    // Never without end
    docker.shares.set('p9m-a', 4096); docker.unseen = Infinity
    const never = (await executor()).dropLeftBoosts()
    await vi.advanceTimersByTimeAsync(300_000)
    await never
    expect(warned).toHaveBeenCalledWith(expect.stringContaining('p9m-a'))
    warned.mockRestore()
  })
})
