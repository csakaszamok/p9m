import fs from 'node:fs'
import { metaCapabilities } from './capabilities'
import { parseComposeText } from './composeCache'
import type { SandboxMeta } from './executor/types'
import { readLabel } from './naming'
import { isNobodys, listSandboxDirs, SANDBOX_NAME, sandboxDir, sandboxParent } from './sandboxPaths'

/** Sandbox dir with a compose file but no containers = deep sleep. Template info comes from the compose labels. */
export function deepSleepMeta(name: string): SandboxMeta | null {
  if (!SANDBOX_NAME.test(name) || isNobodys(name)) return null
  const composePath = `${sandboxDir(name) ?? `${sandboxParent(name)}/${name}`}/docker-compose.yml`
  if (!fs.existsSync(composePath)) return null
  let labels: Record<string, string> = {}
  try {
    const compose = parseComposeText(fs.readFileSync(composePath, 'utf8')) as { services?: { sandbox?: { labels?: Record<string, string> } } } | null
    labels = compose?.services?.sandbox?.labels ?? {}
  } catch { /* unreadable compose: report without template info */ }
  // The create writes a $ as $$: undone, so the owner is as in Docker's label and in a session
  const owner = String(readLabel(labels, 'owner') ?? 'admin').replaceAll('$$', '$')
  return { name, template: readLabel(labels, 'template') ?? '', runtime: readLabel(labels, 'runtime') ?? '', compose: readLabel(labels, 'compose') === 'edited' ? 'edited' : 'template', ssh: readLabel(labels, 'ssh') === 'true', owner, status: 'deep_sleep', container_id: '', created_at: readLabel(labels, 'created_at') ?? '', ...metaCapabilities(labels) }
}

/** Every sandbox in deep sleep: its directory is there, and none of these containers is its */
export function deepSleepingSandboxes(live: SandboxMeta[]): SandboxMeta[] {
  const liveNames = new Set(live.map(s => s.name))
  return listSandboxDirs().map(e => e.name)
    .filter(n => !liveNames.has(n))
    .map(deepSleepMeta)
    .filter((m): m is SandboxMeta => m !== null)
}
