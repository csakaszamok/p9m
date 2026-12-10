import fs from 'fs'
import { readLimits, withLimits, resourceDefaults, formatBytes, type Limits } from './resources'
import { updateResources, containerStats } from './docker'
import { usageFromStats } from './usageSampler'
import { memoryTooSmall } from './capacity'
import { composePathOf } from './sleepSettings'
import yaml from 'js-yaml'

/** The sandbox's `p9m.runtime` label from its compose file; null for one without it (or unreadable). */
export function runtimeOf(name: string, composePath = composePathOf(name)): string | null {
  try {
    const doc = yaml.load(fs.readFileSync(composePath, 'utf8')) as { services?: { sandbox?: { labels?: Record<string, unknown> } } } | null
    const rt = doc?.services?.sandbox?.labels?.['p9m.runtime']
    return typeof rt === 'string' && rt ? rt : null
  } catch { return null }
}

/** The sandbox's limits from its compose file; null for one without (or unreadable). */
export function limitsOf(name: string, composePath = composePathOf(name)): Limits | null {
  try { return readLimits(fs.readFileSync(composePath, 'utf8')) } catch { return null }
}

/** What a running sandbox uses right now (a fresh docker stats reading), null if it cannot be read. */
async function memoryNow(name: string): Promise<number | null> {
  try { return usageFromStats(await containerStats(name))?.memory ?? null } catch { return null }
}

/** New limits for a sandbox: live into its container (docker update, no restart), then into its compose file. */
export async function applyLimits(
  name: string, status: string, change: Partial<Limits>,
  deps: { composePath: (n: string) => string; update: (n: string, l: Limits) => Promise<void>; freshUsage: (n: string) => Promise<number | null>; runtime: (n: string) => string | null } = { composePath: composePathOf, update: updateResources, freshUsage: memoryNow, runtime: n => runtimeOf(n) }
): Promise<Limits> {
  const file = deps.composePath(name)
  const text = fs.readFileSync(file, 'utf8')
  const current = readLimits(text)
  const next: Limits = { ...(current ?? resourceDefaults().limits), ...change }
  // Running or stopped: a qemu container with less never boots its VM (400)
  const tooSmall = memoryTooSmall(deps.runtime(name), next.memory)
  if (tooSmall) throw Object.assign(new Error(tooSmall), { code: 'QEMU_MEMORY' })
  // A qemu VM keeps the memory it booted with: a smaller container limit would get QEMU OOM-killed. Refuse before changing anything
  if (status === 'running' && deps.runtime(name) === 'qemu' && next.memory < (current ?? resourceDefaults().limits).memory) {
    throw Object.assign(new Error('stop the sandbox first: its VM keeps the memory it started with'), { code: 'VM_MEMORY' })
  }
  // Lowering memory under what it uses would make the kernel kill processes in it: check now, not a cached sample
  if (status === 'running' && (current === null || next.memory < current.memory)) {
    const used = await deps.freshUsage(name)
    if (used === null) throw new Error('cannot check its memory use right now: try again in a few seconds')
    if (next.memory < used) throw new Error(`now using ${formatBytes(used)}: stop the sandbox first or choose more`)
  }
  // The container first: if Docker refuses, the compose file still says what the container has
  if (status !== 'deep_sleep') await deps.update(name, next)
  fs.writeFileSync(file, withLimits(text, next))
  return next
}
