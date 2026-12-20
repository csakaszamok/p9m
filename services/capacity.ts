/**
 * The suggested SANDBOX_MAX_TOTAL for this host. Ideal: how many sandboxes may all use their full CPU and memory
 * limits at once (less 2 GB of memory for Purgatorium and the system). Suggested: twice that, since most of them
 * idle or sleep at any moment, and a full server asks people to put theirs to sleep. The disk caps it: every
 * sandbox, asleep too, may take SANDBOX_DISK. check-host.sh and setup.sh count the same way.
 */
export const OVERCOMMIT = 2
/** Kata runs each sandbox in its own VM: the VMM and guest kernel take this much on top of the sandbox limit. */
export const KATA_VMM_OVERHEAD = 200 * 1024 ** 2
/** Qemu runs each sandbox as a VM: QEMU itself and the guest kernel take this much on top of the sandbox limit (the image keeps VM_OVERHEAD_MB 320 of it). */
export const QEMU_VM_OVERHEAD = 350 * 1024 ** 2
/** The least memory a qemu sandbox's container may have: the image's start-vm.sh gives its VM at least 512 MB and keeps VM_OVERHEAD_MB 320 for QEMU, and exits (a restart loop) below 832 MB. */
export const QEMU_MIN_MEMORY = (512 + 320) * 1024 ** 2
/** Why this memory limit is too small for a sandbox of this runtime, or null. */
export const memoryTooSmall = (runtime: string | null, memory: number): string | null =>
  runtime === 'qemu' && memory < QEMU_MIN_MEMORY ? 'a qemu sandbox needs at least 832 MB of memory: 512 MB for its VM and 320 MB for QEMU' : null
/** What a sandbox of this runtime takes of host memory on top of its limit. */
export const vmOverhead = (runtime: string): number => runtime === 'qemu' ? QEMU_VM_OVERHEAD : runtime === 'kata' ? KATA_VMM_OVERHEAD : 0
const RESERVED_MEMORY = 2 * 1024 ** 3

export type Bottleneck = 'cpu' | 'memory' | 'disk'
export interface Capacity { ideal: number; suggested: number; by: Bottleneck; cpu: number; memory: number; disk: number | null }

export function capacity(host: { cpus: number; memory: number; disk: number | null }, per: { cpus: number; memory: number; disk: number }, overhead = 0): Capacity {
  const cpu = Math.floor(host.cpus / per.cpus)
  const memory = Math.floor(Math.max(0, host.memory - RESERVED_MEMORY) / (per.memory + overhead))
  const disk = host.disk === null ? null : Math.floor(host.disk / per.disk)
  const ideal = Math.max(1, Math.min(cpu, memory))
  const doubled = ideal * OVERCOMMIT
  const capped = disk !== null && disk < doubled
  return { ideal, suggested: Math.max(1, capped ? disk : doubled), by: capped ? 'disk' : cpu <= memory ? 'cpu' : 'memory', cpu, memory, disk }
}
