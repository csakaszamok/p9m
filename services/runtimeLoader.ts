import fs from 'fs'
import path from 'path'
import yaml from 'js-yaml'

/** A runtime's or template's name: its file or directory name (also keeps paths inside the catalog). */
export const CATALOG_NAME = /^[a-z0-9][a-z0-9_-]*$/

/** What a runtime's sandboxes provide: an inner Docker daemon or not, and where their app addresses come from. */
export interface RuntimeCapabilities {
  /** An inner dockerd: TLS :2376, Docker access, templates, docker_data, labels */
  docker: boolean
  /** labels: the inner Docker's containers; declared: the user's port list */
  apps: 'labels' | 'declared'
}

/** A runtime without a capabilities block: what every runtime was before the block existed. */
export const DOCKER_CAPABILITIES: RuntimeCapabilities = Object.freeze({ docker: true, apps: 'labels' as const })

/** A runtime file's `capabilities` block; throws on one that cannot be. */
export function parseCapabilities(raw: unknown, runtimeName: string): RuntimeCapabilities {
  if (raw === undefined || raw === null) return { ...DOCKER_CAPABILITIES }
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`Runtime ${runtimeName}: capabilities must be a map`)
  const block = raw as { docker?: unknown; apps?: unknown }
  if (block.docker !== undefined && typeof block.docker !== 'boolean') throw new Error(`Runtime ${runtimeName}: docker must be true or false`)
  const docker = block.docker ?? true
  if (block.apps !== undefined && block.apps !== 'labels' && block.apps !== 'declared') throw new Error(`Runtime ${runtimeName}: apps must be labels or declared`)
  const apps = (block.apps as RuntimeCapabilities['apps'] | undefined) ?? (docker ? 'labels' : undefined)
  // Without a Docker there are no labels to read
  if (!docker && apps !== 'declared') throw new Error(`Runtime ${runtimeName}: docker: false needs apps: declared`)
  return { docker, apps: apps as RuntimeCapabilities['apps'] }
}

/** A runtime file's `egress` block: the network its sandboxes are put on behind their egress gateway. */
export interface RuntimeEgress {
  /** macvlan: internal, no parent (no interface of the host on it); bridge: without the host's address (qemu) */
  network: 'macvlan' | 'bridge'
  /** Extra dockerd settings of a sandbox made with a gateway, beside the runtime's own daemon_json */
  daemon_json?: Record<string, unknown>
}

/** A runtime file's `egress` block; undefined without one (its sandboxes get no gateway); throws on one that cannot be. */
export function parseEgress(raw: unknown, runtimeName: string): RuntimeEgress | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`Runtime ${runtimeName}: egress must be a map`)
  const { network, daemon_json } = raw as { network?: unknown; daemon_json?: unknown }
  if (network !== 'macvlan' && network !== 'bridge') throw new Error(`Runtime ${runtimeName}: egress network must be macvlan or bridge`)
  if (daemon_json === undefined || daemon_json === null) return { network }
  if (typeof daemon_json !== 'object' || Array.isArray(daemon_json)) throw new Error(`Runtime ${runtimeName}: egress daemon_json must be a map`)
  return { network, daemon_json: daemon_json as Record<string, unknown> }
}

/** How a sandbox runs: runtimes/<name>.yaml. */
export interface SandboxRuntime {
  name: string
  description: string
  /** What its sandboxes provide (Docker and labels when the file has no block) */
  capabilities: RuntimeCapabilities
  /** Its sandboxes go out through an egress gateway (when the firewall is on); none without the block */
  egress?: RuntimeEgress
  /** The sandbox's own compose file: the DinD container, frps, socat, Traefik and Sablier labels. */
  docker_compose: Record<string, unknown>
  /** Extra dockerd settings merged into the generated daemon.json (e.g. TLS for images that run plain `dockerd`). */
  daemon_json?: Record<string, unknown>
}

export const runtimesDir = () => process.env.RUNTIMES_DIR ?? '/app/runtimes'
const defaultDir = runtimesDir

class OldRuntimeError extends Error {}
/** What a runtime file filled in with a path of the host before 0.26: the filter would refuse every sandbox made from it */
const OLD_VARIABLE = /\$\{(?:sandbox_dir|host_users_dir)\}/

/** A runtime to make new sandboxes from; throws for one that is not there, not valid, or written for a release before 0.26. */
export function loadRuntime(name: string, dir = defaultDir()): SandboxRuntime {
  const runtime = readRuntime(name, dir)
  const old = OLD_VARIABLE.exec(JSON.stringify(runtime.docker_compose))
  if (old) throw new OldRuntimeError(`The runtime ${name} is written for a Purgatorium before 0.26 (${old[0]} in runtimes/${name}.yaml): no new sandbox can be made with it until the administrator changes the file, see "A runtime of your own" in docs/upgrading.md`)
  return runtime
}

/** Such a runtime file, or undefined for one that is right or not there: to tell who asks for it why it is not listed */
export function oldRuntime(name: string, dir = defaultDir()): string | undefined {
  try { loadRuntime(name, dir) } catch (err) { if (err instanceof OldRuntimeError) return err.message }
  return undefined
}
/** A runtime file as it is, also one written for an earlier release: what is asked for the sandboxes that exist. */
export function readRuntime(name: string, dir = defaultDir()): SandboxRuntime {
  const file = path.join(dir, `${name}.yaml`)
  if (!CATALOG_NAME.test(name) || !fs.existsSync(file)) throw new Error(`Runtime not found: ${name}`)
  const r = (yaml.load(fs.readFileSync(file, 'utf8')) ?? {}) as Partial<Omit<SandboxRuntime, 'capabilities' | 'egress'>> & { capabilities?: unknown; egress?: unknown }
  const egress = parseEgress(r.egress, name)
  return {
    name,
    description: r.description ?? name,
    capabilities: parseCapabilities(r.capabilities, name),
    ...(egress ? { egress } : {}),
    docker_compose: r.docker_compose ?? {},
    ...(r.daemon_json ? { daemon_json: r.daemon_json } : {}),
  }
}

const told = new Map<string, string>()

/** Loads each entry; one that does not parse is logged and left out, so it cannot hide the rest. reader: another one
 * than the usual, that takes what the usual one refuses: what it reads says nothing about that one's refusal. */
export function loadAll<T>(kind: string, names: string[], load: (name: string) => T, reader = ''): T[] {
  return names.flatMap(name => {
    const key = `${kind} ${name}${reader && ` (${reader})`}`
    try { const one = load(name); told.delete(key); return [one] } catch (err) {
      const why = err instanceof Error ? err.message : String(err)
      // Once: the lists are read at every request
      if (told.get(key) !== why) console.error(`[catalog] ${kind} ${name} skipped: ${why}`)
      told.set(key, why)
      return []
    }
  })
}

/** Those new sandboxes can be made with. load: readRuntime, also those written for an earlier release */
export function listRuntimes(dir = defaultDir(), load: typeof loadRuntime = loadRuntime): SandboxRuntime[] {
  if (!fs.existsSync(dir)) return []
  const names = fs.readdirSync(dir).filter(f => f.endsWith('.yaml')).map(f => path.basename(f, '.yaml')).filter(n => CATALOG_NAME.test(n))
  return loadAll('runtime', names, n => load(n, dir), load === loadRuntime ? '' : 'as it is').sort((a, b) => a.name.localeCompare(b.name))
}
