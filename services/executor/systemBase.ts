import fs from 'fs'
import path from 'path'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { allSandboxDirs, isNobodys, sandboxesDir, sandboxDir, forgetSandboxDir, listSandboxDirs } from '../sandboxPaths'
import { HELPER_IMAGE } from '../helperImage'
import { baseCheckCommand, baseStreamCommand, baseUnpackCommand, helperCommand, helperUser, SYS_ADMIN_PROFILE, systemFoldersCommand, systemMoveCommand } from '../helperCommands'
import { CLONE_IMAGE } from '../dockerFilter/images'
import { BASES_DIR } from '../dockerFilter/p9mRules'
import { HOLDER, HOLDS, holderName } from '../dockerFilter/systemVolumes'
import { BASE_KEY, BASE_LABEL, baseVolume, overlayOf, sandboxesVolume, SYSTEM_LABEL, systemVolume } from '../dockerFilter/volumeNames'
import { usesSystemVolume } from '../composeFiles'
import { executorFile } from '../dataPaths'
import { selfContainerId } from '../selfContainer'
import { listProjectVolumes } from '../project'
import { isRemoving } from '../removing'
import { writeFileAtomic, writeFileDurable } from '../atomicWrite'
import { rewriteSandboxFile, writeSandboxFileAtomic } from '../sandboxFs'
import { isCreating } from './busy'
import { ownStack, stackOfFiles } from './ownFolders'

/**
 * A sysbox-vm sandbox's system folders (/etc, /usr, /var, /opt) as overlays: the image's folders, copied once per image
 * digest into a base (read-only, shared), below the sandbox's own upper and work folders. A create then copies nothing:
 * ~3 s instead of ~6 s for a volume Docker seeds from the image (docs/sysbox-vm-system-folders.md).
 *
 * Docker mounts an overlay's folders by their paths on the host and follows links on the way, so they are in volumes
 * that only helpers with fixed commands write (dockerFilter/systemVolumes.ts): the base in <stack>_base_<key>, a
 * sandbox's own in <sandbox>_system. Docker does not know that an overlay uses them; a container that never runs, the
 * holder, names both and so keeps them from `docker volume prune -a`.
 *
 * Sysbox runs every container as the same range of host ids (/etc/subuid's sysbox line) and id-maps bind mounts and
 * volumes, but not an overlay mounted for it: the base's owners are shifted into that range once, as the upper's are by
 * the kernel (it writes as the container's root, that is the range's first id).
 *
 * A sandbox made before 0.26 has its upper folders in its own directory and its base under opt/sandboxes/.Bases, until
 * it is moved (subpathMigration.ts, with `The move` below): its compose file has no volume with SYSTEM_LABEL.
 */

const execFileAsync = promisify(execFile)

/** `docker <args>`, and one `docker <from>` into another; tests replace it. */
export type Docker = ((args: string[], ms?: number) => Promise<{ stdout: string }>) & { pipe?: (from: string[], to: string[]) => Promise<void> }
const LONGEST_MS = 15 * 60_000
const docker: Docker = (args, ms = LONGEST_MS) => execFileAsync('docker', args, { maxBuffer: 16 * 1024 * 1024, timeout: ms })
docker.pipe = (from, to) => pipeDocker(from, to)

const messageOf = (err: unknown): string => err instanceof Error ? err.message : String(err)
/** Docker's answer that there is none, not a failure of its own */
const noSuch = (what: 'volume' | 'container', err: unknown): boolean => `${(err as { stderr?: string }).stderr ?? ''} ${messageOf(err)}`.toLowerCase().includes(`no such ${what}`)

/**
 * The output of one `docker run` into another. An image is not trusted: one whose copy never ends, or fills the disk, is
 * stopped. Both containers have an init, or they would ignore the signal.
 */
export async function pipeDocker(from: string[], to: string[], limits: { ms?: number; bytes?: number } = {}): Promise<void> {
  const { ms = LONGEST_MS, bytes = 20 * 1024 ** 3 } = limits
  const a = spawn('docker', from, { stdio: ['ignore', 'pipe', 'pipe'] }), b = spawn('docker', to, { stdio: ['pipe', 'ignore', 'pipe'] })
  let why = '', seen = 0
  const stop = (said: string) => { why ||= said; a.kill(); b.kill() }
  const timer = setTimeout(() => stop(`it took longer than ${ms / 1000} s`), ms)
  a.stdout.on('data', (chunk: Buffer) => { if ((seen += chunk.length) > bytes) stop(`it is larger than ${bytes} bytes`) })
  b.stdin.on('error', () => {}) // it ended first: its own words say why
  a.stdout.pipe(b.stdin)
  const ended = (p: typeof a | typeof b) => new Promise<string>(resolve => {
    let said = ''
    p.stderr.on('data', (chunk: Buffer) => { said = (said + chunk).slice(-4000) })
    p.on('error', err => resolve(messageOf(err)))
    p.on('close', code => resolve(code === 0 ? '' : said.trim().split('\n').pop() || `docker ended with ${code}`))
  })
  try {
    const second = ended(b).then(said => { if (said) stop(said); return said })
    const failed = [await ended(a), await second].find(Boolean)
    if (why || failed) throw new Error(why || failed)
  } finally { clearTimeout(timer) }
}

/** In a runtime's compose text: the base's path, which the create fills in. */
export const SYSTEM_BASE = '${system_base}'
/** The file in a sandbox's directory that pins it to its base: the image reference, then the base's folder name. */
export const BASE_FILE = 'system-base'
/** The sandbox directory's folder of upper and work folders. services/helperCommands.ts has this name too, in what a backup leaves out. */
export const SYSTEM_FOLDER = 'system'
/** The admin puts it into a sandbox's folder whose system folders are lost, so that it can be deleted without them */
export const LOST_FILE = 'system-lost'
export const saidLost = (dir: string): boolean => fs.existsSync(`${dir}/${LOST_FILE}`)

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

/** The bases of sandboxes made before 0.26, and one that was being made then */
const BASE_TMP = /^\.tmp-[0-9a-f]{12}$/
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
      HELPER_IMAGE, ...helperCommand('subid').cmd])
    const [uids = '', gids = ''] = stdout.split('---')
    const uid = subidStart(uids), gid = subidStart(gids)
    if (uid === null || gid === null) throw new Error('The host has no sysbox line of 65536 ids in /etc/subuid and /etc/subgid: Sysbox is not installed as its installer does')
    return { uid, gid }
  })().catch(err => { shiftRead = undefined; throw err })
  return shiftRead
}

/** Forgets the shift read (tests). */
export function forgetShift(): void { shiftRead = undefined; imageRead = undefined; lately.clear() }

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

/** A volume as `docker volume inspect` describes it */
interface Vol { Name: string; Labels?: Record<string, string> | null; Options?: Record<string, string> | null; Mountpoint: string; CreatedAt?: string }

/** Those of them that are there, by name. Throws when Docker does not say */
async function volumesNamed(names: string[], run: Docker): Promise<Map<string, Vol>> {
  let out: string
  try { out = (await run(['volume', 'inspect', ...names])).stdout } catch (err) {
    // It prints the others all the same
    if (!noSuch('volume', err)) throw err
    out = (err as { stdout?: string }).stdout || '[]'
  }
  return new Map((JSON.parse(out) as Vol[]).map(v => [v.Name, v]))
}

/** The bases known to be whole, by volume, with when Docker made it: one made again since has another time */
const basesFile = () => executorFile('bases.json')
function wholeBases(): Record<string, string> {
  try { return JSON.parse(fs.readFileSync(basesFile(), 'utf8')) as Record<string, string> } catch { return {} } // looked at again
}
function noteWhole(v: Vol): void {
  try { writeFileAtomic(basesFile(), JSON.stringify({ ...wholeBases(), [v.Name]: v.CreatedAt ?? '' })) } catch (err) { console.error('[base] bases.json cannot be written:', messageOf(err)) }
}

/** Bases being made, by volume: a second create of the same image waits for the first one's. */
const making = new Map<string, Promise<Vol>>()
/** When each was last asked for: a create does so before it writes the pin that names it */
const lately = new Map<string, number>()

export interface Base {
  /** The image reference it was made from (repository@sha256:…, or the id of an image built here) */
  ref: string
  /** The image's digest and the id shift, which its volume is named after */
  key: string
  shift: Shift
  /** Its volume's folder on the host */
  mountpoint: string
}

/**
 * The base of the image's folders: made the first time an image digest is used (with this host's Sysbox range), then
 * shared by every sandbox of it, never written again.
 */
export async function ensureBase(image: string, dirs: string[], run: Docker = docker): Promise<Base> {
  if (!dirs.length || dirs.some(d => !/^[a-z]{1,16}$/.test(d))) throw new Error(`Not system folders: ${dirs.join(', ')}`)
  const [{ ref, hex }, shift, stack] = await Promise.all([imageDigest(image, run), sysboxShift(run), stackOfFiles()])
  const key = baseKey(hex, shift), volume = baseVolume(stack, key)
  lately.set(volume, Date.now())
  let made = making.get(volume)
  if (!made) {
    made = wholeBase({ ref, shift, volume, stack }, dirs, run).finally(() => making.delete(volume))
    making.set(volume, made)
  }
  return { ref, key, shift, mountpoint: (await made).Mountpoint }
}

const baseMount = (volume: string, more = ''): string[] => ['--network', 'none', '--mount', `type=volume,src=${volume},dst=/b${more},volume-nocopy`]

/** `docker volume create` gives back a volume that is there, as it is: only the label tells whose it is */
async function ownVolume(name: string, label: string, stack: string, run: Docker): Promise<Vol | undefined> {
  const v = (await volumesNamed([name], run)).get(name)
  if (v && v.Labels?.[label] !== stack) throw new Error(`The volume ${name} is not Purgatorium's: it has no label ${label}=${stack}`)
  return v
}

async function wholeBase(o: { ref: string; shift: Shift; volume: string; stack: string }, dirs: string[], run: Docker): Promise<Vol> {
  const { ref, shift, volume, stack } = o
  const there = await ownVolume(volume, BASE_LABEL, stack, run)
  if (there) {
    if (there.CreatedAt && wholeBases()[volume] === there.CreatedAt) return there
    if (await isWhole(volume, run)) { noteWhole(there); return there }
    // Its making was cut short. No sandbox is on it: its holder is made only once the base is whole
    console.warn(`[base] ${volume} was left half made: made again`)
    await run(['volume', 'rm', volume])
  }
  const t0 = Date.now()
  await run(['volume', 'create', '--label', `${BASE_LABEL}=${stack}`, volume])
  await ownVolume(volume, BASE_LABEL, stack, run)
  try {
    // The image's own programs read it, as root, and never see the volume; ours write it
    const out = baseStreamCommand(shift.uid, shift.gid, dirs), into = baseUnpackCommand(shift.uid, shift.gid, ref, dirs)
    await run.pipe!(['run', '--rm', '--init', '--label', 'p9m.helper=system-base', '--network', 'none', '--user', helperUser('system-base'), '--entrypoint', ...out.entrypoint!, ref, ...out.cmd],
      ['run', '--rm', '--init', '-i', '--label', 'p9m.helper=base-unpack', ...baseMount(volume), CLONE_IMAGE, ...into.cmd])
  } catch (err) {
    // Left there, it is made again by the next create all the same
    await run(['volume', 'rm', volume]).catch(e => console.error(`[base] the half-made ${volume} stays:`, messageOf(e)))
    throw new Error(`The system folders of ${ref} could not be copied: ${messageOf(err)}`)
  }
  const made = (await volumesNamed([volume], run)).get(volume)
  if (!made) throw new Error(`The volume ${volume} is gone right after it was made`)
  noteWhole(made)
  console.log(`[base] ${volume} made from ${ref} in ${((Date.now() - t0) / 1000).toFixed(1)} s`)
  return made
}

async function isWhole(volume: string, run: Docker): Promise<boolean> {
  try { await run(['run', '--rm', '--label', 'p9m.helper=base-unpack', ...baseMount(volume, ',readonly'), CLONE_IMAGE, ...baseCheckCommand().cmd]); return true } catch (err) {
    if ((err as { code?: unknown }).code === 1) return false // `test` said no; anything else is Docker's own failure
    throw err
  }
}

// ---- A sandbox's own

/** One thing at a time for a sandbox: its holder is made by its start, and by the executor's */
const turns = new Map<string, Promise<unknown>>()
function inTurn<T>(name: string, work: () => Promise<T>): Promise<T> {
  const p = (turns.get(name) ?? Promise.resolve()).then(work, work)
  const settled = p.catch(() => {}).finally(() => { if (turns.get(name) === settled) turns.delete(name) })
  turns.set(name, settled)
  return p
}

let imageRead: Promise<string> | undefined
/** Purgatorium's own image: surely on the host */
const ownImage = (run: Docker): Promise<string> =>
  imageRead ??= run(['container', 'inspect', '--format', '{{.Image}}', selfContainerId()]).then(r => r.stdout.trim()).catch(err => { imageRead = undefined; throw err })

/**
 * The holder names a base of another compose project: the install folder was renamed, or this install is a copy.
 * docker-filter does not even show it, or a copy could take the original's sandboxes apart.
 */
export class RenamedError extends Error {
  readonly renamed = true
  constructor(name: string, readonly old: string | null) { super(`${name} was ${madeUnder(old)}`) }
}
const madeUnder = (old: string | null) => `made under another compose project${old ? ` (${old})` : ''}, which its system folders are named after: set COMPOSE_PROJECT_NAME=${old ?? '<the name it had before>'} in .env and start Purgatorium again`

/** What to say when Docker did not answer about a holder: that, or the error as it is */
function ofHolder(name: string, err: unknown): unknown {
  if (!/refused: container \(rule: whose\)/.test(`${(err as { stderr?: string }).stderr ?? ''} ${messageOf(err)}`)) return err
  const dir = sandboxDir(name)
  let old: string | null = null
  try { old = /lowerdir=[^,]*\/([^/,]+)_base_sha256\./.exec(textIfAny(`${dir}/docker-compose.yml`))?.[1] ?? null } catch { /* said without it */ }
  return new RenamedError(name, old)
}

/** Before anything of a sandbox is stopped for good, or for a while: throws RenamedError, since it could not start again */
export async function assertOwnHolder(name: string, run: Docker = docker): Promise<void> {
  const dir = sandboxDir(name)
  if (dir && !usesSystemVolume(dir)) return
  try { await run(['container', 'inspect', '--format', '{{.Id}}', holderName(name)]) } catch (err) {
    const said = ofHolder(name, err)
    if (said instanceof RenamedError) throw said
  }
}

/** The holder that names these two volumes, of today's image: an old one would keep the image of an earlier release */
async function holds(name: string, volumes: string[], run: Docker): Promise<void> {
  const holder = holderName(name), image = await ownImage(run)
  const there = await run(['container', 'inspect', '--format', '{{json .}}', holder]).then(r => JSON.parse(r.stdout) as { Image?: string; Mounts?: { Name?: string }[] }, err => {
    if (noSuch('container', err)) return null
    const said = ofHolder(name, err)
    if (said instanceof RenamedError) throw said
    throw new Error(`The container ${holder}, which keeps ${name}'s system folders, cannot be looked at: ${messageOf(err)}`)
  })
  if (there?.Image === image && volumes.every(v => there.Mounts?.some(m => m.Name === v))) return
  if (there) await run(['rm', '-f', holder])
  const [system, base] = volumes
  await run(['create', '--pull', 'never', '--name', holder, '--label', `p9m.helper=${HOLDER}`, '--label', `${HOLDS}=${name}`, '--network', 'none', '--cap-drop', 'ALL', '--entrypoint', ...helperCommand('holder').entrypoint!,
    '--mount', `type=volume,src=${system},dst=/system,readonly,volume-nocopy`, '--mount', `type=volume,src=${base},dst=/base,readonly,volume-nocopy`, image])
}

/** A sandbox's pin to its base */
const writePin = (dir: string, base: Pick<Base, 'ref' | 'key'>): void => writeFileAtomic(`${dir}/${BASE_FILE}`, `${base.ref}\n${base.key}\n`)

/** A sandbox's own volume, empty, and its holder: where the two volumes are */
async function ownVolumes(name: string, stack: string, base: Base, run: Docker): Promise<{ system_base: string; system_dir: string }> {
  const volume = systemVolume(name)
  await run(['volume', 'create', '--label', `com.docker.compose.project=${name}`, '--label', 'com.docker.compose.volume=system', '--label', `${SYSTEM_LABEL}=${stack}`, volume])
  const made = await ownVolume(volume, SYSTEM_LABEL, stack, run)
  if (!made) throw new Error(`The volume ${volume} is gone right after it was made`)
  await holds(name, [volume, baseVolume(stack, base.key)], run)
  return { system_base: base.mountpoint, system_dir: made.Mountpoint }
}

/**
 * A new sandbox's own volume with its empty upper and work folders, its holder and its pin. Its overlays are made by
 * compose, from what this returns: the values of ${system_base} and ${system_dir}. Nothing of it is left when it fails.
 */
export function makeSystem(name: string, dir: string, dirs: string[], base: Base, run: Docker = docker): Promise<{ system_base: string; system_dir: string }> {
  return inTurn(name, async () => {
    const volume = systemVolume(name), stack = await stackOfFiles()
    // `docker volume create` would give it back as it is, with what an earlier sandbox's user kept in it
    if ((await volumesNamed([volume], run)).has(volume)) throw new Error(`The volume ${volume} of an earlier sandbox of this name is still there. An admin removes it: docker rm -f ${holderName(name)}; docker volume rm ${volume}`)
    try {
      noteHalfMade(name, true)
      const made = await ownVolumes(name, stack, base, run)
      await run(['run', '--rm', '--label', 'p9m.helper=system-folders', '--network', 'none', '--mount', `type=volume,src=${volume},dst=/s,volume-nocopy`, HELPER_IMAGE, ...systemFoldersCommand(base.shift.uid, base.shift.gid, dirs).cmd])
      writePin(dir, base)
      return made
    } catch (err) {
      await dropHolder(name, run).then(() => dropSystemVolume(name, run)).catch(e => console.error(`[base] ${name}: what was made of its system folders stays:`, messageOf(e)))
      throw err
    }
  })
}

/** In the compose file of a sandbox with overlays: its own volume, which no service mounts; its label tells this form */
export function withSystemVolume(compose: Record<string, unknown>, stack: string): void {
  compose.volumes = { ...compose.volumes as object, system: { labels: { [SYSTEM_LABEL]: stack } } }
}

async function dropHolder(name: string, run: Docker): Promise<void> {
  try { await run(['rm', '-f', holderName(name)]) } catch (err) { if (!noSuch('container', err)) throw ofHolder(name, err) }
}
/** The volume with that label only: an admin's own runtime may have a volume `system` too */
async function systemVolumesOf(name: string, run: Docker): Promise<string[]> {
  const { stdout } = await run(['volume', 'ls', '-q', '--filter', `label=com.docker.compose.project=${name}`, '--filter', `label=${SYSTEM_LABEL}`])
  return stdout.split('\n').map(l => l.trim()).filter(Boolean)
}
async function dropSystemVolume(name: string, run: Docker): Promise<void> {
  for (const volume of await systemVolumesOf(name, run)) await run(['volume', 'rm', volume])
  noteHalfMade(name, false); copies.set(name, false)
}

// ---- A create cut short: its volume would keep the name from everybody, and nothing else tells that it was never used

/** Names of sandboxes in a file of the executor's, which a power cut does not take */
function nameList(file: string) {
  const at = () => executorFile(file)
  const names = (): string[] => { try { return JSON.parse(fs.readFileSync(at(), 'utf8')) as string[] } catch { return [] } }
  const set = (name: string, on: boolean): void => {
    const all = names()
    if (all.includes(name) === on) return
    const now = on ? [...all, name] : all.filter(n => n !== name)
    if (now.length) writeFileDurable(at(), JSON.stringify(now)); else fs.rmSync(at(), { force: true })
  }
  return { names, set }
}
const creates = nameList('creating.json')
/** Their volume is a copy that no sandbox ran on: only such a one may be thrown away for the older folders */
const copies = nameList('copying.json')
/** Their archive is whole, and they are being removed: what is gone of them since is in it */
const archived = nameList('archived.json')
/** On the disk before the volume is there, and off it before a container could write in it */
export const noteHalfMade = (name: string, on: boolean): void => creates.set(name, on)
export const noteArchived = (name: string, on: boolean): void => archived.set(name, on)
export const wasArchived = (name: string): boolean => archived.names().includes(name)

/** At the executor's start: what is left of creates that never came to a container, with their folder */
export async function cleanHalfMade(run: Docker = docker): Promise<void> {
  for (const name of creates.names()) {
    if (isCreating(name) || isNobodys(name)) continue // the pool removes its own (pool/marker.ts)
    try {
      const dir = sandboxDir(name), containers = (await run(['ps', '-aq', '--filter', `label=com.docker.compose.project=${name}`])).stdout.trim()
      // With its file and no container it is a sandbox in deep sleep: started or deleted as any
      if (containers || (dir && fs.existsSync(`${dir}/docker-compose.yml`))) { noteHalfMade(name, false); continue }
      await removeSystemVolume(name, run)
      if (dir) { fs.rmSync(dir, { recursive: true, force: true }); forgetSandboxDir(name) }
      console.warn(`[base] ${name}: its create was cut short before it had a container: what was made of it is removed, and its owner can use the name again`)
    } catch (err) { console.error(`[base] what is left of the create of ${name} stays:`, messageOf(err)) }
  }
}

/** At a delete, first of all: it would keep the volume. */
export const removeHolder = (name: string, run: Docker = docker): Promise<void> => inTurn(name, () => dropHolder(name, run))
/** At a delete, once the overlays on it are gone */
export const removeSystemVolume = (name: string, run: Docker = docker): Promise<void> => inTurn(name, async () => { await dropHolder(name, run); await dropSystemVolume(name, run) })
/** Whether a removed sandbox left it */
export const hasSystemVolume = async (name: string, run: Docker = docker): Promise<boolean> => (await systemVolumesOf(name, run)).length > 0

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
export function everySandboxDir(): string[] {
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
    for (const m of text.matchAll(/_base_(sha256\.[0-9a-f]{64}\.\d+\.\d+)\/_data\//g)) used.add(m[1])
    for (const m of text.matchAll(new RegExp(`/${BASES_DIR.replace('.', '\\.')}/(sha256\\.[0-9a-f]{64}\\.\\d+\\.\\d+)/`, 'g'))) used.add(m[1])
    const pin = pinOf(textIfAny(`${dir}/${BASE_FILE}`))
    if (pin) used.add(pin.key)
  }
  return used
}

/**
 * Removes the bases no sandbox uses any more, and copies an earlier Purgatorium left half made. One younger than an
 * hour stays: a create may have made it and not yet written its compose file. Archives and backups do not need one: an
 * archive holds the whole folders, and a restore makes the base again from the image (repository@sha256:…). Files and pins
 * say what is used, not Docker: a holder may be missing for a moment. One that a holder names stays, Docker refuses it.
 */
export async function cleanUnusedBases(now = Date.now(), run: Docker = docker): Promise<string[]> {
  // Read once Docker has said which there are: a create names its base before it makes anything of it
  const stack = await ownStack()
  const names = stack ? (await run(['volume', 'ls', '-q', '--filter', `label=${BASE_LABEL}=${stack}`])).stdout.split('\n').map(l => l.trim()).filter(Boolean) : []
  const found = names.length ? await volumesNamed(names, run) : new Map<string, Vol>()
  const used = basesInUse(), removed = cleanOldBases(now, used)
  const fresh = (at: number | undefined) => at !== undefined && now - at < 3_600_000
  for (const v of found.values()) {
    const key = v.Name.slice(baseVolume(stack!, '').length), madeAt = Date.parse(v.CreatedAt ?? '')
    if (used.has(key) || making.has(v.Name) || !Number.isFinite(madeAt) || fresh(madeAt) || fresh(lately.get(v.Name))) continue
    try { await run(['volume', 'rm', v.Name]); removed.push(key) } catch (err) { console.error(`[base] cannot remove ${v.Name}:`, messageOf(err)) }
  }
  if (removed.length) console.log(`[base] removed ${removed.length} unused: ${removed.map(n => `${n.slice(0, 19)}…`).join(', ')}`)
  return removed
}

/** The folders of sandboxes made before 0.26 */
function cleanOldBases(now: number, used: Set<string>): string[] {
  // A compose file is written in place (truncated first) by some migrations: one read empty a moment ago would make its
  // base look unused. The pin file (written atomically) names it too, and the hour covers a create in between
  const bases = basesDir()
  let names: string[]
  try { names = fs.readdirSync(bases) } catch { return [] }
  const removed: string[] = []
  for (const name of names) {
    if (!BASE_KEY.test(name) && !BASE_TMP.test(name)) continue
    if (used.has(name)) continue
    const at = `${bases}/${name}`
    try {
      if (now - fs.statSync(at).mtimeMs < 3_600_000) continue
      fs.chmodSync(at, 0o700)
      fs.rmSync(at, { recursive: true, force: true })
      removed.push(name)
    } catch (err) { console.error(`[base] cannot remove ${name}:`, err instanceof Error ? err.message : err) }
  }
  try { fs.rmdirSync(bases) } catch { /* not empty yet */ }
  return removed
}

/** The sandbox's overlay volumes (Docker's local driver with type=overlay), by name → its upper folder's suffix. */
export async function overlayVolumes(project: string, run: Docker = docker): Promise<Map<string, { dir: string; options: string }>> {
  const { stdout } = await run(['volume', 'ls', '-q', '--filter', `label=com.docker.compose.project=${project}`])
  const names = stdout.split('\n').map(l => l.trim()).filter(Boolean)
  const out = new Map<string, { dir: string; options: string }>()
  if (!names.length) return out
  const { stdout: json } = await run(['volume', 'inspect', ...names])
  for (const v of JSON.parse(json) as { Name: string; Options?: Record<string, string> | null }[]) {
    const dir = /^system_([a-z]{1,16})$/.exec(v.Name.slice(project.length + 1))?.[1]
    if (v.Options?.type === 'overlay' && dir && v.Name.startsWith(`${project}_`)) out.set(v.Name, { dir, options: v.Options.o ?? '' })
  }
  return out
}

/** Whether a volume's options say overlay (`docker volume inspect`'s Options). */
export const isOverlay = (options: Record<string, string> | null | undefined): boolean => options?.type === 'overlay'

// ---- The move of a sandbox made before 0.26 (subpathMigration.ts)

/** Several GB, many small files among them, on a slow disk */
const COPY_MS = 6 * 60 * 60_000
const MOVES = 'p9m.helper=system-move'

/** Whether all of these overlays of its file are plain volumes: put back by hand from an archive, which holds the whole folders */
export async function putBackWhole(name: string, dirs: string[], run: Docker = docker): Promise<boolean> {
  const there = [...(await volumesNamed(dirs.map(d => `${systemVolume(name)}_${d}`), run)).values()]
  return there.length === dirs.length && !there.some(v => isOverlay(v.Options))
}

/** The base its pin names, as a volume: the same content, made from the same image */
export async function baseOfPin(dir: string, dirs: string[], run: Docker = docker): Promise<Base> {
  const pin = pinOf(textIfAny(`${dir}/${BASE_FILE}`))
  if (!pin) throw new Error(`its file ${BASE_FILE}, which names the image of its system folders, is gone or cannot be read`)
  for (const d of dirs) if (!fs.existsSync(`${dir}/${SYSTEM_FOLDER}/${d}/upper`)) throw new Error(`its folder ${SYSTEM_FOLDER}/${d}/upper, with the changes in its /${d}, is missing`)
  const base = await ensureBase(pin.ref, dirs, run).catch(err => { throw new Error(`the image of its system folders, ${pin.ref}, cannot be had: ${lastWords(err)}`) })
  if (base.key !== pin.key) throw new Error(`its system folders were made on ${pin.key}, and ${pin.ref} gives ${base.key} here`)
  return base
}

/** Of a command that failed, not the command, which may hold a whole script; of one that said nothing, how it ended */
const lastWords = (err: unknown): string => {
  const { stderr, code, signal } = err as { stderr?: string; code?: unknown; signal?: string | null }
  const how = typeof code === 'number' ? code : signal
  return stderr?.trim().split('\n').pop() || (how ? `it ended with ${how} and said nothing` : messageOf(err).split('\n')[0])
}

/** Bytes on the disk of its older system folders */
export async function oldSystemBytes(dir: string): Promise<number> {
  // One that could not be read in part still says the rest
  const { stdout } = await execFileAsync('du', ['-sk', `${dir}/${SYSTEM_FOLDER}`], { timeout: LONGEST_MS }).catch((err: { stdout?: string }) => ({ stdout: err.stdout ?? '' }))
  return (Number(/^\d+/.exec(stdout)?.[0]) || 0) * 1024
}

const oldFoldersWhole = (name: string, dirs: string[]): boolean => {
  const dir = sandboxDir(name)
  return dir !== null && dirs.length > 0 && dirs.every(d => fs.existsSync(`${dir}/${SYSTEM_FOLDER}/${d}/upper`))
}

/**
 * Its own volume, always anew: what an earlier try copied may be older than what the sandbox wrote since. But never one
 * it may have run on: an older docker-compose.yml put back by hand names the older folders again
 */
export const beginMove = (name: string, base: Base, run: Docker = docker): Promise<{ system_base: string; system_dir: string }> => inTurn(name, async () => {
  const volume = systemVolume(name)
  if (!copies.names().includes(name) && (await volumesNamed([volume], run)).has(volume)) throw new Error(`the volume ${volume} is there already, and it may hold newer changes than its folder ${SYSTEM_FOLDER}: was an older docker-compose.yml put back? Put the newer one back`)
  await dropMoved(name, run)
  copies.set(name, true)
  // While the sandbox still runs
  await run(['image', 'inspect', '--format', '{{.Id}}', CLONE_IMAGE]).catch(() => run(['pull', '--quiet', CLONE_IMAGE]))
  return ownVolumes(name, await stackOfFiles(), base, run)
})

/** The copy itself, compared (SYSTEM_MOVE_SCRIPT), of a sandbox that stands still. own: <owner>/<name> */
export async function copyOldSystem(name: string, own: string, dirs: string[], run: Docker = docker): Promise<void> {
  try {
    // No --init: tini needs a call that the profile refuses
    await run(['run', '--rm', '--label', MOVES, '--network', 'none', '--cap-add', 'SYS_ADMIN', '--security-opt', `seccomp=${SYS_ADMIN_PROFILE}`,
      '--mount', `type=volume,src=${sandboxesVolume(await stackOfFiles())},dst=/from,readonly,volume-nocopy,volume-subpath=${own}/${SYSTEM_FOLDER}`,
      '--mount', `type=volume,src=${systemVolume(name)},dst=/s,volume-nocopy`, CLONE_IMAGE, ...systemMoveCommand(dirs).cmd], COPY_MS)
  } catch (err) { throw new Error(`its system folders could not be copied: ${lastWords(err)}`) }
}

async function dropMoved(name: string, run: Docker): Promise<void> {
  // The copy of a Purgatorium that was stopped goes on without it
  const copying = (await run(['ps', '-aq', '--filter', `label=${MOVES}`, '--filter', `volume=${systemVolume(name)}`])).stdout.split('\n').map(l => l.trim()).filter(Boolean)
  if (copying.length) await run(['rm', '-f', ...copying])
  await dropHolder(name, run); await dropSystemVolume(name, run)
}
/** Only while its file still names the older folders, dirs: nothing goes unless they are all there, and the volume is no more than a copy of them */
export const undoMove = (name: string, dirs: string[], run: Docker = docker): Promise<void> => inTurn(name, async () => {
  if (copies.names().includes(name) && oldFoldersWhole(name, dirs)) await dropMoved(name, run)
})
/** Its file names the volume: from now on the sandbox writes there */
export const copyInUse = (name: string): void => copies.set(name, false)
/** At the executor's start: those cut short between their new file and copyInUse get their overlays */
export async function copiesInUse(run: Docker = docker): Promise<void> {
  for (const name of copies.names()) {
    const dir = sandboxDir(name)
    if (dir && !usesSystemVolume(dir)) continue
    if (dir) await makeOverlays(name, run).catch(err => console.warn(`[sysbox-vm] ${name}: its overlays are made at its next start: ${messageOf(err)}`))
    copies.set(name, false)
  }
}

/** The older folders go once the sandbox has started on the volumes; one that sleeps keeps them till then. Never throws */
export async function dropOldSystem(name: string, run: Docker = docker): Promise<void> {
  const dir = sandboxDir(name)
  if (!dir || !usesSystemVolume(dir) || !fs.existsSync(`${dir}/${SYSTEM_FOLDER}`)) return
  try {
    const runs = (await run(['ps', '-q', '--filter', `label=com.docker.compose.project=${name}`, '--filter', 'label=com.docker.compose.service=sandbox'])).stdout.trim()
    const overlays = [...(await overlayVolumes(name, run)).values()]
    // The file is new, but its containers may be the old ones still: then their overlays name the older folders
    if (!runs || !overlays.length || !overlays.every(o => o.options.includes(`/${systemVolume(name)}/_data/`))) return
    await fs.promises.rm(`${dir}/${SYSTEM_FOLDER}`, { recursive: true, force: true })
    console.log(`[base] ${name} runs on its volume: its older system folders are removed`)
  } catch (err) { console.error(`[base] ${name}: its older system folders stay for now:`, messageOf(err)) }
}
/** At the executor's start: of those Sablier woke since, or whose removal was cut short */
export async function dropOldSystems(): Promise<void> { for (const { name } of listSandboxDirs()) await dropOldSystem(name) }

/**
 * A sandbox whose containers are down, given the base a backup of it names (restore as a new sandbox, restore on another
 * server): its compose file names that base instead, made from the backup's image if it is not here, and its overlay
 * volumes are made again with the new lower folder. Only an image of the repository its runtime uses:
 * a backup cannot make Purgatorium pull and run another. Nothing when it is that base already.
 */
export async function repinBase(name: string, pin: { ref: string; key: string }, run: Docker = docker): Promise<boolean> {
  const dir = sandboxDir(name)
  if (!dir) throw new Error(`Sandbox not found: ${name}`)
  const composePath = `${dir}/docker-compose.yml`
  const text = fs.readFileSync(composePath, 'utf8')
  const now = pinOf(fs.existsSync(`${dir}/${BASE_FILE}`) ? fs.readFileSync(`${dir}/${BASE_FILE}`, 'utf8') : null)
  if (!now) throw new Error(`${name} has no system folders of its own to restore into`)
  // A backup names its image by digest, the one its key is of: never a tag, which could be any image of the repository
  const digest = /(?:^|@)sha256:([0-9a-f]{64})$/.exec(pin.ref)?.[1]
  if (!digest || pin.key.split('.')[1] !== digest) throw new Error(`This backup's base ${pin.key} is not of the image ${pin.ref}`)
  // That base already: a repin that was cut short after its pin was written is made whole on a retry
  if (now.key === pin.key) { await inTurn(name, () => settle(name, run, true)); return false }
  if (!text.includes(SYSTEM_LABEL)) throw new Error(`${name} was not moved to this version's form of its system folders yet: restart Purgatorium, then try again`)
  const want = shiftOfKey(pin.key), have = shiftOfKey(now.key)
  if (!want || !have || want.uid !== have.uid || want.gid !== have.gid) {
    throw new Error(`This backup was made where Sysbox runs sandboxes as ids from ${want?.uid}, and here it is ${have?.uid}: its system folders' owners would be wrong`)
  }
  // An image built here has only its id: no other one than the sandbox's own
  const local = (ref: string) => ref.startsWith('sha256:')
  if ((local(pin.ref) || local(now.ref)) ? pin.ref !== now.ref : repositoryOf(pin.ref) !== repositoryOf(now.ref)) {
    throw new Error(`This backup's system folders are of the image ${pin.ref}, not of ${local(now.ref) ? now.ref : repositoryOf(now.ref)}`)
  }
  const base = await ensureBase(pin.ref, overlaysIn(await parsed(text)).map(o => o.dir), run)
  if (base.key !== pin.key) throw new Error(`The image ${pin.ref} gives the base ${base.key}, not ${pin.key}`)
  // The pin says which base; the compose file, the overlays and the holder follow it. All of them at once: the backup is
  // loaded into the upper folders, and a restore matches the backup's volumes with the sandbox's own
  writePin(dir, base)
  await inTurn(name, () => settle(name, run, true))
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
    await run(['volume', 'create', '--driver', 'local', '--opt', 'type=overlay', '--opt', 'device=overlay', '--opt', `o=${opts.o.replaceAll('$$', '$')}`,
      '--label', `com.docker.compose.project=${name}`, '--label', `com.docker.compose.volume=${key}`, `${name}_${key}`])
    made.push(`${name}_${key}`)
  }
  return made
}

interface Doc { services?: { sandbox?: { volumes?: unknown[] } }; volumes?: Record<string, { driver_opts?: Record<string, unknown>; labels?: unknown } | null> }
const parsed = async (text: string): Promise<Doc> => ((await import('js-yaml')).default.load(text) ?? {}) as Doc
const overlaysIn = (doc: Doc): { dir: string; opts: Record<string, unknown> }[] => Object.entries(doc.volumes ?? {}).flatMap(([key, v]) => {
  const dir = /^system_([a-z]{1,16})$/.exec(key)?.[1], opts = v?.driver_opts
  return dir && opts?.type === 'overlay' ? [{ dir, opts }] : []
})

/**
 * What a sandbox's overlays stand on, there and kept: its own volume, its base (made again from its image if it is gone),
 * and the holder that names both. Null: it has none of this.
 */
async function foundation(name: string, run: Docker) {
  const dir = sandboxDir(name)
  if (!dir || !usesSystemVolume(dir)) return null
  const doc = await parsed(textIfAny(`${dir}/docker-compose.yml`)), overlays = overlaysIn(doc)
  if (!overlays.length) return null
  const pin = pinOf(textIfAny(`${dir}/${BASE_FILE}`))
  if (!pin) throw new Error(`${name} cannot start: its file ${BASE_FILE}, which names the image of its system folders, is gone or cannot be read`)
  const volume = systemVolume(name), of = (d: string) => `${volume}_${d}`, baseName = baseVolume(await stackOfFiles(), pin.key)
  const seen = await volumesNamed([volume, baseName, ...overlays.map(o => of(o.dir))], run)
  // Put back by hand from an archive: whole folders in plain volumes, which need neither
  if (overlays.some(o => seen.has(of(o.dir)) && !isOverlay(seen.get(of(o.dir))!.Options))) return null
  const own = seen.get(volume)
  if (own?.Labels?.[SYSTEM_LABEL] === undefined) throw new Error(`${name} cannot start: the volume ${volume}, which holds the changes in its system folders, is gone. Restore its last backup as a new sandbox`)
  let mountpoint = seen.get(baseName)?.Mountpoint
  if (mountpoint === undefined) {
    await assertOwnHolder(name, run) // under another project's name every base would be copied, for nothing
    console.warn(`[base] ${name}: its base ${pin.key.slice(0, 19)}… is gone: made again from ${pin.ref}`)
    const base = await ensureBase(pin.ref, overlays.map(o => o.dir), run)
    if (base.key !== pin.key) throw new Error(`${name}'s base cannot be made again: ${pin.ref} gives ${base.key}, not ${pin.key}`)
    mountpoint = base.mountpoint
  }
  await holds(name, [volume, baseName], run)
  return { dir, doc, overlays: overlays.map(o => ({ ...o, volume: of(o.dir), there: seen.get(of(o.dir)), want: overlayOf(mountpoint, own.Mountpoint, o.dir) })) }
}

/**
 * The same, and its overlays name the two volumes' folders as Docker says them now: its data folder may have been moved,
 * and a volume keeps the options it was made with. Then they are made again, with nothing lost: the files are in the two.
 * all: those that are missing too, which else compose makes
 */
async function settle(name: string, run: Docker, all = false): Promise<void> {
  const on = await foundation(name, run)
  if (!on) return
  const file = `${on.dir}/docker-compose.yml`, inFile = (o: string) => o.replaceAll('$', '$$$$') // compose reads $$ as $
  const stale = on.overlays.filter(o => o.there && o.there.Options?.o !== o.want)
  let containers: string[] = []
  if (stale.length) {
    console.warn(`[base] ${name}: the overlays of its system folders are made again, where its volumes are now`)
    containers = (await run(['ps', '-aq', '--filter', `label=com.docker.compose.project=${name}`])).stdout.split('\n').map(l => l.trim()).filter(Boolean)
    if (containers.length) await run(['rm', '-f', ...containers])
    for (const o of stale) await run(['volume', 'rm', o.volume])
  }
  if (on.overlays.some(o => o.opts.o !== inFile(o.want))) {
    for (const o of on.overlays) o.opts.o = inFile(o.want)
    writeSandboxFileAtomic(on.dir, 'docker-compose.yml', (await import('js-yaml')).default.dump(on.doc, { lineWidth: -1 }), 0o644)
  }
  if (all || stale.length) {
    const kept = new Set(on.overlays.filter(o => o.there && !stale.includes(o)).map(o => o.volume))
    await createOverlayVolumes(name, fs.readFileSync(file, 'utf8'), run, kept)
  }
  // Whoever asked may only start what is there
  if (containers.length) await run(['compose', '-f', file, 'up', '--no-start'])
}

/** bad: the overlays its file names that are missing, or are others than it says. there: some overlay is there (one put back by hand has plain volumes) */
async function notAsInFile(name: string, dir: string, run: Docker): Promise<{ bad: string[]; there: boolean }> {
  let doc: Doc
  try { doc = await parsed(textIfAny(`${dir}/docker-compose.yml`)) } catch { return { bad: [], there: false } } // a sandbox whose file is damaged can be deleted: sandboxOps.ts looks for its volume
  const inFile = overlaysIn(doc).map(o => ({ volume: `${systemVolume(name)}_${o.dir}`, o: String(o.opts.o).replaceAll('$$', '$') }))
  if (!inFile.length) return { bad: [], there: false }
  const seen = await volumesNamed(inFile.map(v => v.volume), run)
  const bad = inFile.filter(v => { const there = seen.get(v.volume); return !there || (isOverlay(there.Options) && there.Options!.o !== v.o) }).map(v => v.volume)
  return { bad, there: [...seen.values()].some(v => isOverlay(v.Options)) }
}

/** The overlays of a sandbox that stands still, which else compose makes at its next start */
export const makeOverlays = (name: string, run: Docker = docker): Promise<void> => inTurn(name, () => settle(name, run, true))

/**
 * A sandbox's volumes for its backup. Its system folders are saved through their overlays, and in deep sleep there may be
 * none: they are made then. Throws when one that its file names is not there, or what they stand on: without it what is
 * saved would have no system folders, and nobody would know.
 */
export const volumesToSave = async (name: string, run: Docker = docker): Promise<string[]> => (await toSave(name, run, false)).volumes

/**
 * The same for its archive, after which it is deleted. lost: the admin has said that its system folders are (LOST_FILE),
 * and their own volume is gone indeed: then volumes is without them. While that volume is there nothing is lost, whatever
 * the file says: a registry that is down passes.
 */
export const volumesToArchive = (name: string, run: Docker = docker): Promise<{ volumes: string[]; lost: boolean }> => toSave(name, run, true)

async function toSave(name: string, run: Docker, toDelete: boolean): Promise<{ volumes: string[]; lost: boolean }> {
  const dir = sandboxDir(name), volume = systemVolume(name)
  let lost = false
  if (dir) await inTurn(name, async () => {
    const no = (why: string): never => { throw new Error(`Nothing of ${name} is saved or removed: ${why}`) }
    const moved = usesSystemVolume(dir), lostFile = `opt/sandboxes/${path.basename(path.dirname(dir))}/${name}/${LOST_FILE} in Purgatorium's folder on the host`
    let { bad, there } = await notAsInFile(name, dir, run)
    if (!bad.length && !(there && moved)) return
    if (!moved && fs.existsSync(`${dir}/${SYSTEM_FOLDER}`)) {
      no(`the volume ${bad[0]} of its system folders is not there or not as its docker-compose.yml says. Its changes are in its folder ${SYSTEM_FOLDER}: start it once${toDelete ? ', then delete it' : ''}. That copies them, which needs twice their size free on the disk: if it is full, make room first.${toDelete ? ` If it cannot start, an admin who does not need these changes: remove that folder and touch ${lostFile}, then delete it again` : ''}`)
    }
    const own = (await volumesNamed([volume], run)).has(volume)
    if (!bad.length && own) return
    // A delete that was cut short after its archive: what is left of it goes
    if (!own && wasArchived(name)) return
    if (!own) {
      if (toDelete && saidLost(dir)) {
        console.warn(`[base] ${name}: deleted without its system folders, as its file ${LOST_FILE} says`)
        lost = true
        return
      }
      no(`the volume ${volume}, which holds the changes in its system folders, is not there${bad.length ? `, nor is ${bad[0]}` : ''}.${toDelete ? ` An admin who accepts that these changes are lost: touch ${lostFile}, then delete it again` : ''}`)
    }
    const runs = (await run(['ps', '-q', '--filter', `label=com.docker.compose.project=${name}`])).stdout.trim()
    let why = ''
    if (!runs && moved) {
      try { await settle(name, run, true) } catch (err) { if (!toDelete || err instanceof RenamedError) throw err; why = messageOf(err) }
      bad = (await notAsInFile(name, dir, run)).bad
      if (!bad.length) return
    }
    why ||= `the volume ${bad[0]} of its system folders is not as its docker-compose.yml says`
    no(`${why}.${toDelete ? ` The changes in its system folders are still in the volume ${volume}: put that right and delete it again. ${notNeeded(name)}` : ''}`)
  })
  const volumes = await listProjectVolumes(name)
  if (!lost) return { volumes, lost }
  // The overlays show nothing without it. One put back by hand is a plain volume, with a whole folder in it
  const of = volumes.filter(v => v.startsWith(`${volume}_`)), seen = await volumesNamed(of, run)
  return { volumes: volumes.filter(v => !of.includes(v) || !isOverlay(seen.get(v)?.Options)), lost }
}

/** How an admin throws away changes that are still there */
export const notNeeded = (name: string): string => `An admin who does not need them: docker rm -f ${holderName(name)}; docker volume rm ${systemVolume(name)}`

/** Before whatever makes or starts a sandbox's containers (services/compose.ts) */
export const systemReady = (name: string, run: Docker = docker): Promise<void> => inTurn(name, async () => {
  await settle(name, run)
  noteArchived(name, false) // of a delete that failed: it writes again
  // All of them are there: a later delete must not take an old word for it
  const dir = sandboxDir(name)
  if (dir) fs.rmSync(`${dir}/${LOST_FILE}`, { force: true })
})

/** A sandbox's holder, made when it is missing, names another base or is of an earlier release's image */
export const ensureHolder = (name: string, run: Docker = docker): Promise<void> => inTurn(name, async () => { await foundation(name, run) })

/** At the executor's start: `docker container prune` takes a container that never ran, those in deep sleep are open then */
export async function ensureHolders(run: Docker = docker): Promise<void> {
  const renamed = new Map<string | null, string[]>()
  for (const { name } of allSandboxDirs()) {
    if (isCreating(name) || isRemoving(name)) continue
    try { await ensureHolder(name, run) } catch (err) {
      if (err instanceof RenamedError) { renamed.set(err.old, [...renamed.get(err.old) ?? [], name]); continue }
      console.error(`[base] ${name}: its system folders are not kept from a docker volume prune:`, messageOf(err))
    }
  }
  for (const [old, names] of renamed) console.error(`[base] ${names.join(', ')}: not started or deleted, and nothing of them is touched: ${madeUnder(old)}`)
}

/**
 * A sandbox whose containers are down, made with overlay system folders, given a backup made before them (its volumes
 * sandbox_etc, sandbox_usr, …: whole folders): its compose file gets those named volumes again, as a sandbox made then
 * had them, and its overlay volumes, its own volume and pin go. Compose makes the named volumes (empty) at its next up.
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
  const own = usesSystemVolume(dir)
  if (own) delete doc.volumes?.system
  for (const volume of (await overlayVolumes(name, run)).keys()) await run(['volume', 'rm', volume])
  rewriteSandboxFile(composePath, yaml.dump(doc, { lineWidth: -1 }))
  if (own) await removeSystemVolume(name, run)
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
