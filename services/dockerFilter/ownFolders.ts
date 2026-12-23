/**
 * The host folders with Purgatorium's own files, and Docker's and containerd's folders and sockets, which lead to them: no sandbox gets a host folder that is one of them, holds one or is in
 * one, whatever HOST_MOUNT_ROOTS allows. docker-filter and the executor each ask Docker for them, and compare here.
 *
 * As text: a link on the host that leads to one is not seen (neither container has the host's files).
 *
 * Only Node's standard library: this runs in the docker-filter container, beside the Docker socket.
 */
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
  return folders.find(f => isIn(p, f.path)) ?? folders.filter(f => isIn(f.path, p)).pop() ?? null
}

export interface RefusedRoot { root: string; problem: string }

/**
 * The folders of HOST_MOUNT_ROOTS that are taken: none that is, holds or is in an own folder. A sandbox can put a link
 * into a folder it may write, and Docker follows one that stays inside the root: no own folder may be in reach there.
 */
export function rootsBeside(roots: string[], folders: OwnFolder[]): { roots: string[]; refused: RefusedRoot[] } {
  const refused = roots.flatMap(root => { const problem = ownFolderProblem(root, folders); return problem ? [{ root, problem }] : [] })
  return { roots: roots.filter(r => !refused.some(x => x.root === r)), refused }
}

export const rootRefusal = (r: RefusedRoot): string => `${r.root} in HOST_MOUNT_ROOTS is not taken, since ${r.problem}: name the folders themselves there, for example /srv/shared`

/** Why this folder is not mounted: which own folder it is about and what is there; null: it may be. */
export function ownFolderProblem(host: string, folders: OwnFolder[]): string | null {
  const own = ownFolderHit(host, folders)
  if (!own) return null
  const p = hostPath(host)!
  if (isIn(p, own.path) && isIn(own.path, p)) return `${host} is ${own.what}`
  return `${host} ${isIn(p, own.path) ? 'is in' : 'holds'} ${own.path} (${own.what})`
}
