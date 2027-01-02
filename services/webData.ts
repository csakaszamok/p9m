import fs from 'node:fs'
import path from 'node:path'
import { CERTS_COPY, pairProblem, tlsFiles, tlsPair, type TlsPair } from './tlsConfig'
import { inside, openFolder, WEB_GID, WEB_UID } from './webUser'

/**
 * The web's own files belong to the user it runs as (webUser.ts). docker-compose.yml's one-shot p9m-web-data runs this as
 * root before every start of the web (webDataRun.ts), so an upgrade from a release whose web was root needs no step by
 * hand. The web may be running meanwhile, and writes these folders: no path is walked twice, no link is followed
 * (folders are held open, names taken inside them). Standard library only.
 */

type Log = (s: string) => void
const say: Log = s => console.log(s)
const linux = process.platform === 'linux'
const code = (err: unknown) => (err as NodeJS.ErrnoException).code ?? (err instanceof Error ? err.message : String(err))
const gone = (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT'

/** The web's own folders are two or three deep. Deeper is somebody's who took it over, to break this walk */
const MAX_DEPTH = 32

/**
 * data/ (never data/executor or data/login), dynamic/ and the p9m_web volume belong to that user: only what does not yet is changed.
 * failed: the places whose owner could not be changed, or stayed as it was (some Docker Desktop folders); said
 * with what to do, never thrown: the web tries for itself whether it can write (unusable).
 */
export function giveWebItsFiles(o: { roots: string[]; skip: string[]; log?: Log; chown?: (p: string, uid: number, gid: number) => void }): { changed: number; failed: string[] } {
  const log = o.log ?? say
  const chown = o.chown ?? fs.lchownSync
  const skip = new Set(o.skip.map(p => path.resolve(p)))
  const wrong = (st: fs.Stats) => st.uid !== WEB_UID || st.gid !== WEB_GID
  const failed: string[] = []
  let changed = 0

  /** at: how it is reached now; shown: its path. False: its owner is not what it should be */
  const give = (at: string, shown: string, st: fs.Stats): boolean => {
    if (!wrong(st)) return true
    try {
      chown(at, WEB_UID, WEB_GID)
      if (!wrong(fs.lstatSync(at))) { changed++; return true }
      failed.push(shown)
    } catch (err) {
      if (gone(err)) return true
      failed.push(shown)
    }
    return false
  }
  const walk = (dir: string, shown: string, depth = 0) => {
    if (depth > MAX_DEPTH) { failed.push(`${shown} (folders too deep)`); return }
    let fd: number
    try { fd = openFolder(dir) } catch (err) { if (!gone(err)) failed.push(shown); return }
    try {
      const at = (name: string) => linux ? inside(fd, name) : path.join(dir, name)
      for (const name of fs.readdirSync(linux ? inside(fd, '.') : dir)) {
        const full = path.join(shown, name)
        if (skip.has(path.resolve(full))) continue
        let st: fs.Stats
        try { st = fs.lstatSync(at(name)) } catch (err) { if (!gone(err)) failed.push(full); continue }
        give(at(name), full, st)
        if (st.isDirectory()) walk(at(name), full, depth + 1)
      }
    } finally { fs.closeSync(fd) }
  }

  for (const root of o.roots) {
    const before = failed.length
    let st: fs.Stats
    try { st = fs.lstatSync(root) } catch (err) { if (!gone(err)) failed.push(root); continue }
    // The folder itself keeps its owner: so does everything in it (a file system without owners), not tried one by one
    if (give(root, root, st)) walk(root, root)
    const n = failed.length - before
    if (n) {
      const some = failed.slice(before, before + 3).join(', ')
      // Theirs would be given to the web too
      const others = o.skip.map(p => path.relative(root, p)).filter(p => p && !p.startsWith('..'))
      const command = `find . ${others.map(p => `-path ./${p} -prune -o `).join('')}-exec chown -h ${WEB_UID}:${WEB_GID} {} +`
      log(`[web-data] ${root}: ${n === 1 ? 'one place' : `${n} places`} could not be given to ${WEB_UID}:${WEB_GID} (${some}${n > 3 ? ', ...' : ''}). `
        + `Purgatorium starts if it can write there all the same (Docker Desktop's folders); if its log says it cannot, in that folder on the host: ${command}, then docker compose up -d`)
    }
  }
  if (changed) log(`[web-data] ${changed} files and folders given to ${WEB_UID}:${WEB_GID}`)
  return { changed, failed }
}

/** The user p9m-inner runs as, in the web's group (docker-compose.yml) */
export const INNER_UID = 10003

/**
 * p9m-inner's two volumes. ops: its socket for the executor alone, so the folder is nobody else's; carry: its socket for
 * the web, which comes in as the group. Throws: with neither, no sandbox's Docker can be asked.
 */
export function giveReaderItsFolders(o: { ops: string; carry: string }): void {
  for (const [dir, mode] of [[o.ops, 0o700], [o.carry, 0o750]] as const) {
    fs.chownSync(dir, INNER_UID, WEB_GID)
    fs.chmodSync(dir, mode)
  }
}

/** The user of p9m-gateway (docker-compose.yml) */
export const GATEWAY_UID = 10007

/** The folder of the socket p9m-gateway asks the web on: the web makes it there, the gateway comes in and writes nothing. Throws */
export function giveGatewayItsFolder(dir: string): void {
  fs.chownSync(dir, WEB_UID, GATEWAY_UID)
  fs.chmodSync(dir, 0o750)
}

/** The user of p9m-keys (docker-compose.yml) */
export const KEYS_UID = 10008

/** The folder of the two sockets between the web and p9m-keys: each makes its own there, nobody else comes in. Throws */
export function giveKeysItsFolder(dir: string): void {
  fs.chownSync(dir, WEB_UID, KEYS_UID)
  fs.chmodSync(dir, 0o770)
}

/** p9m-keys' own two folders, the keys and what opens them: nobody else's. Throws */
export function giveKeysItsStore(dirs: string[]): void {
  for (const dir of dirs) {
    fs.chownSync(dir, KEYS_UID, KEYS_UID)
    fs.chmodSync(dir, 0o700)
  }
}

/**
 * The key pair the web signed the registry's tokens with before 0.26: the executor has its own (executor/registryKey.ts),
 * and the registry trusts no other. The names only, so a link goes and what it points to stays.
 */
export function dropOldRegistryKey(dataDir: string, log: Log = say): void {
  const gone: string[] = []
  for (const name of ['registry-auth.key', 'registry-auth.crt']) {
    try { fs.unlinkSync(path.join(dataDir, name)); gone.push(name) } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
      log(`[web-data] ${path.join(dataDir, name)} could not be deleted (${code(err)}). It is not used any more: delete it by hand`)
      break
    }
  }
  if (gone.length) log(`[web-data] deleted from ${dataDir}: ${gone.join(', ')}, not used any more (p9m-executor signs for the registry with a key of its own)`)
}

/**
 * certs/ is the admin's: nothing in it is changed. The web, which is not root, gets a copy of the two files it reads there
 * (tlsPair in tlsConfig.ts), in a volume that only it and this one-shot mount, readable to its user alone. One file for
 * both, so that a key never stands beside another one's certificate; `null` in it: there was no certificate. When
 * certs/ cannot be read, an older copy stays, but not an older "none": the web must not take that for HTTPS off. Two
 * files that do not fit (the admin halfway through replacing them) do not take the place of a pair that does.
 */
export function copyCerts(o: { certDir?: string; copy?: string; log?: Log } = {}): void {
  const { copy = CERTS_COPY, log = say } = o
  let old = ''
  try { old = fs.readFileSync(copy, 'utf8') } catch { /* none yet */ }
  const tmp = `${copy}.tmp`
  try {
    const pair = tlsFiles(o.certDir)
    const problem = pair && pairProblem(pair)
    if (problem) {
      const keep = usable(old)
      log(`[web-data] ${problem}. The web service ${keep ? 'keeps the older copy of the certificate, unless it can read certs/ itself' : "uses a self-signed one for the sandboxes' TCP and SSH addresses"}. Once both files are right: docker compose up -d, then docker compose restart p9m`)
      if (keep) return
    }
    const text = JSON.stringify(pair)
    fs.chownSync(path.dirname(copy), WEB_UID, WEB_GID)
    fs.chmodSync(path.dirname(copy), 0o700)
    fs.rmSync(tmp, { force: true })
    const fd = fs.openSync(tmp, 'wx', 0o400)
    try { fs.writeFileSync(fd, text); fs.fchownSync(fd, WEB_UID, WEB_GID); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    fs.renameSync(tmp, copy)
    if (text !== old && pair && !problem) log('[web-data] certs/tls.crt and certs/tls.key copied for the web service, readable to it alone (docker compose restart p9m if it runs already)')
  } catch (err) {
    fs.rmSync(tmp, { force: true })
    if (old === 'null') fs.rmSync(copy, { force: true })
    log(`[web-data] the certificate in certs/ could not be copied for the web service (${err instanceof Error ? err.message : err})${old && old !== 'null' ? ': it uses the copy it has, unless it can read certs/ itself' : ''}`)
  }
}

/** An older copy that a TLS server can use */
function usable(copy: string): boolean {
  try { const pair = JSON.parse(copy) as TlsPair | null; return pair !== null && !pairProblem(pair) } catch { return false }
}

/** The web's own check at its start: a certificate that neither it nor its copy gives, as a sentence with what to do */
export function certsUnreadable(certDir?: string, copy?: string): string[] {
  try { tlsPair(certDir, copy); return [] } catch (err) {
    return [`the web service cannot read the certificate in certs/ (${err instanceof Error ? err.message : err}) and has no copy of it: docker compose up -d makes one (docker compose logs p9m-web-data says why it could not)`]
  }
}

/**
 * The web's own check at its start: what it cannot write or read, each as a sentence with what to do. By doing it, not
 * by owners and modes: Docker Desktop's folders show an owner that does not say who may write. A full disk is no
 * reason: that is said where something is written.
 */
export function unusable(o: { write: string[]; read: string[] }): string[] {
  const out: string[] = []
  const refused = (err: unknown) => ['EACCES', 'EPERM', 'EROFS'].includes((err as NodeJS.ErrnoException).code ?? '')
  const who = `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`
  const fix = (dir: string) => `docker compose up -d gives it what it needs (docker compose logs p9m-web-data p9m-executor says why it could not); else fix the owner or the mode of ${dir} on the host, then docker compose up -d`
  for (const dir of o.write) {
    const probe = path.join(dir, `.web-write-${process.pid}`)
    try { fs.writeFileSync(probe, ''); fs.rmSync(probe, { force: true }) } catch (err) {
      if (refused(err)) out.push(`the web service (user ${who}) cannot write in ${dir} (${code(err)}): ${fix(dir)}`)
    }
  }
  for (const dir of o.read) {
    try { fs.readdirSync(dir); fs.lstatSync(`${dir}/.`) /* listed, and entered */ } catch (err) {
      if (refused(err)) out.push(`the web service (user ${who}) cannot read ${dir} (${code(err)}): ${fix(dir)}`)
    }
  }
  return out
}
