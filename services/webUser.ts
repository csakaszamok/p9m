import fs from 'node:fs'
import path from 'node:path'

/**
 * The user the web service runs as (docker-compose.yml), always, and what the executor does so that it can read the
 * sandboxes' folders without being root. Standard library only: the one-shot p9m-web-data, the executor and the web
 * all use it.
 */

export const WEB_UID = 10001
export const WEB_GID = 10001

/** Mode of a file with something secret in it that the web reads: the owner's and the web's group's, nobody else's */
export const WEB_READS = 0o640

/**
 * Gives an open file to the web's group; false when the file system does not take it (some bind mounts on Docker
 * Desktop, a test that is not root). Never throws: the file itself is written, and there the web may well read it.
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
 * and the sandbox read (the Docker client's keys, the server's private key, the generated SSH key, the registry password's hash, frpc's files, the claude-code container's
 * keys, its system folders).
 */
export const READ_IN_SANDBOX = [
  'docker-compose.yml', 'instance-name', 'incarnation', 'created-in', 'frps.toml', 'extras.json', 'app-names.json', 'ports.json', 'title.json',
  'apps.json', 'access.json', 'allow.json', 'tcp.json', 'hub.json', 'last-running.json', 'slept-by-hand.json', 'claude-login.json',
  'egress.json', 'hold.json', 'lock.json', 'backup.json', 'copy-consent.json', 'copy-log.jsonl',
  'authorized_keys', 'ssh-host-keys/ssh_host_ed25519_key.pub', 'ssh-host-keys/ssh_host_ecdsa_key.pub', 'ssh-host-keys/ssh_host_rsa_key.pub',
  'certs/server/ca.pem', 'certs/server/cert.pem',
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

/** Never the web's to read: it asks the executor for the SSH key and the Docker client's keys as whoever wants them (sandbox.generatedKey, inner.keys), and has no use for the others */
const CLOSED = [['ssh-key'], ['registry.hash'], ['certs', 'server', 'key.pem'], ['certs', 'client', 'key.pem']]
/** Nor to list. No secret by itself: with its key closed, that it stays open is not worth a warning */
const CLOSED_FOLDER = ['certs', 'client']

/** One key 0600, or a folder 0700, and not the web's own (one copied on the host by a user with its id), no link followed on the way (the sandbox could write its certs before 0.12.22) */
function close(dir: number, folders: string[], name: string, folder = false): void {
  const fds: number[] = []
  try {
    let at = dir
    for (const d of folders) {
      if (!fs.lstatSync(inside(at, d)).isDirectory()) return
      fds.push(at = openFolder(inside(at, d)))
    }
    const st = fs.lstatSync(inside(at, name))
    const right = (s: fs.Stats) => folder ? s.isDirectory() : s.isFile()
    const open = (s: fs.Stats) => !!(s.mode & 0o077) || s.uid === WEB_UID
    if (!right(st) || !open(st)) return
    const key = fs.openSync(inside(at, name), O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
    fds.push(key)
    const now = fs.fstatSync(key)
    if (!right(now)) return
    fs.fchmodSync(key, folder ? 0o700 : 0o600)
    if (now.uid === WEB_UID) fs.fchownSync(key, process.geteuid!(), now.gid)
    // Some file systems take it and do nothing (Docker Desktop's folders)
    const after = fs.fstatSync(key)
    if (open(after)) throw new Error(`the ${after.uid === WEB_UID ? 'chown' : 'chmod'} had no effect`)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err // not every sandbox has each
  } finally { for (const fd of fds) fs.closeSync(fd) }
}

const text = (err: unknown) => err instanceof Error ? err.message : String(err)

/** files: the keys in a sandbox's folder that could not be closed. also: what else went wrong there */
export class KeysOpenError extends Error {
  constructor(readonly files: string[], readonly why: string, public also?: unknown) { super(`p9m and others on the host may read its secret files (${files.join(', ')}): ${why}`) }
}

/** Each of them, also when another cannot be closed; null when all are */
function closeKeys(dir: number): KeysOpenError | null {
  const files: string[] = []
  let why = ''
  for (const key of CLOSED) try { close(dir, key.slice(0, -1), key.at(-1)!) } catch (err) { files.push(key.join('/')); why ||= text(err) }
  try { close(dir, CLOSED_FOLDER.slice(0, -1), CLOSED_FOLDER.at(-1)!, true) } catch { /* its key is what counts */ }
  return files.length ? new KeysOpenError(files, why) : null
}

/**
 * The executor's: a sandbox's folder 0750 with the web's group, and in it what the web reads readable to that group;
 * the rest stays as it is. 0750 and not more: under Kata the guest writes ssh-host-keys as host root and may leave a
 * setuid file there, which this folder keeps out of other host users' reach. The keys that are not the web's are closed
 * first, whatever fails after that: the server's was readable to all in one made before 0.25, the Docker client's, the
 * generated SSH key and the registry password's hash to the web in one made before 0.26. A stat per file when nothing has to change.
 */
export function letWebRead(dir: string): void {
  if (process.platform !== 'linux') return
  const fd = openFolder(dir)
  try {
    const open = closeKeys(fd)
    try {
      const st = fs.fstatSync(fd)
      if (st.gid !== WEB_GID) fs.fchownSync(fd, st.uid, WEB_GID)
      if ((st.mode & 0o7777) !== 0o750) fs.fchmodSync(fd, 0o750)
      letReadIn(fd, tree)
    } catch (err) {
      if (!open) throw err
      open.also = err
    }
    if (open) throw open
  } finally { fs.closeSync(fd) }
}

/**
 * The executor's, at its start, before the web can ask it anything: letWebRead for every sandbox there is, the folders
 * above them listable. One that cannot be changed is said once (Docker Desktop's folders), and stops nothing.
 */
export function letWebReadAll(sandboxesDir: string, log: (s: string) => void = s => console.warn(s)): void {
  if (process.platform !== 'linux') return
  const failed: string[] = [], keys: string[] = []
  let why = '', whyKeys = ''
  const attempt = (p: string, work: () => void) => {
    try { work() } catch (err) {
      if (err instanceof KeysOpenError) { keys.push(...err.files.map(f => path.join(p, f))); whyKeys ||= err.why }
      const other = err instanceof KeysOpenError ? err.also : err
      if (other !== undefined) { failed.push(p); why ||= text(other) }
    }
  }
  const some = (list: string[]) => `${list.slice(0, 3).join(', ')}${list.length > 3 ? ', ...' : ''}`
  const folders = (p: string): string[] => {
    // Names with a dot first are the executor's own (the system folders' bases)
    try { return fs.readdirSync(p, { withFileTypes: true }).filter(d => d.isDirectory() && !d.name.startsWith('.')).map(d => path.join(p, d.name)) } catch { return [] }
  }
  attempt(sandboxesDir, () => giveRead(sandboxesDir, fs.lstatSync(sandboxesDir)))
  for (const owner of folders(sandboxesDir)) {
    attempt(owner, () => giveRead(owner, fs.lstatSync(owner)))
    for (const dir of folders(owner)) attempt(dir, () => letWebRead(dir))
  }
  if (failed.length) log(`[executor] ${failed.length} of the sandboxes' folders could not be given to the web's group ${WEB_GID} (${some(failed)}: ${why}): the web may not be able to read them. Fix their owner or mode on the host, then docker compose up -d`)
  if (keys.length) log(`[executor] ${keys.length} secret files in the sandboxes' folders could not be closed (${some(keys)}: ${whyKeys}): p9m and others on the host may read them. Set their mode to 600 and their owner to root on the host; on a file system without modes, let no one else reach the folder`)
}
