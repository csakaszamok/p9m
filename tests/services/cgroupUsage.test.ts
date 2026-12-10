import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { cgroupDirOf, readCgroup } from '../../services/cgroupUsage'

let root: string
const ID = 'b843e7927aa246118143091867bd37a5230058c353bdcca8f09989a2083e81b4'

function cgroup(rel: string, files: Record<string, string>) {
  const dir = join(root, rel)
  mkdirSync(dir, { recursive: true })
  for (const [f, v] of Object.entries(files)) writeFileSync(join(dir, f), v)
  return dir
}
const v2 = (usage: number, current: number, inactive: number, max: string) => ({
  'cpu.stat': `usage_usec ${usage}\nuser_usec 1\nsystem_usec 2\nnr_periods 0\n`,
  'memory.current': `${current}\n`,
  'memory.stat': `anon 1\nfile 2\nactive_file 3\ninactive_file ${inactive}\n`,
  'memory.max': `${max}\n`,
})

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'cgroup-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

describe('cgroupDirOf', () => {
  it('finds the container under the systemd driver (system.slice/docker-<id>.scope)', () => {
    const dir = cgroup(`system.slice/docker-${ID}.scope`, v2(1, 1, 0, 'max'))
    expect(cgroupDirOf(ID, root)).toBe(dir)
  })

  it('finds the container under the cgroupfs driver (docker/<id>, Docker Desktop)', () => {
    const dir = cgroup(`docker/${ID}`, v2(1, 1, 0, 'max'))
    expect(cgroupDirOf(ID, root)).toBe(dir)
  })

  it('gives null when the host cgroups are not there (not mounted, cgroup v1)', () => {
    expect(cgroupDirOf(ID, root)).toBeNull()
    expect(cgroupDirOf(ID, join(root, 'missing'))).toBeNull()
  })

  it('takes only a container id: nothing that could leave the cgroup tree', () => {
    cgroup('system.slice/docker-...scope', v2(1, 1, 0, 'max'))
    expect(cgroupDirOf('../etc', root)).toBeNull()
    expect(cgroupDirOf('..', root)).toBeNull()
  })
})

describe('readCgroup', () => {
  // A sysbox sandbox: its own processes in init.scope, the inner containers in docker/. Docker's stats count only
  // init.scope; the sandbox's own cgroup counts both.
  it('reads the whole sandbox: CPU time and memory without the inactive page cache', () => {
    cgroup(`system.slice/docker-${ID}.scope`, v2(76678642401, 2_000_000_000, 100_000_000, '17179869184'))
    cgroup(`system.slice/docker-${ID}.scope/init.scope`, v2(5, 250_000_000, 0, 'max'))
    expect(readCgroup(ID, root)).toEqual({ usageUsec: 76678642401, memory: 1_900_000_000, memoryMax: 17179869184 })
  })

  it('gives no memory limit for "max"', () => {
    cgroup(`docker/${ID}`, v2(10, 500, 0, 'max'))
    expect(readCgroup(ID, root)?.memoryMax).toBeNull()
  })

  it('gives null when a file is missing or unreadable', () => {
    cgroup(`docker/${ID}`, { 'cpu.stat': 'usage_usec 10\n' })
    expect(readCgroup(ID, root)).toBeNull()
    expect(readCgroup('0000', root)).toBeNull()
  })
})
