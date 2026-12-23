import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { syncFolder } from '../atomicWrite'
import { inside, openFolder } from '../webUser'

/**
 * The token list and the users' SSH key list move from data/, which the web writes, into the login service's own
 * folder: once. A list that is there is never replaced by a file in data/, however new: whoever took the web over could
 * plant a token for anyone. docker-compose.yml's one-shot p9m-login-data runs this as root before p9m-login starts
 * (moveData.ts), so what is in data/ is hostile: no link is followed, and what was looked at is what is used.
 */

export const LISTS = ['access-tokens.json', 'ssh-keys.json'] as const
type List = typeof LISTS[number]
type User = { uid: number; gid: number }
type Log = (s: string) => void
const say: Log = s => console.log(s)

/** The user p9m-login runs as (docker-compose.yml) */
const LOGIN_USER: User = { uid: 10002, gid: 10002 }

/** What each record is good for only with these; the rest is there for people */
const NEEDS: Record<List, string[]> = { 'access-tokens.json': ['id', 'owner', 'hash'], 'ssh-keys.json': ['id', 'owner', 'key'] }

const TAKE = 'docker compose stop p9m-login, then docker compose run --rm p9m-login-data take-lists, then docker compose up -d'

/** Larger is none of these files */
const MAX_BYTES = 64 * 1024 * 1024
/** The login folder has none in it. Deeper than this is somebody's, to break the walk */
const MAX_DEPTH = 8
const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants
/** A link is refused (ELOOP), a FIFO does not wait for its writer */
const openPlain = (f: string) => fs.openSync(f, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
const codeOf = (err: unknown) => (err as NodeJS.ErrnoException).code ?? 'error'
const lookAt = (p: string) => fs.lstatSync(p, { throwIfNoEntry: false })

/** An open file or folder: this owner, this mode. False when the owner stays another (Docker Desktop's folders, no root) */
function own(fd: number, mode: number, { uid, gid }: User): boolean {
  const right = (s: fs.Stats) => s.uid === uid && s.gid === gid
  // Each by itself: where no owner can be set, the mode still closes it
  try { if (!right(fs.fstatSync(fd))) fs.fchownSync(fd, uid, gid) } catch { /* seen below */ }
  try { if ((fs.fstatSync(fd).mode & 0o7777) !== mode) fs.fchmodSync(fd, mode) } catch { /* seen below */ }
  const s = fs.fstatSync(fd)
  return right(s) && (s.mode & 0o7777) === mode
}

type Try = (dir: number, user: User) => string | null

/**
 * Makes, reads and removes a file in an open folder as that user: '' when it works, else why not; null when it cannot
 * be tried (no right to become another user). As its working folder: that user may not get there by its path.
 */
export const tryAs: Try = (dir, { uid, gid }) => {
  const r = spawnSync('/bin/sh', ['-c', 'echo x > .try && cat .try > /dev/null && rm .try'], { cwd: `/proc/${process.pid}/fd/${dir}`, uid, gid, stdio: ['ignore', 'ignore', 'pipe'], timeout: 10_000 })
  // A shell that was cut short, or had no room to write, leaves it
  try { fs.rmSync(inside(dir, '.try'), { force: true }) } catch { /* the reason below is the one to tell */ }
  if (r.error) return codeOf(r.error) === 'ETIMEDOUT' ? 'no answer in 10 seconds' : null
  return r.status === 0 ? '' : r.stderr.toString().trim().split('\n').at(-1)!.slice(0, 200) || `it ended with ${r.status ?? r.signal}`
}

/** A code, or the shell's words */
const NO_ROOM = /ENOSPC|EDQUOT|no space left|quota exceeded/i

/**
 * Before anything is moved or closed: a folder made here is one that user can use. On an NFS export with root_squash
 * root is nobody, and the lists would lie where p9m-login never gets at them. Whose a folder is does not say it:
 * Docker Desktop's show another owner and let everyone in. Tried in a folder of its own, so a refusal changes nothing.
 * Not with the lists there already: they were moved after such a trial, and a full disk would stop p9m at every start.
 */
function needUsable(from: string, to: string, user: User, tried: Try): void {
  const now = lookAt(to)
  if (now?.isDirectory() && now.uid === user.uid && now.gid === user.gid) return
  const there = LISTS.filter(name => lookAt(path.join(to, name)))
  if (there.length && LISTS.every(name => there.includes(name) || !lookAt(path.join(from, name)))) return
  const refuse = (why: string) => new Error(NO_ROOM.test(why)
    ? `${to} cannot be made ready for p9m-login: no room on its disk, or a quota is used up (${why}); no list was changed. Make room, then docker compose up -d`
    : `${to} cannot be used by ${user.uid}:${user.gid}, the user p9m-login runs as (${why}); no list was changed. On this file system root may not give a folder to another user: an NFS export with root_squash? Put data/ on a disk of this server, or export it with no_root_squash, then docker compose up -d`)
  const at = path.join(from, `.login-try-${crypto.randomBytes(6).toString('hex')}`)
  try { fs.mkdirSync(at, { mode: 0o700 }) } catch (err) { throw refuse(codeOf(err)) }
  try {
    const dir = openFolder(at)
    try {
      // Another one put in its place meanwhile is not touched
      if (fs.readdirSync(inside(dir, '.')).length) throw refuse(`${at} was changed`)
      const why = own(dir, 0o700, user) ? '' : tried(dir, user)
      if (why) throw refuse(why)
    } finally { fs.closeSync(dir) }
  } finally {
    // Left behind rather than in the way of the reason
    try { fs.rmdirSync(at) } catch { /* empty, and nobody's */ }
  }
}

/** writeAside's names, and how old one is before it is a killed start's: another one-shot may be running now */
const ASIDE = /^\..+\.[0-9a-f]{12}\.tmp$/
const LEFT_MS = 3_600_000

/** First of all: with one still there, the list it was linked to would look like a file of somebody else's too */
function removeLeft(dir: number): void {
  for (const name of fs.readdirSync(inside(dir, '.'))) {
    if (!ASIDE.test(name)) continue
    const st = lookAt(inside(dir, name))
    if (st?.isFile() && Date.now() - st.mtimeMs > LEFT_MS) fs.rmSync(inside(dir, name), { force: true })
  }
}

/** The same text in a file that has no other name: through one in data/ the web could go on writing it */
function renew(dir: number, name: string, fd: number, user: User): boolean {
  const read = readPlain(fd)
  if (!read) return false
  const tmp = writeAside(dir, name, read.data, user)
  try {
    // p9m-login may be running: what it wrote meanwhile is newer than what was read here, and a file of its own already
    const now = lookAt(inside(dir, name)), was = fs.fstatSync(fd)
    if (now && now.ino === was.ino && now.dev === was.dev) fs.renameSync(inside(dir, tmp), inside(dir, name))
  } finally { fs.rmSync(inside(dir, tmp), { force: true }) }
  return true
}

/** The folder and all in it: 0700 / 0600, the login service's. Anything but files and folders in it stops the start */
function closeFolder(dir: number, shown: string, user: User, failed: string[], depth = 0): void {
  if (!own(dir, 0o700, user)) failed.push(JSON.stringify(shown))
  for (const name of fs.readdirSync(inside(dir, '.'))) {
    const at = inside(dir, name), full = path.join(shown, name)
    const refuse = (what: string) => new Error(`${JSON.stringify(full)} is ${what}: p9m-login keeps plain files there. Take it away, then docker compose up -d`)
    const st = lookAt(at)
    if (!st) continue // p9m-login may be running, and writing
    if (!st.isFile() && !st.isDirectory()) throw refuse(st.isSymbolicLink() ? 'a link' : 'not a file')
    if (depth >= MAX_DEPTH) throw refuse('too deep')
    let fd: number
    try { fd = st.isDirectory() ? openFolder(at) : openPlain(at) } catch (err) {
      if (codeOf(err) === 'ENOENT') continue
      throw refuse(`not to be opened (${codeOf(err)})`)
    }
    try {
      if (st.isDirectory()) closeFolder(fd, full, user, failed, depth + 1)
      else if (!fs.fstatSync(fd).isFile()) throw refuse('not a file')
      else if (fs.fstatSync(fd).nlink > 1) { if (!renew(dir, name, fd, user)) throw refuse('a hard link to a file that is too large') }
      else if (!own(fd, 0o600, user)) failed.push(JSON.stringify(full))
    } finally { fs.closeSync(fd) }
  }
}

/** The login folder, made when it is not there, held open (its place can be changed by who writes data/), and closed to others */
function openLoginFolder(to: string, user: User, log: Log): number {
  const st = lookAt(to)
  if (st && !st.isDirectory()) throw new Error(`${to} is ${st.isSymbolicLink() ? 'a link' : 'not a folder'}: p9m-login's lists are kept in a folder of their own. Take it away, then docker compose up -d`)
  if (!st) fs.mkdirSync(to, { recursive: true, mode: 0o700 })
  const dir = openFolder(to)
  try {
    const failed: string[] = []
    removeLeft(dir)
    closeFolder(dir, to, user, failed)
    if (failed.length) log(`[login] ${failed.length === 1 ? 'one place' : `${failed.length} places`} in ${to} could not be given to ${user.uid}:${user.gid} (${failed.slice(0, 3).join(', ')}${failed.length > 3 ? ', ...' : ''}). p9m-login starts if it can write there all the same (Docker Desktop's folders); if its log says it cannot: chown -R ${user.uid}:${user.gid} that folder on the host, then docker compose up -d`)
    return dir
  } catch (err) { fs.closeSync(dir); throw err }
}

/** All of an open file; null when it is no plain file, or too large, also when it grows meanwhile */
function readPlain(fd: number): { data: Buffer; stat: fs.Stats } | null {
  const stat = fs.fstatSync(fd)
  if (!stat.isFile() || stat.size > MAX_BYTES) return null
  const parts: Buffer[] = []
  for (let size = 0; ;) {
    const buf = Buffer.allocUnsafe(64 * 1024)
    const n = fs.readSync(fd, buf, 0, buf.length, null)
    if (!n) return { data: Buffer.concat(parts), stat }
    if ((size += n) > MAX_BYTES) return null
    parts.push(buf.subarray(0, n))
  }
}

interface Found { name: List; data: Buffer; stat: fs.Stats; entries: number }

/**
 * A list in data/, checked; null when there is none. What 0.25 reads without complaint is taken as it is, a record that
 * lacks something too (it never counted, and does not now); only what broke every request there stops the start.
 */
function readList(from: string, name: List, log: Log): Found | null {
  const at = path.join(from, name)
  const refuse = (why: string) => new Error(`${at} cannot be taken (${why}); no list was changed. Put the file right, or move it away to go on without what is in it`)
  let fd: number
  try { fd = openPlain(at) } catch (err) {
    const code = codeOf(err)
    if (code === 'ENOENT') return null
    throw refuse(code === 'ELOOP' ? 'a link' : code === 'ENXIO' ? 'a socket' : code)
  }
  let read: ReturnType<typeof readPlain>
  try { read = readPlain(fd) } finally { fs.closeSync(fd) }
  if (!read) throw refuse(`not a plain file of at most ${MAX_BYTES / 1024 / 1024} MB`)
  let list: unknown
  // JSON.parse's own error quotes the text
  try { list = JSON.parse(read.data.toString('utf8')) } catch { throw refuse('not JSON') }
  if (!Array.isArray(list) || list.includes(null)) throw refuse('not a list of records')
  const half = list.filter(r => NEEDS[name].some(k => typeof (r as Record<string, unknown>)[k] !== 'string')).length
  if (half) log(`[login] ${at}: ${half} of its records without ${NEEDS[name].join(', ').replace(/, (\w+)$/, ' or $1')}: taken as they are, though they may not work`)
  return { name, ...read, entries: list.length }
}

/** Text in a new file of the login folder, on the disk; its name there */
function writeAside(dir: number, name: string, data: Buffer | string, user: User): string {
  // Two starts at once may have the same process id, each in its container
  const tmp = `.${name}.${crypto.randomBytes(6).toString('hex')}.tmp`
  const fd = fs.openSync(inside(dir, tmp), O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
  try {
    fs.writeFileSync(fd, data)
    own(fd, 0o600, user)
    fs.fsyncSync(fd)
  } catch (err) {
    fs.rmSync(inside(dir, tmp), { force: true })
    throw err
  } finally { fs.closeSync(fd) }
  return tmp
}

/** Puts it in place only when nothing is there: false when another start was first */
function putNew(dir: number, tmp: string, name: string): boolean {
  try { fs.linkSync(inside(dir, tmp), inside(dir, name)); return true } catch (err) {
    if (codeOf(err) === 'EEXIST') return false
    if (!['EPERM', 'ENOTSUP', 'ENOSYS'].includes(codeOf(err))) throw err
  }
  // No hard links on this file system
  if (lookAt(inside(dir, name))) return false
  fs.renameSync(inside(dir, tmp), inside(dir, name))
  return true
}

/** The original becomes .moved. False when it is not what was read any more (an older web is still running): it stays */
function setAside(from: string, f: Found, log: Log): boolean {
  const at = path.join(from, f.name)
  const now = lookAt(at)
  if (!now) return true
  if (now.ino !== f.stat.ino || now.size !== f.stat.size || now.mtimeMs !== f.stat.mtimeMs) return false
  try { fs.renameSync(at, `${at}.moved`) } catch (err) {
    log(`[login] ${at} was taken, but could not be renamed to ${f.name}.moved (${codeOf(err)}). It is not used any more: delete it`)
  }
  return true
}

/** The renames in data/ on the disk. Lost, they cost a warning at the next start */
function syncQuietly(folder: string): void {
  try {
    const fd = openFolder(folder)
    try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  } catch { /* said at the next start */ }
}

/** An empty list counts from now on: said, as nobody would look for the reason why no token works */
function sayEmpty(from: string, to: string, name: List, log: Log): void {
  const moved = path.join(from, `${name}.moved`)
  if (lookAt(moved)) log(`[login] WARNING: ${name} is in neither ${to} nor ${from}, so p9m-login goes on with an empty one. ${moved} is there: a list that moved earlier, not read by itself as the web service could have written it. If ${to} was lost and it is to count: rename it to ${name}, then ${TAKE}`)
  else log(`[login] ${name}: none in ${from}, so p9m-login starts with an empty list`)
}

const removeAll = (dir: number, tmps: string[]) => { for (const t of tmps) fs.rmSync(inside(dir, t), { force: true }) }

/** A folder that is not there is a mount that is missing: as "no lists" it would leave everyone without tokens for good */
function needFolder(from: string): void {
  if (!lookAt(from)?.isDirectory()) throw new Error(`${from} is not there, or not a folder: the lists are taken from it`)
}

/**
 * The one-shot. The login folder and all in it: 10002:10002, 0700 / 0600; the roots of its volumes too, 0755 (`volumes`;
 * the web and the executor look into theirs). A list missing in data/ is written empty: from then on a file put there
 * counts as little as one beside a list that moved. Both are checked before either is written.
 */
export function moveLoginData(o: { from: string; to: string; owner?: User; volumes?: string[]; log?: Log; tried?: Try }): { moved: string[]; newer: string[] } {
  const { from, to, owner = LOGIN_USER, log = say } = o
  needFolder(from)
  needUsable(from, to, owner, o.tried ?? tryAs)
  for (const v of o.volumes ?? []) {
    if (!lookAt(v)) continue
    const fd = openFolder(v)
    try { if (!own(fd, 0o755, owner)) log(`[login] ${v} could not be given to ${owner.uid}:${owner.gid}`) } finally { fs.closeSync(fd) }
  }
  const dir = openLoginFolder(to, owner, log)
  try {
    const missing = LISTS.filter(name => !lookAt(inside(dir, name)))
    const newer: string[] = LISTS.filter(name => !missing.includes(name) && lookAt(path.join(from, name)))
    const found = missing.map(name => ({ name, list: readList(from, name, log) }))
    const tmps: string[] = []
    const moved: Found[] = []
    try {
      for (const { name, list } of found) tmps.push(writeAside(dir, name, list?.data ?? '[]', owner))
      found.forEach(({ name, list }, i) => {
        if (!putNew(dir, tmps[i], name)) return
        if (list) moved.push(list)
        else sayEmpty(from, to, name, log)
      })
    } finally { removeAll(dir, tmps) }
    if (found.length) fs.fsyncSync(dir)
    // The login folder itself, when it is new: on the disk before an original goes
    if (moved.length) syncFolder(path.dirname(to))
    for (const f of moved) if (!setAside(from, f, log)) newer.push(f.name)
    if (moved.length) {
      syncQuietly(from)
      log(`[login] moved into ${to}: ${moved.map(f => `${f.name} (${f.entries})`).join(', ')}. ${from} keeps them as .moved, which nothing reads`)
    }
    if (newer.length) log(`[login] WARNING: not used: ${newer.map(f => path.join(from, f)).join(', ')}: p9m-login has its own list, and the web service could have written this one. If an older Purgatorium changed it after a rollback, that does not count here (a token revoked there still works) until: ${TAKE}. If not, delete it`)
    return { moved: moved.map(f => f.name), newer }
  } finally { fs.closeSync(dir) }
}

/**
 * docker compose run --rm p9m-login-data take-lists: replaces the lists by those in data/, keeps the old as
 * .before-<time>, each time under a name of its own.
 * For the way forward after a rollback, with p9m-login stopped. Both are checked and on the disk before either counts;
 * one that is not in data/ stays as it is.
 */
export function takeLists(o: { from: string; to: string; log?: Log }): { taken: string[] } {
  const { from, to, log = say } = o
  needFolder(from)
  needUsable(from, to, LOGIN_USER, tryAs)
  const dir = openLoginFolder(to, LOGIN_USER, log)
  try {
    const found = LISTS.map(name => readList(from, name, log)).filter(f => f !== null)
    if (!found.length) { log(`[login] nothing taken: ${from} has neither ${LISTS.join(' nor ')}`); return { taken: [] } }
    const tmps: string[] = [], kept: string[] = []
    const aside = (name: string, data: Buffer) => { const tmp = writeAside(dir, name, data, LOGIN_USER); tmps.push(tmp); return { tmp, name } }
    try {
      const stamp = new Date().toISOString().replace(/[-:.]/g, '')
      // The same: an earlier take-lists was cut short, and has kept the old one
      const old = found.flatMap(f => {
        const was = lookAt(inside(dir, f.name)) ? fs.readFileSync(inside(dir, f.name)) : null
        return was && !was.equals(f.data) ? [aside(`${f.name}.before-${stamp}`, was)] : []
      })
      const lists = found.map(f => aside(f.name, f.data))
      for (const { tmp, name } of old) {
        if (!putNew(dir, tmp, name)) throw new Error(`${path.join(to, name)} is there already; nothing taken: run the same command again`)
        kept.push(name)
      }
      fs.fsyncSync(dir)
      for (const { tmp, name } of lists) fs.renameSync(inside(dir, tmp), inside(dir, name))
      fs.fsyncSync(dir)
    } finally { removeAll(dir, tmps) }
    syncFolder(path.dirname(to))
    const changed = found.filter(f => !setAside(from, f, log))
    syncQuietly(from)
    log(`[login] taken from ${from}: ${found.map(f => `${f.name} (${f.entries})`).join(', ')}${kept.length ? `. From before, in ${to}: ${kept.join(', ')}` : ''}`)
    if (changed.length) log(`[login] WARNING: ${changed.map(f => f.name).join(', ')} in ${from} changed meanwhile: is an older Purgatorium still running?`)
    return { taken: found.map(f => f.name) }
  } finally { fs.closeSync(dir) }
}
