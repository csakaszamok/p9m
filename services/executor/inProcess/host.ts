import { isAdmin } from '../../canAccess'
import type { Handler } from '../ops'
import type { Caller, HostInfo } from '../types'

const PROJECT = 'com.docker.compose.project'
const SERVICE = 'com.docker.compose.service'

/** Refused by name to anyone but the admin (checks.ts), and left out where all of them are asked for */
export const ADMINS_FACTS: ReadonlyArray<keyof HostInfo> = ['load', 'pool', 'openPorts', 'hardDisk']

/** How each fact of the host is found. Only what is asked for: some of them take a throw-away container. */
const FACTS: { [K in keyof HostInfo]: (runtime: string | undefined, caller: Caller) => Promise<HostInfo[K]> } = {
  resources: async () => (await import('../../docker')).hostResources(),
  runtimes: async () => (await import('../../docker')).dockerRuntimes(),
  defaultRuntime: async () => (await import('../../defaultRuntime')).defaultRuntime(),
  runtimeMissing: async runtime => {
    const { defaultRuntime, runtimeMissing } = await import('../../defaultRuntime')
    return runtimeMissing(runtime ?? await defaultRuntime())
  },
  os: async () => {
    const { OperatingSystem, KernelVersion, Architecture } = await (await import('../../docker')).dockerHostInfo()
    return { OperatingSystem, KernelVersion, Architecture }
  },
  apiVersion: async () => (await import('../../docker')).engineApiVersion(),
  diskFree: async () => (await import('../../diskFree')).dockerDiskFree(),
  desktopWindows: async () => (await import('../../qemuHost')).onDockerDesktopWindows(),
  kvm: async () => (await import('../../qemuHost')).kvmProblem(),
  load: async () => (await import('../../hostLoad')).hostLoad(),
  instant: async (_runtime, caller) => (await import('../pool/keep')).poolState().wanted > 0 && (await import('../pool/spec')).sleepFits(caller.sub),
  pool: async () => {
    const [{ poolState }, { readyNow }, { usageOf }] = await Promise.all([import('../pool/keep'), import('../pool/give'), import('../../usageSampler')])
    const used = readyNow().flatMap(n => usageOf(n)?.memory ?? [])
    return { ...poolState(), memory: used.length ? used.reduce((a, b) => a + b, 0) : null }
  },
  openPorts: async () => {
    const [{ dockerode }, { ownStack }] = await Promise.all([import('../../dockerClient'), import('../ownFolders')])
    const project = await ownStack()
    if (!project) throw new Error("Purgatorium's own container is not one of docker compose's")
    return openPortsOf(await dockerode().listContainers({ filters: JSON.stringify({ label: [`${PROJECT}=${project}`] }) }))
  },
  hardDisk: async () => {
    const disks = await (await import('../../hardDisk')).hardDisks()
    return disks && { hard: disks.hard, why: disks.why }
  },
}

/** Traefik's entrances for the network, inside its container: `web` and `websecure` in docker-compose.yml. `inside` and `insidesecure` (80 and 443) are the sandboxes' */
const FOR_THE_NETWORK = [8080, 8443]
const HERE = /^(127\.|::1$)/
interface Published { Labels?: Record<string, string>; Ports?: Array<{ IP?: string; PrivatePort: number; PublicPort?: number }> }

/** Of the stack's own containers. A service of the admin's own, added in an override file, is not looked at */
export function openPortsOf(containers: readonly Published[]): string[] {
  return containers.flatMap(c => {
    const service = c.Labels?.[SERVICE] ?? ''
    if (!['p9m', 'traefik', 'registry', 'registry-cache', 'registry-cache-ghcr'].includes(service)) return []
    return (c.Ports ?? []).filter(p => p.PublicPort && !HERE.test(p.IP ?? '') && !(service === 'traefik' && FOR_THE_NETWORK.includes(p.PrivatePort)))
      .map(p => `${p.IP?.includes(':') ? `[${p.IP}]` : p.IP || '0.0.0.0'}:${p.PublicPort} (${service})`)
  })
}

const info: Handler<'host.info'> = async (caller, { want, runtime }) => {
  // All of them: but the admin's only, unless it is the admin who asks
  const keys = want ?? (Object.keys(FACTS) as Array<keyof HostInfo>).filter(k => !ADMINS_FACTS.includes(k) || isAdmin(caller))
  return Object.fromEntries(await Promise.all(keys.map(async k => [k, await FACTS[k](runtime, caller)]))) as Partial<HostInfo>
}

/** The web's service in docker-compose.yml */
const WEB_SERVICE = 'p9m'

/**
 * The web's addresses, by network: those of this container when it is the web itself, else of the web's service in
 * the same compose project. noContainer: Docker knows no such container (not run in Docker).
 */
const webNetworks: Handler<'host.webNetworks'> = async () => {
  const { dockerode } = await import('../../dockerClient')
  const { selfContainerId } = await import('../../selfContainer')
  const docker = dockerode()
  try {
    let web = await docker.getContainer(selfContainerId()).inspect()
    const { [PROJECT]: project, [SERVICE]: service } = web.Config?.Labels ?? {}
    if (project && service !== WEB_SERVICE) {
      const [other] = await docker.listContainers({ filters: JSON.stringify({ label: [`${PROJECT}=${project}`, `${SERVICE}=${WEB_SERVICE}`] }) })
      // A service of another name in a docker-compose.yml of someone's own: this is the web
      if (other) web = await docker.getContainer(other.Id).inspect()
    }
    const networks: Record<string, string> = {}
    for (const [name, n] of Object.entries(web.NetworkSettings?.Networks ?? {})) if (n?.IPAddress) networks[name] = n.IPAddress
    return { networks }
  } catch (err) {
    if ((err as { statusCode?: unknown } | null)?.statusCode === 404) return { noContainer: true }
    throw err
  }
}

export const hostOps = { 'host.info': info, 'host.webNetworks': webNetworks }
