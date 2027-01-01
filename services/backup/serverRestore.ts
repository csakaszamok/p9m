import { TITLE_FILE } from '../title'
import { titleText } from '../titleWrite'
import { inactiveGrants, parseGrant } from '../appNames'
import { takeDownNow } from '../executor/takeDown'
import { hostResources } from '../docker'
import { diskDefault } from '../diskUsage'
import { NOTHING_HELD } from '../hold'
import { changeHold, failHold, holdSandbox, releaseHold } from '../holdWrite'
import { readMounts } from '../hostMounts'
import { portsOfText, writePorts, type DeclaredPort } from '../declaredPorts'
import { appsDomain } from '../domains'
import { RAW_NAME, rawNameOf, sandboxName, sandboxPrefix } from '../naming'
import { volumesToSave } from '../executor/systemBase'
import { formatBytes, type Limits } from '../resources'
import { writeSandboxFileAtomic } from '../sandboxFs'
import { EGRESS_FILE, parseState } from '../egress/state'
import { listSandboxDirs, sandboxDir, unsureOwner } from '../sandboxPaths'
import { parsePublicKey } from '../sshKeyFormat'
import { backupNote } from '../versionStep'
import { WEB_READS } from '../webUser'
import { NoProof, web } from '../../scripts/web-call.mjs'
import { backupConfig, hideRepository, type BackupConfig } from './config'
import { orAbort } from './limit'
import { assertMakeable, diskText, load, matchSystemFolders, mountsLeft, readManifest, volumesToLoad, type Manifest } from './restore'
import { restic, type Restic, type Snapshot } from './restic'
import { asJob, SAFETY_MS, textOf, type Job } from './run'
import { scheduleError, type Schedule } from './schedule'
import { backupState, MANIFEST_FILE, STATE_FILE, withSizes, type BackupEntry, type BackupState } from './state'
import { changeBackupState, writeBackupState } from './stateWrite'

/**
 * Bringing sandboxes back from their backups on a new server, after the old one was lost (scripts/restore-backups.mjs,
 * run by the admin). Each comes back under its former name and owner, with its backup id, schedule, app names, SSH
 * public keys and the template's extras, left stopped; certificates, keys and tokens are new. Two servers must never
 * write for the same sandbox: unless the admin says the old server is gone, its backup.json is marked (foreign), and
 * this server makes and forgets none of its backups until the admin confirms that (confirmOldServerGone). What the
 * repository holds is untrusted, and checked as a restore checks it (restore.ts).
 *
 * This runs in a process of its own, beside Purgatorium: the hold on disk, not a job in memory, keeps Purgatorium from
 * starting or backing up a sandbox before its data is loaded.
 */

/** What it works with; tests replace it. */
export interface ServerRestoreDeps {
  config: BackupConfig
  restic: Restic
  /** POST /sandboxes as the admin, through Purgatorium's API: ports, subnets and creates are its process's to share out */
  create: (body: Record<string, unknown>, signal: AbortSignal) => Promise<{ status: number; json: Record<string, unknown> }>
  volumes: (name: string) => Promise<string[]>
  /** Removes its containers, as deep sleep does */
  down: (name: string) => Promise<void>
  host: () => Promise<Limits>
}

function depsOf(deps: Partial<ServerRestoreDeps>): ServerRestoreDeps {
  const config = deps.config ?? backupConfig()
  if (!config) throw new Error("BACKUP_REPOSITORY and BACKUP_PASSWORD must be set as on the old server, and the storage's credentials too")
  return {
    config,
    restic: deps.restic ?? restic(config),
    create: deps.create ?? createByApi,
    volumes: deps.volumes ?? volumesToSave,
    down: deps.down ?? takeDownNow,
    host: deps.host ?? hostResources,
  }
}

/**
 * Through the web's socket for the admin scripts (services/scriptSocket.ts), with a proof of the admin's, from
 * p9m-executor. No time limit: a first create may pull the sandbox image for longer than any would allow.
 */
const createByApi: ServerRestoreDeps['create'] = (body, signal) => web('POST', '/sandboxes', body, { signal })

/** An error as it may be printed: where the storage is stays out of it. */
const hidden = (err: unknown, config: BackupConfig) => hideRepository(textOf(err), config)

// ---- What the repository holds

const BACKUP_ID = /^[A-Za-z0-9][A-Za-z0-9-]*$/
const SNAPSHOT_ID = /^[0-9a-f]{64}$/
const isBackup = (s: Snapshot) => s.tags.includes('p9m:backup')
const isSafety = (s: Snapshot) => s.tags.includes('p9m:safety')
/** run.ts tags each backup with name:<name> and owner:<owner>, its commas as %2C */
const tagOf = (s: Snapshot, key: string) => s.tags.find(t => t.startsWith(`${key}:`))?.slice(key.length + 1) ?? ''

/** A sandbox's backups in the repository, as `list` shows them. here: what is here of it already, or null. */
export interface ServerBackup { backupId: string; name: string; owner: string; at: string; snapshot: string; here: string | null }
type Found = ServerBackup & { snapshots: Snapshot[] }

/** Purgatorium's backups and safety backups, by backup id, the newest first, with ISO times. */
function byBackupId(snapshots: Snapshot[]): Map<string, Snapshot[]> {
  const ids = new Map<string, Snapshot[]>()
  for (const s of snapshots) {
    const at = typeof s.time === 'string' ? Date.parse(s.time) : NaN
    if (typeof s.id !== 'string' || !SNAPSHOT_ID.test(s.id) || typeof s.host !== 'string' || !BACKUP_ID.test(s.host) || isNaN(at) || !Array.isArray(s.tags)) continue
    if (!isBackup(s) && !isSafety(s)) continue
    ids.set(s.host, [...ids.get(s.host) ?? [], { ...s, time: new Date(at).toISOString() }])
  }
  for (const list of ids.values()) list.sort((a, b) => Date.parse(b.time) - Date.parse(a.time))
  return ids
}

/** What is here of it already: a sandbox of its name, or one with its backup id. A damaged backup.json cannot tell. */
function hereOf(backupId: string, name: string): string | null {
  if (sandboxDir(name)) return `a sandbox named ${name} exists here`
  for (const { name: other } of listSandboxDirs()) {
    try { if (backupState(other)?.backupId === backupId) return `${other} exists here with this backup id` } catch { /* damaged */ }
  }
  return null
}

/** One per backup id that has a backup, by its newest. Not Restic.ready: that would make a repository where there is none. */
async function backupsIn(d: ServerRestoreDeps, signal?: AbortSignal): Promise<Found[]> {
  let all: Snapshot[]
  try { all = await d.restic.snapshots({ signal }) } catch (err) { throw new Error(hidden(err, d.config)) }
  const found: Found[] = []
  for (const [backupId, snapshots] of byBackupId(all)) {
    const newest = snapshots.find(isBackup)
    if (!newest) continue
    const name = tagOf(newest, 'name')
    found.push({ backupId, name, owner: tagOf(newest, 'owner').replaceAll('%2C', ','), at: newest.time, snapshot: newest.id, here: hereOf(backupId, name), snapshots })
  }
  return found.sort((a, b) => a.name.localeCompare(b.name) || b.at.localeCompare(a.at))
}

/** The sandboxes the repository has backups of, by name. */
export async function listServerBackups(deps: Partial<ServerRestoreDeps> = {}, signal?: AbortSignal): Promise<ServerBackup[]> {
  return (await backupsIn(depsOf(deps), signal)).map(({ snapshots: _, ...b }) => b)
}

// ---- Restoring

/** How one went. name: the sandbox's; notes: what the admin should know of it, also when it was restored. */
export interface Outcome { asked: string; name?: string; ok: boolean; message: string; notes: string[] }

/**
 * Restores the newest backup of each sandbox asked for (its name, raw name or backup id), or of all of them, the newest
 * first. One that cannot be restored does not keep the others from it. oldServerIsGone: backups are turned on for those
 * whose backups were on. owner: whose it is, where the backup leaves it open (ownerFor). signal: the admin stops it; the one being loaded stays held, as failed. say: progress.
 */
export async function restoreServerBackups(
  which: { names: string[] } | { all: true },
  opts: { oldServerIsGone: boolean; owner?: string; signal?: AbortSignal; say?: (line: string) => void },
  deps: Partial<ServerRestoreDeps> = {},
): Promise<Outcome[]> {
  const d = depsOf(deps), signal = opts.signal ?? new AbortController().signal, say = opts.say ?? (() => {})
  const found = await backupsIn(d, signal)
  const asked = 'all' in which
    ? [...found].sort((a, b) => b.at.localeCompare(a.at)).map(f => ({ asked: f.name || f.backupId, found: f }))
    : which.names.map(name => pick(name, found))
  const outcomes: Outcome[] = []
  for (const a of asked) {
    if (!a.found) outcomes.push({ asked: a.asked, ok: false, message: a.refusal, notes: [] })
    else if (signal.aborted) outcomes.push({ asked: a.asked, ok: false, message: 'Not restored: stopped by the administrator', notes: [] })
    else outcomes.push(await restoreOne(a.asked, a.found, opts, d, signal, say))
  }
  return outcomes
}

function pick(asked: string, found: Found[]): { asked: string; found: Found } | { asked: string; found?: undefined; refusal: string } {
  const byId = found.find(f => f.backupId === asked)
  if (byId) return { asked, found: byId }
  for (const name of [asked, sandboxName(asked)]) {
    const same = found.filter(f => f.name === name)
    if (same.length === 1) return { asked, found: same[0] }
    // One may have been deleted on the old server, and the name given to another
    if (same.length > 1) return { asked, refusal: `Sandboxes with ${same.length} backup ids were named ${name}: give the backup id of the one to restore: ${same.map(f => `${f.backupId} (newest ${f.at})`).join(', ')}` }
  }
  return { asked, refusal: `There is no backup of ${asked} in the repository` }
}

/** Everything a restore needs, read and checked before anything is made. */
interface Plan {
  name: string
  snapshot: string
  manifest: Manifest
  state: BackupState
  /** Its volumes in the backup, by their suffix */
  volumes: string[]
  /** POST /sandboxes */
  body: Record<string, unknown>
  /** Files of its directory to write, by their path in it, with their mode */
  files: Array<{ file: string; text: string; mode: number }>
  /** A VM sandbox's declared ports (its apps): written with frpc's file for this server's domain */
  ports: DeclaredPort[]
  notes: string[]
}

async function restoreOne(asked: string, found: Found, opts: LookOpts, d: ServerRestoreDeps, signal: AbortSignal, say: (line: string) => void): Promise<Outcome> {
  say(`${found.name || found.backupId}: reading its backup of ${found.at}`)
  let plan: Plan
  try { plan = await look(found, opts, d, signal) } catch (err) {
    return { asked, ok: false, message: `Not restored: ${hidden(err, d.config)}`, notes: [] }
  }
  const { name, notes } = plan
  try {
    say(`${name}: making it`)
    await make(plan, d, signal)
  } catch (err) {
    return { asked, name, ok: false, message: `Not restored: ${hidden(err, d.config)}`, notes: [] }
  }
  try {
    await asJob(name, 'restore', job => fill(plan, job, d, signal, say))
  } catch (err) {
    return { asked, name, ok: false, message: hidden(err, d.config), notes }
  }
  try { for (const g of inactiveGrants(name)) notes.push(`Its app name ${g.name} is not active here: ${g.reason}`) } catch { /* only a note */ }
  return { asked, name, ok: true, message: `Restored from its backup of ${found.at}, and left stopped`, notes }
}

interface LookOpts { oldServerIsGone: boolean; owner?: string }

/** The backup's owner; where that may be one of two users (unsureOwner), the one of them the admin named */
function ownerFor(written: string, named: string | undefined): string {
  if (!unsureOwner(written)) {
    if (named !== undefined && named !== written) throw new Error(`Its owner is ${JSON.stringify(written)}: --owner gives it to nobody else`)
    return written
  }
  const either = [written, written.replaceAll('$$', '$')]
  const which = `${either.map(o => JSON.stringify(o)).join(' or ')} (before 0.26 a $ could be written as $$)`
  if (named === undefined) throw new Error(`Its owner may be ${which}: restore it alone, with --owner='<address>'`)
  if (!either.includes(named)) throw new Error(`${JSON.stringify(named)} is not one of those who may be its owner: ${which}`)
  return named
}

/** What can be wrong with the backup, or with this server for it. Nothing is made. */
async function look(found: Found, { oldServerIsGone, owner: named }: LookOpts, d: ServerRestoreDeps, signal: AbortSignal): Promise<Plan> {
  const { backupId, snapshot } = found
  const read = (file: string) => d.restic.readConfig(snapshot, file, signal)
  const text = await read(MANIFEST_FILE)
  const manifest = readManifest(text)
  if (manifest.backupId !== backupId) throw new Error('This backup is of another sandbox: its manifest has another backup id')
  const more = JSON.parse(text!) as Record<string, unknown> // readManifest read it
  const name = typeof more.source === 'string' ? more.source : ''
  const raw = rawNameOf(name)
  if (!raw || !RAW_NAME.test(raw)) throw new Error(`Its manifest names it ${JSON.stringify(name)}, not a sandbox name of this server (SANDBOX_PREFIX=${sandboxPrefix()}): set SANDBOX_PREFIX as on the old server`)
  if (name !== found.name) throw new Error(`Its manifest names it ${JSON.stringify(name)}, and its backup ${JSON.stringify(found.name)}`)
  const written = manifest.owner
  if (!written || written !== written.trim() || /[\x00-\x1f\x7f-\x9f]/.test(written)) throw new Error(`Its owner in the manifest, ${JSON.stringify(written)}, is not one`)
  if (written !== found.owner) throw new Error(`Its manifest says its owner is ${JSON.stringify(written)}, and its backup ${JSON.stringify(found.owner)}`)
  const owner = ownerFor(written, named)
  const schedule = scheduleOf(more.schedule)
  const here = hereOf(backupId, name)
  if (here) throw new Error(here)
  assertMakeable(manifest)

  // The rest of its directory that it keeps; its certificates, keys and tokens are made new
  const madeBy = backupNote(more.p9m_version)
  const notes: string[] = madeBy ? [madeBy] : []
  const mounts = readMounts(await read('docker-compose.yml') ?? '')
  const left = mountsLeft(mounts)
  if (left) notes.push(left)
  const keys = keysOf(await read('ssh-extra-keys'))
  if (keys.left) notes.push(`${keys.left} of the SSH keys it was made with could not be read, and were left out`)
  const files: Plan['files'] = []
  const grants = grantsOf(await read('app-names.json'))
  if (grants.length) files.push({ file: 'app-names.json', text: JSON.stringify({ names: grants }), mode: 0o644 })
  if (manifest.title) files.push({ file: TITLE_FILE, text: titleText(manifest.title), mode: WEB_READS })
  const extrasText = await read('extras.json')
  const extras = extrasOf(extrasText)
  if (extras) files.push({ file: 'extras.json', text: JSON.stringify(extras), mode: WEB_READS })
  else if (extrasText !== null) notes.push('Its extras.json (the passwords its template made) is damaged: left empty')
  // The template's stack, with those passwords; read by the sandbox (as /inner)
  const inner = await read('inner/docker-compose.yml')
  if (inner !== null) files.push({ file: 'inner/docker-compose.yml', text: inner, mode: 0o644 })
  // Its outgoing rules as they were, what the admin gave too: it is the same sandbox, brought back by the admin
  const rules = await read(EGRESS_FILE)
  if (rules !== null) {
    try { files.push({ file: EGRESS_FILE, text: JSON.stringify(parseState(rules), null, 2), mode: WEB_READS }) } catch {
      notes.push('Its outgoing rules (egress.json) could not be read, and were left out: it has those of a new sandbox')
    }
  }
  // A VM sandbox's apps: its declared ports live in its folder, not in its volumes
  const ports = portsOfText(await read('ports.json'))
  if (ports.left.length) notes.push(`${ports.left.length} of its declared ports could not be used here, and were left out: ${ports.left.join('; ')}`)

  const wasOn = wasEnabled(await read(STATE_FILE))
  if (!oldServerIsGone) notes.push(`Its backups are off, and this server makes and forgets none of them, so that two servers never write for it: once the old server is gone, run restore-backups old-server-is-gone ${name}`)
  else if (!wasOn) notes.push('Its backups are off: they were off on the old server')
  const state: BackupState = {
    backupId, enabled: oldServerIsGone && wasOn, enabledAt: new Date().toISOString(), schedule, backups: entriesOf(found.snapshots),
    ...(oldServerIsGone ? {} : { foreign: { enabled: wasOn } }),
  }

  const volumes = await d.restic.volumesIn(snapshot, signal)
  const host = await orAbort(d.host(), signal, 0)
  const { limits, idleTimeout, deepSleepAfter } = manifest
  // It has to fit into its disk limit, which may have been only a warning on the old server. On a disk it takes a little
  // more than its files' sizes
  const size = found.snapshots.find(s => s.id === snapshot)?.size ?? 0, had = manifest.disk ?? diskDefault().bytes
  const disk = size * 1.25 > had ? Math.ceil(size * 1.25) + 1024 ** 3 : manifest.disk
  if (disk !== manifest.disk) notes.push(`Its disk limit is ${formatBytes(disk!)} here, since it holds about ${formatBytes(size)} and ${formatBytes(had)} may be too little for it`)
  // As it was: the admin makes it, so only the host limits it
  const body = {
    name: raw, owner, runtime: manifest.runtime, template: manifest.template, create_inner_stack: false,
    ...(limits ? { cpus: Math.min(limits.cpus, host.cpus), memory: `${Math.floor(Math.min(limits.memory, host.memory) / 1024 ** 2)}m` } : {}),
    ...(disk ? { disk: diskText(disk) } : {}),
    ...(idleTimeout ? { idle_timeout: idleTimeout } : {}),
    ...(deepSleepAfter ? { deep_sleep_after: deepSleepAfter } : {}),
    ...(keys.keys.length ? { ssh_keys: keys.keys } : {}),
  }
  return { name, snapshot, manifest, state, volumes, body, files, ports: ports.ports, notes }
}

function scheduleOf(v: unknown): Schedule {
  const s = (typeof v === 'object' && v !== null ? v : {}) as Record<string, unknown>
  if (typeof s.cron !== 'string' || typeof s.timeZone !== 'string' || s.cron.length > 200 || s.timeZone.length > 100) throw new Error('Its schedule in the manifest is missing or damaged')
  const schedule = { cron: s.cron, timeZone: s.timeZone }
  const error = scheduleError(schedule, null)
  if (error) throw new Error(`Its schedule cannot be used: ${error}`)
  return schedule
}

/** Every backup of it, the newest first, as backup.json lists them: the one inside a backup does not list that backup. */
function entriesOf(snapshots: Snapshot[]): BackupEntry[] {
  return withSizes(snapshots.map(s => ({ id: s.id, at: s.time, stoppedMs: null, ...(isSafety(s) ? { safetyUntil: new Date(Date.parse(s.time) + SAFETY_MS).toISOString() } : {}) })), snapshots)
}

function json(text: string | null): unknown {
  try { return JSON.parse(text ?? 'null') } catch { return null }
}

/** The keys given when it was made (POST /sandboxes checks them again); left: how many lines are not a key. */
function keysOf(text: string | null): { keys: string[]; left: number } {
  const lines = (text ?? '').split('\n').map(l => l.trim()).filter(Boolean)
  const keys = lines.flatMap(l => {
    const key = parsePublicKey(l)
    return 'error' in key ? [] : [key.comment ? `${key.line} ${key.comment}` : key.line]
  }).slice(0, 10)
  return { keys, left: lines.length - keys.length }
}

/** The app names granted to it (app-names.json, as appNames.ts reads it). One that clashes here stays, not active. */
function grantsOf(text: string | null): string[] {
  const names = (json(text) as { names?: unknown } | null)?.names
  return Array.isArray(names) ? [...new Set(names.filter((n): n is string => typeof n === 'string' && parseGrant(n) !== null))] : []
}

/** The template's generated values, by name: strings only; null when there is none or it is damaged. */
function extrasOf(text: string | null): Record<string, string> | null {
  const v = json(text)
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null
  return Object.values(v).every(x => typeof x === 'string') ? v as Record<string, string> : null
}

/** Whether its backups were on when that backup was made. */
const wasEnabled = (text: string | null) => (json(text) as { enabled?: unknown } | null)?.enabled === true

/** A new sandbox of its name, owner and settings, as POST /sandboxes makes it. */
async function make({ name, body }: Plan, d: ServerRestoreDeps, signal: AbortSignal): Promise<void> {
  const halfMade = `${name} may have been made all the same: if it is there, delete it before restoring it again`
  let created: Awaited<ReturnType<ServerRestoreDeps['create']>>
  try { created = await d.create(body, signal) } catch (err) {
    // Without a proof the web was not asked: nothing was made
    throw new Error(err instanceof NoProof ? textOf(err) : `${textOf(err)}. ${halfMade}`)
  }
  if (created.status < 300) return
  const error = typeof created.json.error === 'string' ? created.json.error : `${name} could not be made (${created.status})`
  // Below 500 it was refused; 503: no free ports or subnets, before anything was made
  throw new Error(created.status >= 500 && created.status !== 503 ? `${error}. ${halfMade}` : error)
}

/**
 * Loads the new sandbox. Held before anything else, and its backup.json written: from then on Purgatorium neither starts
 * it nor backs it up, and the upkeep keeps its backups. If this fails it stays held, as failed: its owner or the admin
 * restores it again in place, or deletes it.
 */
async function fill(plan: Plan, job: Job, d: ServerRestoreDeps, signal: AbortSignal, say: (line: string) => void): Promise<void> {
  const { name } = plan
  const stop = () => job.abort.abort(signal.reason)
  if (signal.aborted) stop()
  else signal.addEventListener('abort', stop, { once: true })
  try {
    try { holdSandbox(name, 'restore', false, { remade: true }) } catch (err) {
      throw new Error(`${textOf(err)}. ${name} was made, empty, and could not be held: delete it, then restore it again`)
    }
    try {
      writeBackupState(name, plan.state)
      const dir = sandboxDir(name)
      if (!dir) throw new Error(`Sandbox not found: ${name}`)
      for (const { file, text, mode } of plan.files) writeSandboxFileAtomic(dir, file, text, mode)
      if (plan.ports.length) writePorts(name, plan.ports, { dir, instance: rawNameOf(name)!, domain: appsDomain() })
      await matchSystemFolders(name, plan.snapshot, plan.volumes, d, job.abort.signal)
      const volumes = volumesToLoad(name, await orAbort(d.volumes(name), job.abort.signal, 0), plan)
      if (volumes.lacks.length) throw new Error(`This backup has volumes that a new sandbox does not have: ${volumes.lacks.join(', ')}`)
      say(`${name}: loading ${volumes.load.map(v => v.suffix).join(', ')}`)
      await load(name, plan.snapshot, volumes.load, job, d)
      releaseHold(name)
    } catch (err) {
      fail(name, err)
      throw new Error(`${textOf(err)}. ${name} is there, held, its data not loaded: restore it again on its Backups page (in place), or delete it and run this again`)
    }
    // Its compose file as its rules say (No gateway), and Envoy's file for its mode: as at a start of Purgatorium.
    // Whatever goes wrong there is logged and done again at the next start
    await (await import('../egress/migration')).migrateEgressOf(name)
      .catch(err => console.error(`[egress] ${name}: ${textOf(err)}`))
  } finally { signal.removeEventListener('abort', stop) }
}

/** Held, as failed, and its data may be emptied by another restore: there is nothing in it to keep. */
function fail(name: string, err: unknown): void {
  try {
    changeHold(name, 'restore', NOTHING_HELD)
    failHold(name, textOf(err).slice(0, 1000))
  } catch (e) { console.error(`[backup] ${name}: cannot note that its restore failed:`, textOf(e)) }
}

// ---- The old server is gone

/**
 * The admin confirms that the old server will never write to the repository again: the mark goes from these sandboxes
 * (their names or raw names), or from all that have it, and their backups are as they were on the old server.
 */
export function confirmOldServerGone(which: { names: string[] } | { all: true }): Outcome[] {
  const marked = () => listSandboxDirs().filter(({ name }) => { try { return !!backupState(name)?.foreign } catch { return false } }).map(e => e.name)
  const asked = 'all' in which ? marked() : which.names
  return asked.map(given => {
    const name = sandboxDir(given) ? given : sandboxName(given)
    try {
      const state = sandboxDir(name) ? backupState(name) : null
      if (!state) return { asked: given, ok: false, message: `There is no sandbox ${given} here with backups`, notes: [] }
      if (!state.foreign) return { asked: given, name, ok: true, message: 'Nothing to do: it was not brought back from the old server\'s backups while that one could still make them', notes: [] }
      const after = changeBackupState(name, state.backupId, ({ foreign, ...s }) => ({ ...s, enabled: foreign?.enabled === true, enabledAt: new Date().toISOString() }))
      return { asked: given, name, ok: true, message: after.enabled ? 'Its backups are on, as on the old server' : 'Its backups stay off, as on the old server; they can be turned on on its Backups page', notes: [] }
    } catch (err) { return { asked: given, name, ok: false, message: textOf(err), notes: [] } }
  })
}
