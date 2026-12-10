import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * A sandbox's CPU time and memory read from its own cgroup on the host (cgroup v2), not from Docker's stats.
 *
 * Docker's stats of a sysbox sandbox count only the `init.scope` child of its cgroup (the inner dockerd, frpc, sshd),
 * not the `docker/` child where its inner containers run: a sandbox using 2 cores and 2 GB showed 0.02 cores and
 * 236 MB. The container's own cgroup holds both. docker-compose.yml mounts the host's /sys/fs/cgroup read-only at
 * HOST_CGROUP_ROOT; without it (or on a cgroup v1 host) nothing is found and the sampler keeps Docker's stats.
 */
export interface CgroupReading { usageUsec: number; memory: number; memoryMax: number | null }

export const hostCgroupRoot = (env: NodeJS.ProcessEnv = process.env) => env.HOST_CGROUP_ROOT || '/host/sys/fs/cgroup'

/** Whether the host's cgroup v2 tree is there to read. */
export function hostCgroupsReadable(root = hostCgroupRoot()): boolean {
  return existsSync(join(root, 'cgroup.controllers'))
}

/** The container's cgroup: systemd driver (Linux hosts) or cgroupfs driver (Docker Desktop). */
export function cgroupDirOf(containerId: string, root = hostCgroupRoot()): string | null {
  if (!/^[0-9a-f]{12,64}$/.test(containerId)) return null
  for (const rel of [`system.slice/docker-${containerId}.scope`, `docker/${containerId}`]) {
    const dir = join(root, rel)
    if (existsSync(join(dir, 'cpu.stat'))) return dir
  }
  return null
}

/** CPU time so far and memory without the inactive page cache (as docker stats counts it); null if unreadable. */
export function readCgroup(containerId: string, root = hostCgroupRoot()): CgroupReading | null {
  const dir = cgroupDirOf(containerId, root)
  if (!dir) return null
  try {
    const usage = /^usage_usec (\d+)$/m.exec(readFileSync(join(dir, 'cpu.stat'), 'utf8'))
    if (!usage) return null
    const current = Number(readFileSync(join(dir, 'memory.current'), 'utf8').trim())
    const inactive = Number(/^inactive_file (\d+)$/m.exec(readFileSync(join(dir, 'memory.stat'), 'utf8'))?.[1] ?? 0)
    const max = readFileSync(join(dir, 'memory.max'), 'utf8').trim()
    if (!Number.isFinite(current)) return null
    return { usageUsec: Number(usage[1]), memory: Math.max(0, current - inactive), memoryMax: max === 'max' ? null : Number(max) }
  } catch {
    return null
  }
}
