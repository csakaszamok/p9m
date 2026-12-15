/**
 * Does Traefik, Sablier or Purgatorium itself still mount the Docker socket? With this release's docker-compose.yml
 * they reach Docker through docker-filter (services/dockerFilter/rules.ts, p9mRules.ts). A server that kept an older
 * file works as before, with the socket (root on the host) in those containers: said in the log at each start.
 */

export type ProjectContainer = { service: string; mounts: string[] }

// The socket's path on the host, as a mount's source: Docker Engine's, and Docker Desktop's name for it
const SOCKETS = new Set(['/var/run/docker.sock', '/run/docker.sock', '/run/host-services/docker.proxy.sock'])
const NAMES: Record<string, string> = { traefik: 'Traefik', sablier: 'Sablier' }

/** Null when neither Traefik nor Sablier mounts the Docker socket. */
export function directSocketWarning(containers: ProjectContainer[]): string | null {
  const who = Object.keys(NAMES).filter(service => containers.some(c => c.service === service && c.mounts.some(m => SOCKETS.has(m))))
  if (!who.length) return null
  const [subject, verb, it] = who.length > 1
    ? [who.map(s => NAMES[s]).join(' and '), 'mount', 'either']
    : [NAMES[who[0]], 'mounts', 'it']
  return `[security] WARNING: ${subject} ${verb} the Docker socket: a break-in into ${it} gives the host. `
    + "Download this release's docker-compose.yml, then docker compose up -d (docs: Upgrading)."
}

/** Null when Purgatorium does not mount the Docker socket itself (it reaches Docker through docker-filter's socket). */
export function ownSocketWarning(containers: ProjectContainer[]): string | null {
  if (!containers.some(c => c.service === 'p9m' && c.mounts.some(m => SOCKETS.has(m)))) return null
  return '[security] WARNING: Purgatorium mounts the Docker socket: docker-filter does not check what it asks Docker (a break-in into Purgatorium gives the host). '
    + "Download this release's docker-compose.yml, then docker compose up -d (docs: Upgrading)."
}

type Labelled = { Labels?: Record<string, string> | null }
type Listed = Labelled & { Mounts?: { Source?: string; Name?: string }[] | null }
export type ProjectDeps = {
  inspectSelf: () => Promise<{ Config?: Labelled | null }>
  list: (filters: { label: string[] }) => Promise<Listed[]>
}

async function dockerDeps(): Promise<ProjectDeps> {
  const [{ default: Dockerode }, { selfContainerId }] = await Promise.all([import('dockerode'), import('./selfContainer')])
  const docker = new Dockerode({ socketPath: '/var/run/docker.sock' })
  return {
    inspectSelf: () => docker.getContainer(selfContainerId()).inspect(),
    list: filters => docker.listContainers({ all: true, filters: JSON.stringify(filters) }),
  }
}

/** The containers of Purgatorium's own compose project. [] when it cannot tell. */
export async function projectContainers(deps?: ProjectDeps): Promise<ProjectContainer[]> {
  try {
    const d = deps ?? await dockerDeps()
    const project = (await d.inspectSelf()).Config?.Labels?.['com.docker.compose.project']
    if (!project) return []
    const out: ProjectContainer[] = []
    for (const c of await d.list({ label: [`com.docker.compose.project=${project}`] })) {
      const service = c.Labels?.['com.docker.compose.service']
      if (!service) continue
      out.push({ service, mounts: (c.Mounts ?? []).map(m => m.Source).filter((s): s is string => !!s) })
    }
    return out
  } catch { return [] }
}
