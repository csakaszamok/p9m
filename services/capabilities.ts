import fs from 'fs'
import { parseComposeText } from './composeCache'
import { sandboxParent } from './sandboxPaths'
import { DOCKER_CAPABILITIES, type RuntimeCapabilities } from './runtimeLoader'

/** A compose service's label (labels as a map or a KEY=value list), or undefined */
export function labelOf(service: { labels?: unknown } | undefined, key: string): unknown {
  const labels = service?.labels
  if (Array.isArray(labels)) {
    const hit = labels.find((l): l is string => typeof l === 'string' && l.startsWith(`${key}=`))
    return hit?.slice(key.length + 1)
  }
  return labels && typeof labels === 'object' ? (labels as Record<string, unknown>)[key] : undefined
}

/**
 * What a sandbox's runtime provides (an inner Docker, where its app addresses come from), as stamped on it at create
 * (the p9m.docker and p9m.apps labels of its compose file): an edited or removed runtime file does not change a
 * sandbox that exists. Without a whole stamp it is Docker and labels: a sandbox made before the stamp, when every
 * runtime ran Docker, or one whose file cannot be read.
 */
export function capabilitiesOf(name: string, deps: { composePath?: string } = {}): RuntimeCapabilities {
  let sandbox: { labels?: unknown } | undefined
  try {
    const file = deps.composePath ?? `${sandboxParent(name)}/${name}/docker-compose.yml`
    // Parsed once per text: the readers ask for every sandbox on every poll
    const doc = parseComposeText(fs.readFileSync(file, 'utf8')) as { services?: { sandbox?: { labels?: unknown } } } | null
    sandbox = doc?.services?.sandbox
  } catch { return { ...DOCKER_CAPABILITIES } }
  return capabilitiesOfStamp(labelOf(sandbox, 'p9m.docker'), labelOf(sandbox, 'p9m.apps'))
}

/**
 * A sandbox's stamp as the list and details give it: docker, and where its apps come from as app_source (the details'
 * apps is its list of app links, and the console's search reads it as one).
 */
export function metaCapabilities(labels: Record<string, string> | undefined): { docker: boolean; app_source: 'labels' | 'declared' } {
  const c = capabilitiesOfStamp(labels?.['p9m.docker'], labels?.['p9m.apps'])
  return { docker: c.docker, app_source: c.apps }
}

/** The p9m.docker and p9m.apps stamp's values as capabilities; anything but a whole, valid stamp is Docker and labels. */
export function capabilitiesOfStamp(docker: unknown, apps: unknown): RuntimeCapabilities {
  if (docker === 'true' && (apps === 'labels' || apps === 'declared')) return { docker: true, apps }
  if (docker === 'false' && apps === 'declared') return { docker: false, apps }
  return { ...DOCKER_CAPABILITIES }
}

/** Whether a sandbox runs an inner Docker */
export const hasDocker = (name: string): boolean => capabilitiesOf(name).docker

/** Puts a runtime's capabilities on the sandbox service's labels of a compose document, in place (a list stays a list). */
export function stampCapabilities(composeDoc: Record<string, unknown>, caps: RuntimeCapabilities): void {
  const services = composeDoc.services as Record<string, { labels?: unknown }> | undefined
  const sandbox = services?.sandbox
  if (!sandbox) return
  const stamp = { 'p9m.docker': String(caps.docker), 'p9m.apps': caps.apps }
  if (Array.isArray(sandbox.labels)) {
    const kept = sandbox.labels.filter(l => !(typeof l === 'string' && Object.keys(stamp).some(k => l.startsWith(`${k}=`))))
    sandbox.labels = [...kept, ...Object.entries(stamp).map(([k, v]) => `${k}=${v}`)]
  } else {
    sandbox.labels = { ...((sandbox.labels as Record<string, string> | undefined) ?? {}), ...stamp }
  }
}
