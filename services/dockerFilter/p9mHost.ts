/**
 * What the p9m rules need to know about the host (p9mRules.ts's Host), asked of Docker itself and read from the
 * filter's own read-only mount of opt/sandboxes. Nothing here comes from Purgatorium.
 *
 * Only Node's standard library: this runs in the docker-filter container, beside the Docker socket.
 */
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { runtimeServices } from './images'
import { ownFoldersOf, rootRefusal, rootsBeside } from './ownFolders'
import { ownVolumeKeeper, ownVolumesOf, type DockerCall } from './ownVolumes'
import { containerIsOurs, hostPath, type Host, type Labels, type SablierHost } from './p9mRules'
import { ownHosts } from '../uiHost'
import { lockIn } from '../lock'
import { SYS_ADMIN_PROFILE } from '../helperCommands'

export type DockerAnswer = { status: number; body: unknown }

/** One GET to Docker, its JSON answer read whole. */
export const dockerGet = (upstream: string, url: string): Promise<DockerAnswer> => dockerCall(upstream)('GET', url)

/** The filter's own calls to Docker, which no rule reads: only for what the filter itself decides (ownVolumes.ts) */
export const dockerCall = (upstream: string): DockerCall => (method, url, body) => {
  const text = body === undefined ? null : JSON.stringify(body)
  const headers = { host: 'docker', ...(text === null ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) }) }
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: upstream, method, path: url, headers, agent: false }, res => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('error', reject)
      res.on('end', () => {
        let body: unknown = null
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { /* not JSON: an error page */ }
        resolve({ status: res.statusCode ?? 502, body })
      })
    })
    req.on('error', reject)
    req.end(text ?? undefined)
  })
}

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const labelsOf = (v: unknown): Labels => (isObj(v) ? Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x === 'string')) as Labels : {})

const PROJECT = 'com.docker.compose.project'
const SANDBOX_NAME = /^[a-z0-9][a-z0-9_-]{0,70}$/
const OWN_FILE = /\/containers\/([0-9a-f]{64})\/(?:hostname|hosts|resolv\.conf) /

/** This container's id: from the files Docker mounts into every container, else its hostname (services/selfContainer.ts). */
export function selfId(read: (p: string) => string = p => fs.readFileSync(p, 'utf8')): string {
  try {
    const m = OWN_FILE.exec(read('/proc/self/mountinfo'))
    if (m) return m[1]
  } catch { /* not Linux */ }
  return read('/etc/hostname').trim()
}

/** HOST_MOUNT_ROOTS as services/hostMounts.ts reads it, without "/": everything would be inside it. */
export function mountRootsOf(raw: string | undefined): string[] {
  const roots: string[] = []
  for (const entry of (raw ?? '').split(',').map(s => s.trim()).filter(Boolean)) {
    if (!entry.startsWith('/') || /[\\$,\x00-\x1f\x7f]/.test(entry)) continue
    const root = hostPath(entry)
    if (root && root !== '/' && !roots.includes(root)) roots.push(root)
  }
  return roots
}

/** BACKUP_REPOSITORY when it names a folder on the host (services/backup/restic.ts). */
export function backupFolderOf(raw: string | undefined): string | null {
  const m = /^(?:local:)?(\/.*|[A-Za-z]:[\\/].*)$/.exec(raw ?? '')
  return m ? hostPath(m[1]) : null
}

/** The filter's own copy of the SYS_ADMIN helpers' seccomp profile, without its spaces; null when it cannot be read */
export function sysAdminProfile(file = SYS_ADMIN_PROFILE): string | null {
  try { return JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8'))) } catch { return null }
}

const USUAL_RUNTIME_BINARIES = ['/usr/bin/sysbox-runc', '/usr/bin/containerd-shim-kata-v2', '/usr/local/bin/containerd-shim-kata-v2']

export interface HostOptions {
  upstream: string
  env: NodeJS.ProcessEnv
  /** The filter's own mount of opt/sandboxes. */
  sandboxesMount?: string
  self?: () => string
  /** How long an answer of Docker's about the stack itself is kept (ms). */
  keep?: number
  /** How long a project's container list is kept (ms); 0: asked every time. */
  listKeep?: number
  now?: () => number
}

/**
 * How long a project's container list is kept. A create makes compose ask about every volume, network and container of
 * the sandbox, each a full container list in Docker (hundreds of ms on a busy host): a sysbox-vm create took ~20 s more
 * through the filter than without it. Kept briefly, and shared by the calls that ask at the same moment. What it can
 * miss is a container that joined the project meanwhile; one made through this socket passed these rules already, and
 * Traefik's and Sablier's sockets make none, so only someone with the host's own socket could add a foreign one, for
 * at most this long.
 */
export const LIST_KEEP_MS = 2_000

/** makeOwnVolumes: at the filter's start, before it listens (ownVolumes.ts) */
export function dockerHost(o: HostOptions): Host & SablierHost & { makeOwnVolumes(log: (line: string) => void): Promise<void> } {
  const mount = o.sandboxesMount ?? '/opt/sandboxes'
  const keep = o.keep ?? 30_000
  const get = (url: string) => dockerGet(o.upstream, url)
  const kept = new Map<string, { at: number; value: unknown }>()
  async function cached<T>(key: string, make: () => Promise<T>, forMs = keep): Promise<T> {
    const hit = kept.get(key)
    if (hit && Date.now() - hit.at < forMs) return hit.value as T
    const value = await make()
    kept.set(key, { at: Date.now(), value })
    return value
  }

  const own = () => cached('own', async () => {
    const answer = await get(`/containers/${(o.self ?? selfId)()}/json`)
    const info = isObj(answer.body) ? answer.body : {}
    const project = labelsOf(isObj(info.Config) ? info.Config.Labels : null)[PROJECT]
    if (answer.status !== 200 || !project) throw new Error('docker-filter cannot tell its own compose project')
    const mounts = Array.isArray(info.Mounts) ? info.Mounts.filter(isObj) : []
    return { project, mounts, image: typeof info.Image === 'string' ? info.Image : '' }
  }, Infinity)

  /** The host's path of a mount of a container of the own stack. */
  const mountSource = (mounts: Obj[], destination: string): string | null => {
    const found = mounts.find(m => m.Destination === destination)
    return found && typeof found.Source === 'string' ? hostPath(found.Source) : null
  }

  type Listed = { id: string; labels: Labels; image: string }
  const listContainersOf = async (project: string): Promise<Listed[]> => {
    const filters = encodeURIComponent(JSON.stringify({ label: [`${PROJECT}=${project}`] }))
    const answer = await get(`/containers/json?all=true&filters=${filters}`)
    if (answer.status !== 200 || !Array.isArray(answer.body)) throw new Error('docker-filter cannot list containers')
    return answer.body.filter(isObj).map(c => ({ id: String(c.Id ?? ''), labels: labelsOf(c.Labels), image: String(c.Image ?? '') }))
  }
  // LIST_KEEP_MS: kept from when it was asked; a failed list is not kept
  const listKeep = o.listKeep ?? LIST_KEEP_MS
  const now = o.now ?? Date.now
  const lists = new Map<string, { at: number; list: Promise<Listed[]> }>()
  const containersOf = (project: string): Promise<Listed[]> => {
    const at = now()
    for (const [key, e] of lists) if (at - e.at >= listKeep) lists.delete(key)
    const hit = lists.get(project)
    if (hit) return hit.list
    const list = listContainersOf(project)
    if (listKeep > 0) {
      const entry = { at, list }
      lists.set(project, entry)
      list.catch(() => { if (lists.get(project) === entry) lists.delete(project) })
    }
    return list
  }

  /** A container of the own stack, by its service; null: none. Throws when Docker does not say. */
  const serviceContainer = async (service: string): Promise<Obj | null> => {
    const filters = encodeURIComponent(JSON.stringify({ label: [`${PROJECT}=${(await own()).project}`, `com.docker.compose.service=${service}`] }))
    const list = await get(`/containers/json?all=true&filters=${filters}`)
    if (list.status !== 200 || !Array.isArray(list.body)) throw new Error('docker-filter cannot list containers')
    return list.body.filter(isObj)[0] ?? null
  }

  // As services/naming.ts reads it: empty is not set
  const prefix = `${o.env.SANDBOX_PREFIX || 'p9m'}-`
  const services = runtimeServices()
  const rootsNow = async () => (host.mountRoots.length ? rootsBeside(host.mountRoots, await host.ownFolders()) : { roots: [], refused: [] })
  const volumes = ownVolumeKeeper({
    stack: async () => (await own()).project,
    want: async () => ownVolumesOf({ stack: (await own()).project, sandboxes: await host.hostSandboxesDir(), roots: (await rootsNow()).roots }),
    call: dockerCall(o.upstream),
  })

  const host: Host & SablierHost = {
    sealed: folder => lockIn(path.join(mount, folder))?.asleep === true,
    ownProject: async () => (await own()).project,
    sandboxPrefix: prefix,
    sandboxesDir: (o.env.SANDBOXES_DIR ?? '/opt/sandboxes').replace(/\/$/, ''),
    hostSandboxesDir: async () => (o.env.HOST_SANDBOXES_DIR ? hostPath(o.env.HOST_SANDBOXES_DIR) : mountSource((await own()).mounts, mount)),
    sandboxPath(p, hostSandboxesDir, mustExist = false) {
      // Part by part, never following a link: the first part that is not there ends the walk (nothing can point out of
      // the folder through a name that does not exist)
      let at = mount
      for (const part of p.slice(hostSandboxesDir.length + 1).split('/')) {
        at = path.join(at, part)
        let stat: fs.Stats
        try { stat = fs.lstatSync(at) } catch (err) { return (err as NodeJS.ErrnoException).code !== 'ENOENT' ? 'unreadable' : mustExist ? 'missing' : 'ok' }
        if (stat.isSymbolicLink()) return 'symlink'
      }
      return 'ok'
    },
    ownHosts: ownHosts(o.env),
    mountRoots: mountRootsOf(o.env.HOST_MOUNT_ROOTS),
    ownFolders: () => cached('own folders', async () => {
      const filters = encodeURIComponent(JSON.stringify({ label: [`${PROJECT}=${(await own()).project}`] }))
      const answer = await get(`/containers/json?all=true&filters=${filters}`)
      // Nor is "none" kept from a list that failed
      if (answer.status !== 200 || !Array.isArray(answer.body)) throw new Error('docker-filter cannot list containers')
      const info = await get('/info')
      return ownFoldersOf(answer.body, await host.hostSandboxesDir(), host.backupFolder, info.status === 200 && isObj(info.body) ? info.body.DockerRootDir : null)
    }),
    backupFolder: backupFolderOf(o.env.BACKUP_REPOSITORY),
    backupSshDir: () => cached('backup', async () => {
      // Of all services only the executor has ./backup. A failed list is not kept as "none": every backup over sftp
      // would be refused meanwhile
      const first = await serviceContainer('p9m-executor')
      const mounts = first && Array.isArray(first.Mounts) ? first.Mounts.filter(isObj) : []
      const backup = mountSource(mounts, '/app/backup')
      return backup ? `${backup}/ssh` : null
    }),
    runtimeBinaries: () => cached('runtimes', async () => {
      const info = await get('/info')
      // Not kept as "the usual places only": a runtime installed elsewhere would be refused meanwhile
      if (info.status !== 200) throw new Error('docker-filter cannot read the runtimes')
      const runtimes = isObj(info.body) && isObj(info.body.Runtimes) ? Object.values(info.body.Runtimes).filter(isObj) : []
      const reported = runtimes.map(r => hostPath(r.path)).filter((p): p is string => p !== null)
      return [...new Set([...reported, ...USUAL_RUNTIME_BINARIES])]
    }),
    subnetPool: o.env.SANDBOX_SUBNET_POOL || '10.213.0.0/16',
    ownImageId: async () => (await own()).image,
    executorImageId: () => cached('executor image', async () => {
      const id = (await serviceContainer('p9m-executor'))?.ImageID
      return typeof id === 'string' ? id : null
    }),
    runtimeServices: services,
    runtimeImages: [...new Set(services.map(s => s.image))].sort(),
    sysAdminProfile: sysAdminProfile(),
    async projectImages(project) {
      const images: string[] = []
      for (const { id, image } of await containersOf(project)) {
        if (!image.startsWith('sha256:')) { images.push(image); continue }
        // Docker lists the image's id once its tag is another image's: the container itself still has the name
        const answer = await get(`/containers/${encodeURIComponent(id)}/json`)
        if (answer.status === 404) continue
        if (answer.status !== 200 || !isObj(answer.body)) throw new Error('docker-filter cannot read a container')
        if (isObj(answer.body.Config) && typeof answer.body.Config.Image === 'string') images.push(answer.body.Config.Image)
      }
      return images
    },
    async isSandboxProject(project) {
      // By its name alone, never by a folder: whoever writes the sandboxes folder could make any project one
      if (!SANDBOX_NAME.test(project) || !project.startsWith(prefix) || project === prefix || project === (await own()).project) return false
      // A project that holds anything foreign is not a sandbox, whatever it is called
      for (const { labels } of await containersOf(project)) if (!await containerIsOurs(labels, host)) return false
      return true
    },
    async volume(name) {
      const answer = await get(`/volumes/${encodeURIComponent(name)}`)
      if (answer.status === 404) return null
      if (answer.status !== 200 || !isObj(answer.body)) throw new Error('docker-filter cannot read a volume')
      return { labels: labelsOf(answer.body.Labels), options: isObj(answer.body.Options) ? answer.body.Options : null, driver: answer.body.Driver, mountpoint: answer.body.Mountpoint }
    },
    async overlayOn(folder) {
      const answer = await get('/volumes')
      if (answer.status !== 200 || !isObj(answer.body)) throw new Error('docker-filter cannot list volumes')
      return (Array.isArray(answer.body.Volumes) ? answer.body.Volumes.filter(isObj) : [])
        .some(v => isObj(v.Options) && typeof v.Options.o === 'string' && v.Options.o.includes(`${folder}/`))
    },
    ownVolumeProblem: volumes.problem,
    async volumeUsers(name) {
      const filters = encodeURIComponent(JSON.stringify({ volume: [name] }))
      const answer = await get(`/containers/json?all=true&filters=${filters}`)
      if (answer.status !== 200 || !Array.isArray(answer.body)) throw new Error('docker-filter cannot list containers')
      // Docker's filter also takes a mount's path in the container: only those that hold the volume by its name
      return answer.body.filter(isObj)
        .filter(c => Array.isArray(c.Mounts) && c.Mounts.some(m => isObj(m) && m.Type === 'volume' && m.Name === name))
        .map(c => ({ labels: labelsOf(c.Labels), image: c.Image }))
    },
    async network(nameOrId) {
      const answer = await get(`/networks/${encodeURIComponent(nameOrId)}`)
      if (answer.status === 404) return null
      if (answer.status !== 200 || !isObj(answer.body) || typeof answer.body.Id !== 'string') throw new Error('docker-filter cannot read a network')
      return { id: answer.body.Id, name: String(answer.body.Name ?? ''), labels: labelsOf(answer.body.Labels) }
    },
  }
  return Object.assign(host, {
    async makeOwnVolumes(log: (line: string) => void) {
      for (const r of (await rootsNow()).refused) log(`WARNING: HOST_MOUNT_ROOTS: ${rootRefusal(r)}`)
      await volumes.make(log)
    },
  })
}
