import { hostInfo } from './hostInfo'
import type { Caller } from './executor/types'
import type { SandboxTemplate } from './templateLoader'

/** The processors as image registries name them (amd64, arm64); Docker says its host's as the kernel does */
const NAMED: Record<string, string> = { x86_64: 'amd64', aarch64: 'arm64' }

/**
 * Why a sandbox cannot be made from this template on this host: its template.yaml names the processors its images are
 * for (arch), and the host's is none of them, so they would run emulated, slowly and with faults of their own, or not
 * at all. null: it can.
 */
export async function templateMissing(t: Pick<SandboxTemplate, 'name' | 'arch'>, caller: Caller): Promise<string | null> {
  if (!t.arch) return null
  const said = (await hostInfo(caller, ['os'])).os.Architecture ?? 'unknown'
  const here = NAMED[said] ?? said
  return t.arch.includes(here) ? null : `the template ${t.name} has no image for this computer (${here})`
}
