import fs from 'node:fs'
import path from 'node:path'

/**
 * The user the web service runs as (WEB_USER, docker-compose.yml), and what the executor does so that it can read the
 * sandboxes' folders without being root. Standard library only: the one-shot p9m-web-data, the executor and the web
 * all use it.
 */

export const WEB_UID = 10001
export const WEB_GID = 10001

/** Mode of a file with something secret in it that the web reads: the owner's and the web's group's, nobody else's */
export const WEB_READS = 0o640

/** WEB_USER as compose reads it; default 0:0. Throws for anything but 0:0 and 10001:10001 */
export function webUser(env: NodeJS.ProcessEnv = process.env): { uid: number; gid: number } {
  const v = env.WEB_USER || '0:0'
  if (v === '0:0') return { uid: 0, gid: 0 }
  if (v === `${WEB_UID}:${WEB_GID}`) return { uid: WEB_UID, gid: WEB_GID }
  throw new Error(`WEB_USER=${v} is not a user Purgatorium's web service can run as: set WEB_USER to ${WEB_UID}:${WEB_GID} (no root) or 0:0 in .env, then docker compose up -d`)
}

/**
 * Gives an open file to the web's group; false when the file system does not take it (some bind mounts on Docker
 * Desktop, a test that is not root). Never throws: the file itself is written, and a web that runs as root reads it.
 */
export function toWebGroup(fd: number): boolean {
  if (process.platform === 'win32') return false
  try { fs.fchownSync(fd, fs.fstatSync(fd).uid, WEB_GID); return true } catch { return false }
}

/** The web can read it (a folder: list and enter it) by its mode, whether as its group or as anyone */
export function webCanRead(st: fs.Stats): boolean {
  const need = st.isDirectory() ? 5 : 4
  // For its own group the group's bits decide, whatever everyone else may
  return ((st.gid === WEB_GID ? st.mode >> 3 : st.mode) & need) === need
}

/**
 * What the web's modules read in a sandbox's folder (tests/services/webUser.test.ts). Not here: what only the executor
 * and the sandbox read (the server's private key, frpc's files, the claude-code container's keys, its system folders).
 */
export const READ_IN_SANDBOX = [
  'docker-compose.yml', 'instance-name', 'incarnation', 'created-in', 'frps.toml', 'extras.json', 'registry.hash', 'app-names.json', 'ports.json',
  'apps.json', 'access.json', 'allow.json', 'tcp.json', 'hub.json', 'last-running.json', 'slept-by-hand.json', 'claude-login.json',
  'egress.json', 'hold.json', 'lock.json', 'backup.json', 'copy-consent.json', 'copy-log.jsonl',
  'ssh-key', 'authorized_keys', 'ssh-host-keys/ssh_host_ed25519_key.pub', 'ssh-host-keys/ssh_host_ecdsa_key.pub', 'ssh-host-keys/ssh_host_rsa_key.pub',
  'certs/client/ca.pem', 'certs/client/cert.pem', 'certs/client/key.pem', 'certs/server/ca.pem', 'certs/server/cert.pem',
  'inner/docker-compose.yml', 'inner/claude-code/ssh_host_ed25519_key.pub',
] as const

const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0, O_DIRECTORY = 0 } = fs.constants

/** A name inside an open folder: the folder stays the one that was opened, whatever is put in its place meanwhile */
export const inside = (fd: number, name: string): string => `/proc/self/fd/${fd}/${name}`
export const openFolder = (p: string): number => fs.openSync(p, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK)

/** The web's group on one entry that is a plain file or a real folder, when the web cannot read it yet. */
function giveRead(at: string, st: fs.Stats): void {
  if (webCanRead(st)) return
  const fd = fs.openSync(at, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | (st.isDirectory() ? O_DIRECTORY : 0))
  try {
    const now = fs.fstatSync(fd)
    if (!now.isFile() && !now.isDirectory()) return
    fs.fchownSync(fd, now.uid, WEB_GID)
    // A setuid bit a sandbox left on its key file is not put back (the chown took it off)
    fs.fchmodSync(fd, now.isDirectory() ? (now.mode & 0o7777) | 0o050 : (now.mode & 0o777) | 0o040)
  } finally { fs.closeSync(fd) }
}

type Tree = Map<string, Tree | null>
const tree: Tree = new Map()
for (const f of READ_IN_SANDBOX) {
  const parts = f.split('/')
  let at = tree
  for (const p of parts.slice(0, -1)) { if (!at.get(p)) at.set(p, new Map()); at = at.get(p)! }
  at.set(parts.at(-1)!, null)
}

function letReadIn(fd: number, names: Tree): void {
  for (const [name, below] of names) {
    const at = inside(fd, name)
    let st: fs.Stats
    try { st = fs.lstatSync(at) } catch { continue } // not every sandbox has every file
    // The sandbox writes ssh-host-keys, and once wrote certs and inner: a link there is never followed
    if (below ? !st.isDirectory() : !st.isFile()) continue
    giveRead(at, st)
    if (!below) continue
    const sub = openFolder(at)
    try { letReadIn(sub, below) } finally { fs.closeSync(sub) }
  }
}

/** certs/server/key.pem 0600, no link followed on the way (the sandbox could write its certs before 0.12.22) */
function closeServerKey(dir: number): void {
  const fds: number[] = []
  try {
    let at = dir
    for (const d of ['certs', 'server']) {
      if (!fs.lstatSync(inside(at, d)).isDirectory()) return
      fds.push(at = openFolder(inside(at, d)))
    }
    const st = fs.lstatSync(inside(at, 'key.pem'))
    if (!st.isFile() || !(st.mode & 0o077)) return
    const key = fs.openSync(inside(at, 'key.pem'), O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
    fds.push(key)
    if (fs.fstatSync(key).isFile()) fs.fchmodSync(key, 0o600)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err // a VM sandbox has none
  } finally { for (const fd of fds) fs.closeSync(fd) }
}

/**
 * The executor's: a sandbox's folder 0750 with the web's group, and in it what the web reads readable to that group;
 * the rest stays as it is. 0750 and not more: under Kata the guest writes ssh-host-keys as host root and may leave a
 * setuid file there, which this folder keeps out of other host users' reach. The server's private key, readable to all
 * in one made before 0.25, is closed: the web has no use for it. A stat per file when nothing has to change.
 */
export function letWebRead(dir: string): void {
  if (process.platform !== 'linux') return
  const fd = openFolder(dir)
  try {
    const st = fs.fstatSync(fd)
    if (st.gid !== WEB_GID) fs.fchownSync(fd, st.uid, WEB_GID)
    if ((st.mode & 0o7777) !== 0o750) fs.fchmodSync(fd, 0o750)
    letReadIn(fd, tree)
    closeServerKey(fd)
  } finally { fs.closeSync(fd) }
}

/**
 * The executor's, at its start, before the web can ask it anything: letWebRead for every sandbox there is, the folders
 * above them listable. One that cannot be changed is said once (Docker Desktop's folders), and stops nothing.
 */
export function letWebReadAll(sandboxesDir: string, log: (s: string) => void = s => console.warn(s)): void {
  if (process.platform !== 'linux') return
  const failed: string[] = []
  let why = ''
  const attempt = (p: string, work: () => void) => { try { work() } catch (err) { failed.push(p); why ||= err instanceof Error ? err.message : String(err) } }
  const folders = (p: string): string[] => {
    // Names with a dot first are the executor's own (the system folders' bases)
    try { return fs.readdirSync(p, { withFileTypes: true }).filter(d => d.isDirectory() && !d.name.startsWith('.')).map(d => path.join(p, d.name)) } catch { return [] }
  }
  attempt(sandboxesDir, () => giveRead(sandboxesDir, fs.lstatSync(sandboxesDir)))
  for (const owner of folders(sandboxesDir)) {
    attempt(owner, () => giveRead(owner, fs.lstatSync(owner)))
    for (const dir of folders(owner)) attempt(dir, () => letWebRead(dir))
  }
  if (failed.length) log(`[executor] ${failed.length} of the sandboxes' folders could not be given to the web's group ${WEB_GID} (${failed.slice(0, 3).join(', ')}${failed.length > 3 ? ', ...' : ''}: ${why}): with WEB_USER=${WEB_UID}:${WEB_GID} the web may not be able to read them; WEB_USER=0:0 in .env, then docker compose up -d, does without`)
}
