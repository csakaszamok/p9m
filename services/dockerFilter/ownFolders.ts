/**
 * The host folders with Purgatorium's own files, and Docker's and containerd's folders and sockets, which lead to them: no sandbox gets a host folder that is one of them, holds one or is in
 * one, whatever HOST_MOUNT_ROOTS allows. docker-filter and the executor each ask Docker for them, and compare here.
 *
 * As text: a link on the host that leads to one is not seen (neither container has the host's files).
 *
 * Only Node's standard library: this runs in the docker-filter container, beside the Docker socket.
 */
import { hostRootVolume, isOwnVolume, sandboxesVolume } from './volumeNames'

export interface OwnFolder {
  path: string
  /** What is in it, for the refusal */
  what: string
}

/** A host path as text: forward slashes, no trailing slash, a lower-case drive letter. Null: "..", ".", an empty part. */
export function hostPath(raw: unknown): string | null {
  if (typeof raw !== 'string' || /[\x00-\x1f\x7f]/.test(raw)) return null
  let p = raw.replace(/\\/g, '/')
  const drive = /^[A-Za-z]:\//.test(p)
  if (!drive && !p.startsWith('/')) return null
  if (drive) p = p[0].toLowerCase() + p.slice(1)
  if (p.length > 1) p = p.replace(/\/$/, '')
  const parts = p.split('/').slice(1)
  if (p !== '/' && parts.some(part => part === '' || part === '.' || part === '..')) return null
  return p
}

const SANDBOXES = "the sandboxes' own files and keys"
const SOCKET = 'the Docker socket'
const DOCKER_SOCKET = '/var/run/docker.sock'
/** Where docker-compose.yml mounts them: service, path in it, what it is. The narrower first (ownFolderHit) */
const PLACES: [string, string, string][] = [
  ['p9m-executor', '/opt/sandboxes', SANDBOXES],
  ['p9m-executor', '/opt/archive', 'the archived sandboxes'],
  ['p9m-executor', '/app/backup', "the backups' settings and keys"],
  ['p9m-executor', '/app/data/executor', "the executor's own files"],
  ['p9m', '/app/data', "Purgatorium's data"],
  ['p9m', '/app/certs', "Purgatorium's certificates and their keys"],
  ['p9m', '/app/traefik-dynamic', "Traefik's settings"],
]

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const text = (o: unknown, key: string) => (isObj(o) && typeof o[key] === 'string' ? o[key] as string : null)

/**
 * containers: those of Purgatorium's own compose project, as GET /containers/json lists them. sandboxes: the host's
 * path of opt/sandboxes. repository: a local BACKUP_REPOSITORY. dockerRoot: GET /info's DockerRootDir. The narrower
 * first, the install folder last. Throws when Docker did not give its folder.
 */
export function ownFoldersOf(containers: unknown[], sandboxes: string | null, repository: string | null, dockerRoot: unknown): OwnFolder[] {
  const root = hostPath(dockerRoot)
  // Nor is / one: every folder would be in it
  if (!root || root === '/') throw new Error('Docker does not tell its folder (DockerRootDir)')
  const found: [string | null, string][] = [[sandboxes, SANDBOXES]]
  for (const [service, destination, what] of PLACES) {
    for (const c of containers) {
      if (!isObj(c) || text(c.Labels, 'com.docker.compose.service') !== service || !Array.isArray(c.Mounts)) continue
      for (const m of c.Mounts) if (text(m, 'Destination') === destination) found.push([text(m, 'Source'), what])
    }
  }
  found.push([repository, 'the backups'])
  // The stack's volumes hold its keys and the sockets between its services; most are in Docker's own folder
  for (const c of containers) if (isObj(c) && Array.isArray(c.Mounts)) for (const m of c.Mounts) if (text(m, 'Type') === 'volume') found.push([text(m, 'Source'), "a volume of Purgatorium's"])
  // Every container's environment, files and volumes: Purgatorium's keys and all sandboxes' data among them
  found.push([root, "Docker's own folder"], ['/var/lib/containerd', "containerd's own folder"])
  found.push(['/run/containerd', "containerd's socket"], ['/var/run/containerd', "containerd's socket"])
  for (const c of containers) if (isObj(c) && Array.isArray(c.Mounts)) for (const m of c.Mounts) if (text(m, 'Destination') === DOCKER_SOCKET) found.push([text(m, 'Source'), SOCKET])
  // /var/run is a link to /run on most hosts: both, whichever the stack mounts
  found.push(['/run/docker.sock', SOCKET], [DOCKER_SOCKET, SOCKET])
  // Where docker-compose.yml is, by the label compose writes
  for (const c of containers) if (isObj(c)) found.push([text(c.Labels, 'com.docker.compose.project.working_dir'), "Purgatorium's own folder, with its .env, data and certificates"])
  const own: OwnFolder[] = []
  for (const [raw, what] of found) {
    const path = hostPath(raw)
    // Installed at /: everything would be in it; its folders are listed by themselves
    if (path && path !== '/' && !own.some(f => f.path === path)) own.push({ path, what })
  }
  return own
}

/** Docker Desktop has a Windows folder under several names: the one its VM uses, in lower case as Windows takes any */
export function desktopPath(p: string): string {
  if (p === '/mnt') return '/run/desktop/mnt'
  const m = /^\/(?:run\/desktop\/mnt\/host|mnt\/host|host_mnt)((?:\/[a-z](?:\/.*)?)?)$/i.exec(p.replace(/^([a-z]):/i, '/host_mnt/$1'))
  return m ? `/run/desktop/mnt/host${m[1]}`.toLowerCase() : p
}

const within = (p: string, dir: string) => dir === '/' || p === dir || p.startsWith(`${dir}/`)
const isIn = (p: string, dir: string) => within(p, dir) || within(desktopPath(p), desktopPath(dir))

/** /c/x too, which Docker Desktop takes for C:\x */
export const drivePath = (p: string): string => desktopPath(p.replace(/^\/([a-z])(?=\/|$)/i, '$1:'))

/** Whether p is dir or below it, under whatever names: a folder of the host, or one of Windows on Docker Desktop */
function holds(dir: string, p: string): boolean {
  // Of a Linux host /mnt and /d are two folders; on Docker Desktop no such root is taken, Purgatorium itself is on a drive
  return isIn(p, dir) || (!/^\/mnt(\/host)?$/.test(dir) && within(drivePath(p), drivePath(dir)))
}

/** Which way a path names a drive, where a Linux host can have such folders of its own, in upper and in lower case */
const driveName = (p: string): string | undefined => /^\/(mnt\/host\/|host_mnt\/|)[a-z](?:\/|$)/i.exec(p)?.[1]

/** The way from dir to a folder in it, as the folder is written ('' for dir itself); null: it is not in it. */
export function wayIn(folder: string, dir: string): string | null {
  if (within(folder, dir)) return folder.slice(dir.length + 1)
  const name = driveName(folder)
  // Not mounted, rather than another folder in its place
  if ((name !== undefined && name === driveName(dir)) || !holds(dir, folder)) return null
  const way = drivePath(folder).slice(drivePath(dir).length + 1), written = way && folder.slice(-way.length)
  return written.toLowerCase() === way ? written : way
}

/** The way from dir to a folder below it, as both are named on the host; null: it is not below it. */
export function wayBelow(folder: string, dir: string): string | null {
  const p = hostPath(folder), d = hostPath(dir)
  if (!p || !d || d === '/') return null
  const [at, root] = p.startsWith(`${d}/`) ? [p, d] : [desktopPath(p), desktopPath(d)]
  return at.startsWith(`${root}/`) ? at.slice(root.length + 1) : null
}

/** The own folder this one is, is in, or (then the widest) holds; null: it has nothing to do with them. */
export function ownFolderHit(host: string, folders: OwnFolder[]): OwnFolder | null {
  const p = hostPath(host)
  if (!p) return null
  return folders.find(f => holds(f.path, p)) ?? folders.filter(f => holds(p, f.path)).pop() ?? null
}

export interface RefusedRoot { root: string; problem: string }
/** by: the widest root there that holds it */
export interface InsideRoot { root: string; by: string }

/**
 * The folders of HOST_MOUNT_ROOTS that are taken: none that is, holds or is in an own folder. A sandbox can put a link
 * into a folder it may write, and Docker follows one that stays inside the root: no own folder may be in reach there.
 * Of those that are left none is in another one: its folders are mounted from the wider one.
 */
export function rootsBeside(roots: string[], folders: OwnFolder[]): { roots: string[]; inside: InsideRoot[]; refused: RefusedRoot[] } {
  const refused = roots.flatMap(root => { const problem = ownFolderProblem(root, folders); return problem ? [{ root, problem }] : [] })
  const rest = roots.filter(r => !refused.some(x => x.root === r))
  // Of two names of one folder the first stays
  const wider = (r: string) => rest.find((w, i) => w !== r && holds(w, r) && !(holds(r, w) && rest.indexOf(r) < i))
  const inside = rest.flatMap(root => {
    let by = wider(root)
    for (let next = by; next !== undefined; next = wider(next)) by = next
    return by === undefined ? [] : [{ root, by }]
  })
  return { roots: rest.filter(r => !inside.some(x => x.root === r)), inside, refused }
}

/** The entry a volume was made of, by its name: where it is bound from names a folder of a drive as Docker Desktop's VM does */
function entryOf(device: string, isIt: (root: string) => boolean): string {
  const [vm, drive] = /^\/run\/desktop\/mnt\/host\/([a-z])(?=\/|$)/.exec(device) ?? []
  if (!vm) return device
  const names = ['/', '/host_mnt/', '/mnt/host/', '/run/desktop/mnt/host/'].flatMap(at => [drive, drive.toUpperCase()].map(d => at + d + device.slice(vm.length)))
  return names.find(isIt) ?? device
}

/**
 * Of a container's volumes the one of a folder that is mounted from a wider root now, with its folder and that root: no
 * container is started with it. By the folder it is bound from: its own entry may be gone from HOST_MOUNT_ROOTS, or never
 * have been there beside the wider one. The same folder by another name, or in another case, is not a wider one. Null: none is. named: HOST_MOUNT_ROOTS. device: where a volume is bound from, null
 * when there is none of that name. Docker is asked only for a container that has a root's volume.
 */
export async function narrowerRoot(volumes: unknown[], o: { stack: string; named: string[]; now: () => Promise<{ roots: string[]; inside: InsideRoot[] }>; device: (volume: string) => Promise<unknown> }): Promise<InsideRoot | null> {
  const { stack, named } = o, isOf = (name: string) => (root: string) => hostRootVolume(stack, root) === name
  const ofRoots = [...new Set(volumes)].filter((v): v is string => typeof v === 'string' && v !== sandboxesVolume(stack) && isOwnVolume(v, stack))
  // Of the only entry there is: nothing is wider
  if (!named.length || !ofRoots.length || (named.length === 1 && ofRoots.every(v => isOf(v)(named[0])))) return null
  const { roots, inside } = await o.now()
  for (const name of ofRoots) {
    if (roots.some(isOf(name))) continue
    const root = inside.find(r => isOf(name)(r.root))?.root ?? hostPath(await o.device(name))
    const by = root === null ? undefined : roots.find(r => holds(r, root) && !holds(root, r))
    if (root !== null && by !== undefined) return { root: entryOf(root, isOf(name)), by }
  }
  return null
}

/** For the log: it is no error */
export const rootInside = (r: InsideRoot): string => `${r.root} in HOST_MOUNT_ROOTS is inside ${r.by} there: its folders are mounted from ${r.by}`

export const rootRefusal = (r: RefusedRoot): string => `${r.root} in HOST_MOUNT_ROOTS is not taken, since ${r.problem}: name the folders themselves there, for example /srv/shared`

/** Why this folder is not mounted: which own folder it is about and what is there; null: it may be. */
export function ownFolderProblem(host: string, folders: OwnFolder[]): string | null {
  const own = ownFolderHit(host, folders)
  if (!own) return null
  const p = hostPath(host)!
  const inOwn = holds(own.path, p)
  if (inOwn && holds(p, own.path)) return `${host} is ${own.what}`
  return `${host} ${inOwn ? 'is in' : 'holds'} ${own.path} (${own.what})`
}
