import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const { applyLimits } = await import('../../services/executor/settings')
const G = 1024 ** 3
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-res-'))
const file = path.join(dir, 'docker-compose.yml')
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

describe('applyLimits', () => {
  beforeEach(() => fs.writeFileSync(file, 'services:\n  sandbox:\n    image: x\n    cpus: 2\n    mem_limit: 4096m\n    memswap_limit: 4096m\n'))
  // freshUsage: what the sandbox uses right now (null: could not be read)
  const deps = (usage: number | null, update: () => Promise<void> = vi.fn(async () => {}), runtime: string | null = null) => ({
    composePath: () => file, update, freshUsage: vi.fn(async () => usage), runtime: () => runtime,
  })

  it('updates a running container in place, then writes the compose file', async () => {
    const d = deps(1 * G)
    expect(await applyLimits('p9m-x', 'running', { cpus: 1 }, d)).toEqual({ cpus: 1, memory: 4 * G })
    expect(fs.readFileSync(file, 'utf8')).toContain('cpus: 1\n')
    expect(d.update).toHaveBeenCalledWith('p9m-x', { cpus: 1, memory: 4 * G })
    expect(d.freshUsage).not.toHaveBeenCalled() // memory not lowered: nothing to check
  })

  it('refuses memory below what a running sandbox uses now, changing nothing', async () => {
    const before = fs.readFileSync(file, 'utf8')
    const d = deps(3 * G)
    await expect(applyLimits('p9m-x', 'running', { memory: 2 * G }, d)).rejects.toThrow('now using 3 GB: stop the sandbox first or choose more')
    expect(fs.readFileSync(file, 'utf8')).toBe(before)
    expect(d.update).not.toHaveBeenCalled()
  })

  // e.g. it just woke: lowering blind could make the kernel kill processes in it
  it('refuses to lower memory of a running sandbox whose use cannot be read', async () => {
    const before = fs.readFileSync(file, 'utf8')
    const d = deps(null)
    await expect(applyLimits('p9m-x', 'running', { memory: 2 * G }, d)).rejects.toThrow('cannot check its memory use right now: try again in a few seconds')
    expect(fs.readFileSync(file, 'utf8')).toBe(before)
  })

  it('leaves the compose file as it was when docker update fails', async () => {
    const before = fs.readFileSync(file, 'utf8')
    const d = deps(1 * G, vi.fn(async () => { throw new Error('Cannot update container: range of CPUs is from 0.01 to 2.00') }))
    await expect(applyLimits('p9m-x', 'running', { cpus: 3 }, d)).rejects.toThrow('range of CPUs')
    expect(fs.readFileSync(file, 'utf8')).toBe(before)
  })

  it('only writes the file for a deep-sleeping sandbox (no container to update)', async () => {
    const d = deps(null)
    await applyLimits('p9m-x', 'deep_sleep', { memory: 2 * G }, d)
    expect(fs.readFileSync(file, 'utf8')).toContain('mem_limit: 2048m')
    expect(d.update).not.toHaveBeenCalled()
  })
})

describe('applyLimits, qemu', () => {
  beforeEach(() => fs.writeFileSync(file, 'services:\n  sandbox:\n    image: x\n    cpus: 2\n    mem_limit: 4096m\n    memswap_limit: 4096m\n'))
  const d =(runtime: string | null) => ({ composePath: () => file, update: vi.fn(async () => {}), freshUsage: vi.fn(async () => 1 * G), runtime: () => runtime })

  it('refuses to lower memory of a running qemu sandbox, changing nothing', async () => {
    const before = fs.readFileSync(file, 'utf8')
    const x = d('qemu')
    await expect(applyLimits('p9m-x', 'running', { memory: 2 * G }, x)).rejects.toThrow('stop the sandbox first: its VM keeps the memory it started with')
    expect(fs.readFileSync(file, 'utf8')).toBe(before)
    expect(x.update).not.toHaveBeenCalled()
  })
  it('raising memory or changing CPU of a running qemu sandbox updates it and writes the file', async () => {
    const x = d('qemu')
    await applyLimits('p9m-x', 'running', { memory: 6 * G }, x)
    await applyLimits('p9m-x', 'running', { cpus: 1 }, x)
    expect(x.update).toHaveBeenCalledTimes(2)
    expect(fs.readFileSync(file, 'utf8')).toContain('cpus: 1\n')
  })
  it('a stopped qemu sandbox may lower memory', async () => {
    const x = d('qemu')
    expect((await applyLimits('p9m-x', 'exited', { memory: 2 * G }, x)).memory).toBe(2 * G)
  })
  // start-vm.sh exits below 832 MB (512 for the VM, 320 for QEMU): the container would restart forever
  it.each(['running', 'exited', 'deep_sleep'])('refuses memory below 832 MB for a qemu sandbox (%s), changing nothing', async status => {
    const before = fs.readFileSync(file, 'utf8')
    const x = d('qemu')
    await expect(applyLimits('p9m-x', status, { memory: 831 * 1024 ** 2 }, x)).rejects.toMatchObject({
      code: 'QEMU_MEMORY', message: 'a qemu sandbox needs at least 832 MB of memory: 512 MB for its VM and 320 MB for QEMU',
    })
    expect(fs.readFileSync(file, 'utf8')).toBe(before)
    expect(x.update).not.toHaveBeenCalled()
    expect((await applyLimits('p9m-x', 'exited', { memory: 832 * 1024 ** 2 }, x)).memory).toBe(832 * 1024 ** 2)
  })
  it.each(['kata', 'sysbox', 'dind'])('%s may go below 832 MB', async rt => {
    expect((await applyLimits('p9m-x', 'exited', { memory: 512 * 1024 ** 2 }, d(rt))).memory).toBe(512 * 1024 ** 2)
  })
  it.each(['kata', 'sysbox', 'dind'])('%s lowers memory as before', async rt => {
    const x = d(rt)
    expect((await applyLimits('p9m-x', 'running', { memory: 2 * G }, x)).memory).toBe(2 * G)
  })
})
