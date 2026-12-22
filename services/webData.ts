import fs from 'node:fs'
import path from 'node:path'
import { inside, openFolder, webCanRead, WEB_GID, WEB_UID } from './webUser'

/**
 * The web's own files belong to the user it runs as (WEB_USER). docker-compose.yml's one-shot p9m-web-data runs this as
 * root before every start of the web (webDataRun.ts), so an upgrade, a changed WEB_USER and a way back need no step by
 * hand. The web may be running meanwhile, and writes these folders: no path is walked twice, no link is followed
 * (folders are held open, names taken inside them). Standard library only.
 */

type User = { uid: number; gid: number }
type Log = (s: string) => void
const say: Log = s => console.log(s)
const linux = process.platform === 'linux'
const code = (err: unknown) => (err as NodeJS.ErrnoException).code ?? (err instanceof Error ? err.message : String(err))
const gone = (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT'

/** The web's own folders are two or three deep. Deeper is somebody's who took it over, to break this walk */
const MAX_DEPTH = 32

/**
 * data/ (never data/executor), dynamic/ and the p9m_web volume belong to that user: only what does not yet is changed.
 * For 0:0 that is what the web wrote as 10001 and nothing else: root writes any file, and an admin's own keep their
 * owner. failed: the places whose owner could not be changed, or stayed as it was (some Docker Desktop folders); said
 * with what to do, never thrown: the web tries for itself whether it can write (unusable).
 */
export function giveWebItsFiles(o: { roots: string[]; skip: string[]; user: User; log?: Log; chown?: (p: string, uid: number, gid: number) => void }): { changed: number; failed: string[] } {
  const log = o.log ?? say
  const chown = o.chown ?? fs.lchownSync
  const skip = new Set(o.skip.map(p => path.resolve(p)))
  const { uid, gid } = o.user
  const wrong = (st: fs.Stats) => uid === 0 ? st.uid === WEB_UID || st.gid === WEB_GID : st.uid !== uid || st.gid !== gid
  const failed: string[] = []
  let changed = 0

  /** at: how it is reached now; shown: its path. False: its owner is not what it should be */
  const give = (at: string, shown: string, st: fs.Stats): boolean => {
    if (!wrong(st)) return true
    try {
      chown(at, uid, gid)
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
      log(`[web-data] ${root}: ${n === 1 ? 'one place' : `${n} places`} could not be given to ${uid}:${gid} (${some}${n > 3 ? ', ...' : ''}). `
        + `Purgatorium starts if it can write there all the same (Docker Desktop's folders); if its log says it cannot: chown -R ${uid}:${gid} that folder on the host, or WEB_USER=0:0 in .env, then docker compose up -d`)
    }
  }
  if (changed) log(`[web-data] ${changed} files and folders given to ${uid}:${gid}`)
  return { changed, failed }
}

/**
 * certs/ is the admin's and stays so: a private key only root reads (0600) is given to the web's group to read, its
 * owner stays. One that another group reads (ssl-cert, say) keeps it: another service on the host may live by it. A
 * folder keeps owner and group and is opened to everyone to list and enter (a mkdir under umask 027 closes it): what is
 * in it has its own mode. Only what the web could not read is touched. What it still cannot read, by path.
 */
export function letWebReadCerts(dir: string, log: Log = say): string[] {
  const failed: string[] = []
  const give = (p: string) => {
    try {
      const st = fs.statSync(p)
      if (webCanRead(st) || st.uid === WEB_UID) return
      if (st.isDirectory()) {
        fs.chmodSync(p, (st.mode & 0o7777) | 0o005)
        if (!webCanRead(fs.statSync(p))) throw new Error('its mode stayed as it was')
        log(`[web-data] ${p}: every user of the host may list and enter it now, its owner and group stay: the web service serves the certificate in it. Keep private keys in it closed to others (chmod o-r)`)
        return
      }
      if (st.gid !== 0 && st.gid !== WEB_GID && st.mode & 0o040) {
        failed.push(p)
        log(`[web-data] ${p} is left as it is: group ${st.gid} on the host reads it, the web service (group ${WEB_GID}) does not. Put a copy of the certificate and its key in certs/ instead, owned by root, or set WEB_USER=0:0 in .env, then docker compose up -d`)
        return
      }
      fs.chownSync(p, st.uid, WEB_GID)
      fs.chmodSync(p, (st.mode & 0o7777) | 0o040)
      if (!webCanRead(fs.statSync(p))) throw new Error('its mode stayed as it was')
      log(`[web-data] ${p}: its group is ${WEB_GID} now (it was ${st.gid}), which may read it: the web service serves this certificate`)
    } catch (err) {
      if (gone(err)) return
      failed.push(p)
      log(`[web-data] ${p} could not be made readable to the web service (${code(err)}): on the host, chmod o+rx a folder, chgrp ${WEB_GID} and chmod g+r a file, or WEB_USER=0:0 in .env, then docker compose up -d`)
    }
  }
  give(dir)
  for (const f of ['tls.crt', 'tls.key']) {
    // A link inside certs/ (tls.key -> live/key.pem): what it leads to, and the folders on the way
    let real: string, root: string
    try { real = fs.realpathSync(path.join(dir, f)); root = fs.realpathSync(dir) } catch { continue }
    const parts = path.relative(root, real).split(path.sep)
    if (parts[0] === '..') continue
    parts.forEach((_, i) => give(path.join(root, ...parts.slice(0, i + 1))))
  }
  return failed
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
  const fix = (dir: string) => `docker compose up -d gives it what it needs (docker compose logs p9m-web-data p9m-executor says why it could not); else fix the owner or the mode of ${dir} on the host, or set WEB_USER=0:0 in .env, then docker compose up -d`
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
