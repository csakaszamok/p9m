import fs from 'fs'
import path from 'path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { sandboxesDir, sandboxDir } from '../sandboxPaths'
import { HELPER_IMAGE } from '../helperImage'
import { BASES_DIR, BASE_KEY } from '../dockerFilter/p9mRules'
import { writeFileAtomic } from '../atomicWrite'

/**
 * A sysbox-vm sandbox's system folders (/etc, /usr, /var, /opt) as overlays: the image's folders, copied once per image
 * digest into a base under opt/sandboxes/.Bases (read-only, shared), below the sandbox's own upper and work folders in
 * its directory (system/<dir>/upper, system/<dir>/work). A create then copies nothing: ~3 s instead of ~6 s for a
 * volume Docker seeds from the image (docs/sysbox-vm-system-folders.md).
 *
 * Sysbox runs every container as the same range of host ids (/etc/subuid's sysbox line) and id-maps bind mounts and
 * volumes, but not an overlay mounted for it: the base's owners are shifted into that range once, as the upper's are by
 * the kernel (it writes as the container's root, that is the range's first id).
 */

const execFileAsync = promisify(execFile)

/** `docker <args>`; tests replace it. */
export type Docker = (args: string[]) => Promise<{ stdout: string }>
const docker: Docker = args => execFileAsync('docker', args, { maxBuffer: 16 * 1024 * 1024, timeout: 15 * 60_000 })

/** In a runtime's compose text: the base's path, which the create fills in. */
export const SYSTEM_BASE = '${system_base}'
/** The file in a sandbox's directory that pins it to its base: the image reference, then the base's folder name. */
export const BASE_FILE = 'system-base'
/** The sandbox directory's folder of upper and work folders. */
export const SYSTEM_FOLDER = 'system'
/** A base being made: `.tmp-<random>`, renamed to its key when whole. */
const TMP = /^\.tmp-[0-9a-f]{12}$/

export interface Shift { uid: number; gid: number }

/** The system folders a runtime's compose text lays over a base (`lowerdir=${system_base}/<dir>`), in order. */
export function systemDirsOf(text: string): string[] {
  const dirs = [...text.matchAll(/lowerdir=\$\{system_base\}\/([a-z]{1,16})(?=[,"'\s]|$)/g)].map(m => m[1])
  return [...new Set(dirs)]
}

/** The first id of user `who`'s range in /etc/subuid or /etc/subgid (`who:start:count`); null without one. */
export function subidStart(text: string, who = 'sysbox'): number | null {
  for (const line of text.split('\n')) {
    const m = /^([^:#\s]+):(\d+):(\d+)\s*$/.exec(line.trim())
    if (m && m[1] === who && Number(m[3]) >= 65536) return Number(m[2])
  }
  return null
}

/** The folder name of a base: the image's digest and the id shift it was made with. */
export const baseKey = (digestHex: string, shift: Shift): string => `sha256.${digestHex}.${shift.uid}.${shift.gid}`

/** The shift a base's folder name says. */
export function shiftOfKey(key: string): Shift | null {
  if (!BASE_KEY.test(key)) return null
  const [, , uid, gid] = key.split('.')
  return { uid: Number(uid), gid: Number(gid) }
}

export const basesDir = () => `${sandboxesDir()}/${BASES_DIR}`

let shiftRead: Promise<Shift> | undefined
/**
 * Sysbox's id range on the host, read once from its /etc/subuid and /etc/subgid (a short-lived helper: Purgatorium's
 * container does not see the host's /etc). Not guessed: without a sysbox line, no base can be made.
 */
export function sysboxShift(run: Docker = docker): Promise<Shift> {
  shiftRead ??= (async () => {
    const { stdout } = await run(['run', '--rm', '--label', 'p9m.helper=subid', '--network', 'none',
      '--mount', 'type=bind,src=/etc/subuid,dst=/subuid,readonly', '--mount', 'type=bind,src=/etc/subgid,dst=/subgid,readonly',
      HELPER_IMAGE, 'sh', '-c', 'cat /subuid; echo ---; cat /subgid'])
    const [uids = '', gids = ''] = stdout.split('---')
    const uid = subidStart(uids), gid = subidStart(gids)
    if (uid === null || gid === null) throw new Error('The host has no sysbox line of 65536 ids in /etc/subuid and /etc/subgid: Sysbox is not installed as its installer does')
    return { uid, gid }
  })().catch(err => { shiftRead = undefined; throw err })
  return shiftRead
}

/** Forgets the shift read (tests). */
export function forgetShift(): void { shiftRead = undefined }

/** An image's repository, without its tag or digest. */
export function repositoryOf(image: string): string {
  const at = image.indexOf('@')
  const name = at < 0 ? image : image.slice(0, at)
  const slash = name.lastIndexOf('/'), colon = name.lastIndexOf(':')
  return colon > slash ? name.slice(0, colon) : name
}

/**
 * The image's digest, pulled when it is not here: the registry's (repository@sha256:…), which can be pulled again to make
 * the same base on another server; an image built here has only its id.
 */
export async function imageDigest(image: string, run: Docker = docker): Promise<{ ref: string; hex: string }> {
  const inspect = async () => {
    const { stdout } = await run(['image', 'inspect', '--format', '{{json .RepoDigests}} {{.Id}}', image])
    return stdout.trim()
  }
  let line: string
  try { line = await inspect() } catch {
    await run(['pull', '--quiet', image])
    line = await inspect()
  }
  const space = line.lastIndexOf(' ')
  const digests = JSON.parse(line.slice(0, space) || '[]') as unknown
  const id = line.slice(space + 1)
  const repo = repositoryOf(image)
  const own = Array.isArray(digests) ? digests.find((d): d is string => typeof d === 'string' && repositoryOf(d) === repo && /@sha256:[0-9a-f]{64}$/.test(d)) : undefined
  if (own) return { ref: own, hex: own.slice(-64) }
  const m = /^sha256:([0-9a-f]{64})$/.exec(id)
  if (!m) throw new Error(`Cannot tell the digest of the image ${image}`)
  return { ref: id, hex: m[1] }
}

/**
 * The script a helper of the image itself runs as root (with runc, not sysbox): its folders into /bases/<tmp>, every
 * owner moved up by the shift. GNU tar's owner and group maps do the shift, so modes (setuid) and attributes (file
 * capabilities) are set after the owner, as tar always does. Docker's own files in /etc (hosts, hostname, resolv.conf)
 * stay out: empty, as in the image; Docker mounts its own over them in the sandbox.
 */
export const EXTRACT_SCRIPT = [
  'set -eu',
  'out=/out; uid=$1; gid=$2; shift 2',
  'cd /',
  'map() { sort -un | while read -r n; do echo "+$n +$((n + $1))"; done; }',
  'find "$@" -xdev -printf "%U\\n" | map "$uid" > /tmp/uid-map',
  'find "$@" -xdev -printf "%G\\n" | map "$gid" > /tmp/gid-map',
  'tar --create --file=- --numeric-owner --owner-map=/tmp/uid-map --group-map=/tmp/gid-map --xattrs --xattrs-include="*" --one-file-system --anchored --exclude=etc/hosts --exclude=etc/hostname --exclude=etc/resolv.conf "$@" | tar --extract --file=- --directory="$out" --numeric-owner --same-owner --preserve-permissions --xattrs --xattrs-include="*"',
  'if [ -d "$out/etc" ]; then for f in hosts hostname resolv.conf; do : > "$out/etc/$f"; chown "$uid:$gid" "$out/etc/$f"; chmod 644 "$out/etc/$f"; done; fi',
].join('\n')

/** Used now: its age starts again, so the clean-up leaves it while a create writes the compose file that names it. */
function touch(dir: string): void {
  const now = new Date()
  try { fs.utimesSync(dir, now, now) } catch { /* read-only file system: the hour still holds from its making */ }
}

/** Bases being made, by key: a second create of the same image waits for the first one's. */
const making = new Map<string, Promise<void>>()

export interface Base {
  /** The image reference it was made from (repository@sha256:…, or the id of an image built here) */
  ref: string
  /** Its folder name under .Bases */
  key: string
  shift: Shift
}

/**
 * The base of the image's folders: made the first time an image digest is used (with this host's Sysbox range), then
 * shared by every sandbox of it, never written again. `hostBases`: .Bases as the host sees it, for the helper's mount.
 */
export async function ensureBase(image: string, dirs: string[], hostBases: string, run: Docker = docker): Promise<Base> {
  if (!dirs.length || dirs.some(d => !/^[a-z]{1,16}$/.test(d))) throw new Error(`Not system folders: ${dirs.join(', ')}`)
  const [{ ref, hex }, shift] = await Promise.all([imageDigest(image, run), sysboxShift(run)])
  const key = baseKey(hex, shift)
  const dir = `${basesDir()}/${key}`
  const whole = () => dirs.every(d => fs.existsSync(`${dir}/${d}`))
  if (fs.existsSync(dir)) {
    // A base is never changed once made: sandboxes may run on it
    if (!whole()) throw new Error(`The base ${key} lacks a folder of ${dirs.join(', ')}: remove it by hand once no sandbox uses it`)
    touch(dir)
    return { ref, key, shift }
  }
  let made = making.get(key)
  if (!made) {
    made = makeBase(ref, key, shift, dirs, hostBases, run).finally(() => making.delete(key))
    making.set(key, made)
  }
  await made
  if (!whole()) throw new Error(`The base ${key} lacks a folder of ${dirs.join(', ')}`)
  return { ref, key, shift }
}

async function makeBase(ref: string, key: string, shift: Shift, dirs: string[], hostBases: string, run: Docker): Promise<void> {
  const bases = basesDir()
  const dir = `${bases}/${key}`
  // Only Purgatorium goes in there: the files are the machine's own, as root of a sandbox sees them
  fs.mkdirSync(bases, { recursive: true, mode: 0o700 })
  const tmp = `.tmp-${crypto.randomBytes(6).toString('hex')}`
  const t0 = Date.now()
  try {
    // Only its own new folder: the image runs as root here, and the other bases are other sandboxes' machines
    fs.mkdirSync(`${bases}/${tmp}`, { mode: 0o755 })
    await run(['run', '--rm', '--label', 'p9m.helper=system-base', '--network', 'none', '--user', '0:0', '--entrypoint', '/bin/sh',
      '--mount', `type=bind,src=${hostBases}/${tmp},dst=/out`, ref, '-c', EXTRACT_SCRIPT, 'sh', String(shift.uid), String(shift.gid), ...dirs])
    fs.writeFileSync(`${bases}/${tmp}/image`, `${ref}\n`)
    // Another Purgatorium process may have made it meanwhile: theirs stays
    if (fs.existsSync(dir)) { fs.rmSync(`${bases}/${tmp}`, { recursive: true, force: true }); return }
    fs.renameSync(`${bases}/${tmp}`, dir)
    // Read-only: nothing adds or removes a folder of it
    fs.chmodSync(dir, 0o555)
  } catch (err) {
    fs.rmSync(`${bases}/${tmp}`, { recursive: true, force: true })
    throw new Error(`The system folders of ${ref} could not be copied: ${err instanceof Error ? err.message : err}`)
  }
  console.log(`[base] ${key.slice(0, 19)}… made from ${ref} in ${((Date.now() - t0) / 1000).toFixed(1)} s`)
}

/**
 * A new sandbox's upper and work folders, empty: the upper the container's root's (the range's first ids), the work
 * folder the kernel's own. Its pin to the base too.
 */
export function prepareUppers(dir: string, dirs: string[], base: Base): void {
  const system = `${dir}/${SYSTEM_FOLDER}`
  fs.mkdirSync(system, { mode: 0o700 })
  for (const d of dirs) {
    fs.mkdirSync(`${system}/${d}`, { mode: 0o700 })
    fs.mkdirSync(`${system}/${d}/upper`, { mode: 0o755 })
    fs.chownSync(`${system}/${d}/upper`, base.shift.uid, base.shift.gid)
    fs.mkdirSync(`${system}/${d}/work`, { mode: 0o700 })
  }
  writeFileAtomic(`${dir}/${BASE_FILE}`, `${base.ref}\n${base.key}\n`)
}

/** A sandbox's pin, from its directory's file (or that file's text, as a backup holds it); null when it has none. */
export function pinOf(text: string | null): { ref: string; key: string } | null {
  const [ref = '', key = ''] = (text ?? '').split('\n').map(l => l.trim())
  return ref && BASE_KEY.test(key) && /^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/.test(ref) && ref.length <= 300 ? { ref, key } : null
}

/** A file's text; '' when it is not there. Any other failure throws: then nothing can be told unused. */
function textIfAny(file: string): string {
  try { return fs.readFileSync(file, 'utf8') } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw err
  }
}

/**
 * Every folder that may be a sandbox's (opt/sandboxes/<owner>/<name>, and the older opt/sandboxes/<name>), more than
 * there are: a listing that fails throws, where listSandboxDirs would leave that owner out and its bases look unused.
 */
function everySandboxDir(): string[] {
  const root = sandboxesDir()
  const subdirs = (p: string) => fs.readdirSync(p, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name)
  const dirs: string[] = []
  for (const top of subdirs(root)) {
    if (top === BASES_DIR) continue
    dirs.push(`${root}/${top}`)
    for (const name of subdirs(`${root}/${top}`)) dirs.push(`${root}/${top}/${name}`)
  }
  return dirs
}

/** The bases that some sandbox's compose file (its overlay's lowerdir) or pin names, by key. */
export function basesInUse(dirs = everySandboxDir()): Set<string> {
  const used = new Set<string>()
  for (const dir of dirs) {
    const text = textIfAny(`${dir}/docker-compose.yml`)
    for (const m of text.matchAll(new RegExp(`/${BASES_DIR.replace('.', '\\.')}/(sha256\\.[0-9a-f]{64}\\.\\d+\\.\\d+)/`, 'g'))) used.add(m[1])
    const pin = pinOf(textIfAny(`${dir}/${BASE_FILE}`))
    if (pin) used.add(pin.key)
  }
  return used
}

/**
 * Removes the bases no sandbox uses any more, and copies an earlier Purgatorium left half made. One younger than an
 * hour stays: a create may have made it and not yet written its compose file. Archives and backups do not need one: an
 * archive holds the whole folders, and a restore makes the base again from the image (repository@sha256:…).
 */
export function cleanUnusedBases(now = Date.now(), used = basesInUse()): string[] {
  // A compose file is written in place (truncated first) by some migrations: one read empty a moment ago would make its
  // base look unused. The pin file (written atomically) names it too, and the hour covers a create in between
  const bases = basesDir()
  let names: string[]
  try { names = fs.readdirSync(bases) } catch { return [] }
  const removed: string[] = []
  for (const name of names) {
    if (!BASE_KEY.test(name) && !TMP.test(name)) continue
    if (used.has(name) || [...making.keys()].includes(name)) continue
    const at = `${bases}/${name}`
    try {
      if (now - fs.statSync(at).mtimeMs < 3_600_000) continue
      fs.chmodSync(at, 0o700)
      fs.rmSync(at, { recursive: true, force: true })
      removed.push(name)
    } catch (err) { console.error(`[base] cannot remove ${name}:`, err instanceof Error ? err.message : err) }
  }
  if (removed.length) console.log(`[base] removed ${removed.length} unused: ${removed.map(n => `${n.slice(0, 19)}…`).join(', ')}`)
  return removed
}

/** The sandbox's overlay volumes (Docker's local driver with type=overlay), by name → its upper folder's suffix. */
export async function overlayVolumes(project: string, run: Docker = docker): Promise<Map<string, { dir: string }>> {
  const { stdout } = await run(['volume', 'ls', '-q', '--filter', `label=com.docker.compose.project=${project}`])
  const names = stdout.split('\n').map(l => l.trim()).filter(Boolean)
  const out = new Map<string, { dir: string }>()
  if (!names.length) return out
  const { stdout: json } = await run(['volume', 'inspect', ...names])
  for (const v of JSON.parse(json) as { Name: string; Options?: Record<string, string> | null }[]) {
    const dir = /^system_([a-z]{1,16})$/.exec(v.Name.slice(project.length + 1))?.[1]
    if (v.Options?.type === 'overlay' && dir && v.Name.startsWith(`${project}_`)) out.set(v.Name, { dir })
  }
  return out
}

/** Whether a volume's options say overlay (`docker volume inspect`'s Options). */
export const isOverlay = (options: Record<string, string> | null | undefined): boolean => options?.type === 'overlay'

/** The host path of a sandbox's upper folder of `dir`, from the host's path of opt/sandboxes. */
export function upperOf(name: string, dir: string, hostSandboxes: string): string {
  const own = sandboxDir(name)
  if (!own || !/^[a-z]{1,16}$/.test(dir)) throw new Error(`No upper folder ${dir} of ${name}`)
  return `${hostSandboxes}${own.slice(sandboxesDir().length)}/${SYSTEM_FOLDER}/${dir}/upper`
}

/**
 * A sandbox whose containers are down, given the base a backup of it names (restore as a new sandbox, restore on another
 * server): its compose file names that base instead, made from the backup's image if it is not here, and its overlay
 * volumes go (compose makes them again with the new lower folder). Only an image of the repository its runtime uses:
 * a backup cannot make Purgatorium pull and run another. Nothing when it is that base already.
 */
export async function repinBase(name: string, pin: { ref: string; key: string }, hostSandboxes: string, run: Docker = docker): Promise<boolean> {
  const dir = sandboxDir(name)
  if (!dir) throw new Error(`Sandbox not found: ${name}`)
  const composePath = `${dir}/docker-compose.yml`
  const text = fs.readFileSync(composePath, 'utf8')
  const now = pinOf(fs.existsSync(`${dir}/${BASE_FILE}`) ? fs.readFileSync(`${dir}/${BASE_FILE}`, 'utf8') : null)
  if (!now) throw new Error(`${name} has no system folders of its own to restore into`)
  // That base already: a repin that failed after its pin was written (a volume not made) is made whole on a retry
  // A backup names its image by digest, the one its key is of: never a tag, which could be any image of the repository
  const digest = /(?:^|@)sha256:([0-9a-f]{64})$/.exec(pin.ref)?.[1]
  if (!digest || pin.key.split('.')[1] !== digest) throw new Error(`This backup's base ${pin.key} is not of the image ${pin.ref}`)
  if (now.key === pin.key) {
    await createOverlayVolumes(name, text, run, new Set((await overlayVolumes(name, run)).keys()))
    return false
  }
  const want = shiftOfKey(pin.key), have = shiftOfKey(now.key)
  if (!want || !have || want.uid !== have.uid || want.gid !== have.gid) {
    throw new Error(`This backup was made where Sysbox runs sandboxes as ids from ${want?.uid}, and here it is ${have?.uid}: its system folders' owners would be wrong`)
  }
  // An image built here has only its id: no other one than the sandbox's own
  const local = (ref: string) => ref.startsWith('sha256:')
  if ((local(pin.ref) || local(now.ref)) ? pin.ref !== now.ref : repositoryOf(pin.ref) !== repositoryOf(now.ref)) {
    throw new Error(`This backup's system folders are of the image ${pin.ref}, not of ${local(now.ref) ? now.ref : repositoryOf(now.ref)}`)
  }
  const dirs = [...new Set([...text.matchAll(new RegExp(`/${BASES_DIR.replace('.', '\\.')}/${now.key.replace(/\./g, '\\.')}/([a-z]{1,16})(?=[,"'\\s]|$)`, 'g'))].map(m => m[1]))]
  const base = await ensureBase(pin.ref, dirs, `${hostSandboxes}/${BASES_DIR}`, run)
  if (base.key !== pin.key) throw new Error(`The image ${pin.ref} gives the base ${base.key}, not ${pin.key}`)
  for (const volume of (await overlayVolumes(name, run)).keys()) await run(['volume', 'rm', volume])
  const repinned = text.split(`/${BASES_DIR}/${now.key}/`).join(`/${BASES_DIR}/${pin.key}/`)
  writeFileAtomic(composePath, repinned)
  writeFileAtomic(`${dir}/${BASE_FILE}`, `${base.ref}\n${base.key}\n`)
  // Made again at once, as compose would make them: the backup is loaded into their upper folders, and a restore
  // matches the backup's volumes with the sandbox's own
  await createOverlayVolumes(name, repinned, run)
  return true
}

/** The compose file's overlay volumes, made as compose makes them (its labels; the options as the file has them). */
export async function createOverlayVolumes(name: string, composeText: string, run: Docker = docker, existing = new Set<string>()): Promise<string[]> {
  const yaml = (await import('js-yaml')).default
  const volumes = ((yaml.load(composeText) as { volumes?: Record<string, { driver_opts?: Record<string, string> } | null> } | null)?.volumes) ?? {}
  const made: string[] = []
  for (const [key, v] of Object.entries(volumes)) {
    const opts = v?.driver_opts
    if (!/^system_[a-z]{1,16}$/.test(key) || opts?.type !== 'overlay' || typeof opts.o !== 'string' || existing.has(`${name}_${key}`)) continue
    await run(['volume', 'create', '--driver', 'local', '--opt', 'type=overlay', '--opt', 'device=overlay', '--opt', `o=${opts.o}`,
      '--label', `com.docker.compose.project=${name}`, '--label', `com.docker.compose.volume=${key}`, `${name}_${key}`])
    made.push(`${name}_${key}`)
  }
  return made
}

/**
 * The base a sandbox is pinned to, made again from its image if it is gone (Purgatorium's folder restored without
 * .Bases, say): before its containers are made or started, or the overlay has no lower folder. Nothing for a sandbox
 * without one, or whose base is there.
 */
export async function ensurePinnedBase(name: string, hostSandboxes: () => Promise<string>, run: Docker = docker): Promise<void> {
  const dir = sandboxDir(name)
  const pin = dir ? pinOf(textIfAny(`${dir}/${BASE_FILE}`)) : null
  if (!dir || !pin) return
  if (fs.existsSync(`${basesDir()}/${pin.key}`)) { touch(`${basesDir()}/${pin.key}`); return }
  const text = textIfAny(`${dir}/docker-compose.yml`)
  const dirs = [...new Set([...text.matchAll(new RegExp(`/${BASES_DIR.replace('.', '\\.')}/${pin.key.replace(/\./g, '\\.')}/([a-z]{1,16})(?=[,"'\\s]|$)`, 'g'))].map(m => m[1]))]
  if (!dirs.length) return
  console.warn(`[base] ${name}: its base ${pin.key.slice(0, 19)}… is gone: made again from ${pin.ref}`)
  const base = await ensureBase(pin.ref, dirs, `${await hostSandboxes()}/${BASES_DIR}`, run)
  if (base.key !== pin.key) throw new Error(`${name}'s base cannot be made again: ${pin.ref} gives ${base.key}, not ${pin.key}`)
}

/**
 * A sandbox whose containers are down, made with overlay system folders, given a backup made before them (its volumes
 * sandbox_etc, sandbox_usr, …: whole folders): its compose file gets those named volumes again, as a sandbox made then
 * had them, and its overlay volumes, upper folders and pin go. Compose makes the named volumes (empty) at its next up.
 */
export async function toNamedSystemVolumes(name: string, run: Docker = docker): Promise<string[]> {
  const dir = sandboxDir(name)
  if (!dir) throw new Error(`Sandbox not found: ${name}`)
  const composePath = `${dir}/docker-compose.yml`
  const yaml = (await import('js-yaml')).default
  const doc = yaml.load(fs.readFileSync(composePath, 'utf8')) as { services?: { sandbox?: { volumes?: unknown[] } }; volumes?: Record<string, unknown> }
  const service = doc.services?.sandbox
  const dirs: string[] = []
  service!.volumes = (service?.volumes ?? []).map(v => {
    const source = (v as { source?: unknown } | null)?.source
    const d = typeof source === 'string' ? /^system_([a-z]{1,16})$/.exec(source)?.[1] : undefined
    if (!d) return v
    dirs.push(d)
    return `sandbox_${d}:${(v as { target: string }).target}`
  })
  for (const d of dirs) {
    delete doc.volumes?.[`system_${d}`]
    doc.volumes = { ...doc.volumes, [`sandbox_${d}`]: null }
  }
  for (const volume of (await overlayVolumes(name, run)).keys()) await run(['volume', 'rm', volume])
  fs.writeFileSync(composePath, yaml.dump(doc, { lineWidth: -1 }))
  fs.rmSync(`${dir}/${SYSTEM_FOLDER}`, { recursive: true, force: true })
  fs.rmSync(`${dir}/${BASE_FILE}`, { force: true })
  // Made here, empty, for the backup to be loaded into (compose takes them as its own by their labels); Docker copies
  // nothing of the image into a volume that is not empty
  for (const d of dirs) {
    await run(['volume', 'create', '--label', `com.docker.compose.project=${name}`, '--label', `com.docker.compose.volume=sandbox_${d}`, `${name}_sandbox_${d}`])
  }
  return dirs
}

/** A path inside the base folder (tests and the docs' commands). */
export const basePath = (key: string, ...parts: string[]) => path.posix.join(basesDir(), key, ...parts)
