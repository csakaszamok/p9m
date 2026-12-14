import fs from 'fs'
import { parseComposeText } from './composeCache'
import { sandboxParent } from './sandboxPaths'
import { loadRuntime, DOCKER_CAPABILITIES, type RuntimeCapabilities } from './runtimeLoader'

/**
 * What a sandbox's runtime provides (an inner Docker, where its app addresses come from). Kept with the sandbox at
 * create (the p9m.docker and p9m.apps labels of its compose file), so an edited or removed runtime file does not
 * change a sandbox that exists. Read in order: that stamp, then its runtime's file (p9m.runtime), then Docker and
 * labels: what every sandbox made before the stamp is.
 */
export function capabilitiesOf(name: string, deps: { composePath?: string; runtimesDir?: string } = {}): RuntimeCapabilities {
  let labels: Record<string, unknown> = {}
  try {
    const file = deps.composePath ?? `${sandboxParent(name)}/${name}/docker-compose.yml`
    // Parsed once per text: the readers ask for every sandbox on every poll
    const doc = parseComposeText(fs.readFileSync(file, 'utf8')) as { services?: { sandbox?: { labels?: unknown } } } | null
    const found = doc?.services?.sandbox?.labels
    if (found && typeof found === 'object' && !Array.isArray(found)) labels = found as Record<string, unknown>
  } catch { return { ...DOCKER_CAPABILITIES } }

  const docker = labels['p9m.docker'], apps = labels['p9m.apps']
  if ((docker === 'true' || docker === 'false') && (apps === 'labels' || apps === 'declared')) {
    if (docker === 'true' || apps === 'declared') return { docker: docker === 'true', apps }
  }
  const runtime = labels['p9m.runtime']
  if (typeof runtime === 'string' && runtime) {
    try { return loadRuntime(runtime, deps.runtimesDir).capabilities } catch { /* the file is gone: it had Docker */ }
  }
  return { ...DOCKER_CAPABILITIES }
}

/** Whether a sandbox runs an inner Docker */
export const hasDocker = (name: string): boolean => capabilitiesOf(name).docker

/** Puts a runtime's capabilities on the sandbox service's labels of a compose document, in place. */
export function stampCapabilities(composeDoc: Record<string, unknown>, caps: RuntimeCapabilities): void {
  const services = composeDoc.services as Record<string, { labels?: Record<string, string> }> | undefined
  const sandbox = services?.sandbox
  if (!sandbox) return
  sandbox.labels = { ...(sandbox.labels ?? {}), 'p9m.docker': String(caps.docker), 'p9m.apps': caps.apps }
}
