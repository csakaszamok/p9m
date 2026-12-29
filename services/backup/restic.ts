import fs from 'fs'
import { executorFile } from '../dataPaths'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { writeFileAtomic } from '../atomicWrite'
import { ownMountSource } from '../docker'
import { BACKUP_EXCLUDES, BACKUP_ID, BACKUP_TAG, DROP_DEVICES, REMOTE, REPOSITORY_FOLDER, RESTIC_WAIT, SNAPSHOT_ID, SSH_TARGET, SYS_ADMIN_PROFILE, VOLUME_SUFFIX, emptyScript, newMachineIdScript } from '../helperCommands'
import { sandboxDir, sandboxesDir } from '../sandboxPaths'
import { usesSystemVolume } from '../composeFiles'
import { assertNoDiskIn } from '../diskInFolder'
import { SYSTEM_FOLDER } from '../executor/systemBase'
import { stackOfFiles } from '../executor/ownFolders'
import { dockerode } from '../dockerClient'
import { sandboxesVolume, systemVolume } from '../dockerFilter/volumeNames'
import type { BackupConfig } from './config'

/**
 * Running restic, in a short-lived container of its own. Only this file knows its flags, and services/helperCommands.ts,
 * which holds what docker-filter lets it run: a command added or changed here goes there too. A backup holds /data: the
 * sandbox's volumes as /data/<suffix> (docker_data, sandbox_srv, …) and its directory as /data/_config. Its --host is
 * the sandbox's backup id, so restic compares it with the same sandbox's earlier one.
 */

export const RESTIC_IMAGE = 'ghcr.io/csakaszamok/restic:0.20.0@sha256:93999df80d4ac6cb148e82d2ef1fe6a81996f17ff535e772723538211b31555a'

/**
 * size: the data it holds, what a restore brings back; added: what it added to the repository, packed (restic deduplicates:
 * the rest was there already). Null when restic did not say: a backup made before restic 0.17 has no summary.
 */
export interface Snapshot { id: string; time: string; host: string; tags: string[]; size?: number | null; added?: number | null }

export class ResticError extends Error {
  constructor(readonly kind: 'password' | 'unreachable' | 'locked' | 'other', message: string) { super(message) }
}

export interface Restic {
  /** Reaches the repository; makes it the first time, never again. */
  ready(): Promise<void>
  /** volumes: their full names; tags: all of them. added: bytes added to the repository. An abort throws its reason. */
  backup(o: { sandbox: string; backupId: string; volumes: string[]; tags: string[]; signal?: AbortSignal }): Promise<{ id: string; added: number }>
  snapshots(o?: { backupId?: string; signal?: AbortSignal }): Promise<Snapshot[]>
  /**
   * Replaces what is in the volume. Nothing is touched if the backup has no such volume or cannot be reached.
   * another: it is a new sandbox's, not the backup's own: a machine gets a machine-id of its own.
   */
  restoreVolume(o: { snapshot: string; suffix: string; volume: string; another?: boolean; signal?: AbortSignal }): Promise<void>
  /** The volumes a backup has, by their suffix. */
  volumesIn(snapshot: string, signal?: AbortSignal): Promise<string[]>
  /** A file of the sandbox's directory (a relative path); null if it has none, or it is not a plain file of at most 1 MiB. */
  readConfig(snapshot: string, file: string, signal?: AbortSignal): Promise<string | null>
  forget(ids: string[], signal?: AbortSignal): Promise<void>
  /** Forgets a sandbox's older backups (p9m:backup), all but the newest n. */
  keepLast(backupId: string, n: number, signal?: AbortSignal): Promise<void>
  /** Frees space, and checks the repository and a part of its data. */
  upkeep(signal?: AbortSignal): Promise<void>
  /** What the repository takes in the storage, in bytes: all of its data, packed. It reads the whole index. */
  size(signal?: AbortSignal): Promise<number>
  /** Removes the containers an earlier Purgatorium left. It does not need the storage. */
  cleanUp(): Promise<void>
}

/** tooLong: stdout is only the beginning of what it printed. */
export interface ExecResult { code: number; stdout: string; stderr: string; tooLong?: boolean }
/** Runs `docker <args>`, with `env` on top of Purgatorium's environment; any exit code resolves. timeout: killed after that many ms */
export type Exec = (args: string[], env?: Record<string, string>, timeout?: number) => Promise<ExecResult>

const LABEL = 'p9m.helper=restic'
const CACHE = 'p9m-restic-cache'
const HOST_FOLDER = /^(?:local:)?(\/.*|[A-Za-z]:[\\/].*)$/
const SSH_DIR = '/app/backup/ssh'
// restic itself goes on trying for 15 minutes
const READY_TIMEOUT = 5 * 60_000
const FORGET_TIMEOUT = 30_000
const INFO_TIMEOUT = 30_000
const MAX_STDOUT = 16 * 1024 * 1024
const STOP = ['stop', '-t', '20']
const MAX_FILE = 1024 * 1024
// The overlay layers of a sandbox's Docker have trusted.* attributes, which only SYS_ADMIN reads and writes. The profile
// takes mount and namespaces from it; docker-filter lets no helper have the one without the other
const SYS_ADMIN = ['--cap-add', 'SYS_ADMIN', '--security-opt', `seccomp=${SYS_ADMIN_PROFILE}`]

const UNREACHABLE = /unable to open (config file|repository)|returned error, retrying|dial tcp|no such host|no route to host|connection (refused|reset|timed out)|i\/o timeout|TLS handshake|bind source path does not exist/i

/** Why data could not be loaded, from what the program that writes it said: it does not fit; null: something else.
 * clone-sandbox.mjs has the same. XFS says of a limit that the disk is full */
export const noRoom = (said: string): string | null =>
  /disk quota exceeded/i.test(said) ? "It does not fit into the sandbox's disk limit: the administrator can set a higher one"
    : /no space left on device/i.test(said) ? "It does not fit: the sandbox's disk limit is too low for it, or the server's disk is full. The administrator can tell" : null

const docker: Exec = (args, env, timeout) => new Promise((resolve, reject) => {
  const proc = spawn('docker', args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], ...(timeout ? { timeout, killSignal: 'SIGKILL' as const } : {}) })
  let stdout = '', stderr = '', tooLong = false
  // Some of it is up to a sandbox, e.g. how many files a folder has
  proc.stdout.setEncoding('utf8').on('data', d => {
    tooLong ||= stdout.length + d.length > MAX_STDOUT
    if (!tooLong) stdout += d
  })
  // Its end says why it failed; a line for every file of a running sandbox that went away is not kept
  proc.stderr.setEncoding('utf8').on('data', d => { stderr = (stderr + d).slice(-64 * 1024) })
  proc.on('error', reject)
  proc.on('close', code => resolve({ code: code ?? 1, stdout, stderr, tooLong }))
})

function json(text: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text)
    return typeof v === 'object' && v !== null ? v as Record<string, unknown> : null
  } catch { return null }
}

const jsonLines = (text: string) => text.split('\n').map(json).filter(v => v !== null)

/** A count of bytes restic gave, or null */
const bytes = (v: unknown): number | null => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null

/** The last of what restic said, whether as text or as JSON. */
function lastWords(stderr: string): string {
  return stderr.split('\n').map(line => {
    const said = json(line)
    const message = said?.message ?? (said?.error as { message?: unknown } | undefined)?.message
    return (typeof message === 'string' ? message : line).trim()
  }).filter(Boolean).slice(-5).join('\n')
}

// These reach a command line; docker-filter checks them there again (isHelperCommand)
function valid(what: string, value: string, shape: RegExp): string {
  if (!shape.test(value)) throw new ResticError('other', `Not a ${what}: ${JSON.stringify(value)}`)
  return value
}
const snapshotId = (id: string) => valid('backup', id, SNAPSHOT_ID)
const hostId = (id: string) => valid('backup id', id, BACKUP_ID)
const suffixId = (s: string) => valid('volume suffix', s, VOLUME_SUFFIX)
const tagOf = (tag: string) => valid('tag', tag, BACKUP_TAG)

/**
 * The repositories that were reached or made: one of these that is gone (a disk not mounted, an emptied bucket) is not
 * made anew. As SHA-256, since BACKUP_REPOSITORY may hold a password.
 */
const rememberedFile = () => process.env.BACKUP_REPOSITORIES_FILE ?? executorFile('backup-repositories.json')
const REMEMBERED = 'data/executor/backup-repositories.json' // as the admin sees it
const hashOf = (repository: string) => crypto.createHash('sha256').update(repository).digest('hex')

/** None without the file; throws when it cannot be read. */
function remembered(): string[] {
  let text: string
  try { text = fs.readFileSync(rememberedFile(), 'utf8') } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
  const list: unknown = json(text)
  if (!Array.isArray(list) || !list.every(h => typeof h === 'string')) throw new Error('it is damaged')
  return list
}

/** A damaged file is left as it is: what else it remembered would be lost. */
function remember(repository: string): void {
  try {
    const list = remembered(), hash = hashOf(repository)
    if (!list.includes(hash)) writeFileAtomic(rememberedFile(), JSON.stringify([...list, hash], null, 2))
  } catch (err) {
    console.warn(`[backup] cannot note in ${REMEMBERED} that the backup repository is there:`, err instanceof Error ? err.message : err)
  }
}

/** Before a repository that is not there is made: ResticError if it was there before, or may have been. */
function assertNew(repository: string): void {
  let before = 'was there before'
  try { if (!remembered().includes(hashOf(repository))) return } catch { before = `may have been there before (${REMEMBERED} cannot be read)` }
  throw new ResticError('other', `The backup storage ${before} and is empty or missing now (a disk that is not mounted, an emptied bucket?). To start a new one on purpose, delete ${REMEMBERED}`)
}

/** The containers this Purgatorium is running, which are not left over */
const live = new Set<string>()
// Shared by all: two at once could each make the repository
let readying: Promise<void> | undefined

export function restic(cfg: BackupConfig, exec: Exec = docker): Restic {
  const secrets = [cfg.password, ...Object.values(cfg.env)].filter(Boolean)
    .flatMap(s => [s, encodeURIComponent(s), JSON.stringify(s).slice(1, -1)]).sort((a, b) => b.length - a.length)
  const scrub = (s: string) => secrets.reduce((t, secret) => t.replaceAll(secret, '***'), s).replace(/(:\/\/[^/\s:@]*:)[^@\s]+@/g, '$1***@')

  function failure({ code, stderr }: ExecResult): ResticError {
    const said = scrub(lastWords(stderr)).slice(-500) || `it ended with ${code}`
    if (code === 10) return new ResticError('other', 'There is no backup repository at BACKUP_REPOSITORY')
    if (code === 11) return new ResticError('locked', `The backup repository is in use: ${said}`)
    if (code === 12) return new ResticError('password', 'BACKUP_PASSWORD does not open the backup repository: it must be the one the repository was made with')
    if (UNREACHABLE.test(stderr)) return new ResticError('unreachable', `The backup storage cannot be reached: ${said}`)
    return new ResticError('other', `restic: ${said}`)
  }

  function checked(r: ExecResult, signal?: AbortSignal): ExecResult {
    if (r.code === 0) return r
    signal?.throwIfAborted()
    throw failure(r)
  }

  /** What a successful one printed. */
  function printed(r: ExecResult, signal?: AbortSignal): string {
    if (checked(r, signal).tooLong) throw new ResticError('other', 'restic printed too much to read')
    return r.stdout
  }

  /** `docker run` of restic's image. An abort stops the container: killing the docker command would not. */
  async function container(args: string[], env?: Record<string, string>, signal?: AbortSignal): Promise<ExecResult> {
    signal?.throwIfAborted()
    const name = `p9m-restic-${crypto.randomBytes(6).toString('hex')}`
    const stop = async () => {
      // Again until it has ended: the first may come before it has started
      while (live.has(name)) {
        await exec([...STOP, name]).catch(() => {})
        if (live.has(name)) await delay(500)
      }
    }
    live.add(name)
    signal?.addEventListener('abort', stop, { once: true })
    try {
      // No log: restic's output can be a file of the sandbox (readConfig)
      return await exec(['run', '--rm', '--name', name, '--label', LABEL, '--log-driver', 'none', ...args], env)
    } finally {
      live.delete(name)
      signal?.removeEventListener('abort', stop)
    }
  }

  /** Any exit code resolves. `args`: for docker, e.g. the volumes. */
  async function runOnce(command: string[], args: string[] = [], signal?: AbortSignal): Promise<ExecResult> {
    const folder = HOST_FOLDER.exec(cfg.repository)?.[1]
    if (!folder && !REMOTE.test(cfg.repository)) {
      throw new ResticError('other', 'BACKUP_REPOSITORY is not s3:…, sftp:…, another of restic\'s storages, or the full path of a folder on the host')
    }
    const mounts = ['-v', `${CACHE}:/cache`]
    // --mount, not -v: a missing folder is an error, instead of an empty one
    if (folder) mounts.push('--mount', `type=bind,src=${folder},dst=${REPOSITORY_FOLDER}`, '--network', 'none')
    if (cfg.repository.startsWith('sftp:') && fs.existsSync(SSH_DIR)) {
      const host = await ownMountSource('/app/backup')
      if (!host) throw new ResticError('other', 'Purgatorium cannot tell where ./backup is on the host (it could not inspect its own container)')
      mounts.push('--mount', `type=bind,src=${host}/ssh,dst=${SSH_TARGET},readonly`)
    }
    const env = { ...cfg.env, RESTIC_PASSWORD: cfg.password, RESTIC_REPOSITORY: folder ? REPOSITORY_FOLDER : cfg.repository, RESTIC_CACHE_DIR: '/cache' }
    return container([...Object.keys(env).flatMap(name => ['-e', name]), ...mounts, ...args, RESTIC_IMAGE, ...command], env, signal)
  }

  /**
   * The same, for a repository that may be locked: first without the locks a crash left (they stay until `unlock`,
   * which leaves those in use alone), then waiting for the others.
   */
  async function run(command: string[], args: string[] = [], signal?: AbortSignal): Promise<ExecResult> {
    const r = await runOnce(command, args, signal)
    if (r.code !== 11 || signal?.aborted) return r
    await runOnce(['unlock'], [], signal)
    if (signal?.aborted) return r
    return runOnce([command[0], ...RESTIC_WAIT, ...command.slice(1)], args, signal)
  }

  /** A shell script over volumes: without the credentials or a network, since their data is untrusted. */
  const shell = (script: string, mounts: string[], signal?: AbortSignal) =>
    container(['--network', 'none', ...mounts, '--entrypoint', 'sh', RESTIC_IMAGE, '-ec', script], undefined, signal)

  /**
   * Docker makes a volume it is told to mount and cannot find: an empty one would be backed up, or left over. Returns
   * the overlay volumes among them (a sysbox-vm sandbox's system folders, services/executor/systemBase.ts).
   */
  async function volumesExist(volumes: string[]): Promise<Set<string>> {
    const r = await exec(['volume', 'inspect', ...volumes])
    if (r.code !== 0) throw new ResticError('other', `A volume is missing: ${lastWords(r.stderr)}`)
    // All of them, each by its name: one taken for a plain volume would be mounted whole (the base too), not its upper
    const list: unknown = (() => { try { return JSON.parse(r.stdout) } catch { return null } })()
    const names = Array.isArray(list) ? list.map(v => typeof v?.Name === 'string' ? v.Name as string : '') : []
    if (names.length !== volumes.length || volumes.some(v => !names.includes(v))) throw new ResticError('other', 'Docker did not tell what the volumes are')
    return new Set((list as { Name: string; Options?: Record<string, string> | null }[]).filter(v => v.Options?.type === 'overlay').map(v => v.Name))
  }

  /**
   * How a volume is mounted at /data/<suffix>: by its name, or for an overlay its upper folder in the sandbox's own volume
   * (the sandbox's own changes, with the overlay's whiteouts, attributes and owners), never the whole folder over the
   * shared base. Of a sandbox made before 0.26 that could not be moved: the one in its directory, only to read. Not from the volume's options: from where the sandbox's directory is.
   */
  async function mountOf(sandbox: string, volume: string, suffix: string, overlay: boolean, readOnly: boolean): Promise<string[]> {
    if (!overlay) return ['-v', `${volume}:/data/${suffix}${readOnly ? ':ro' : ''}`]
    const dir = sandboxDir(sandbox)
    const folder = /^system_([a-z]{1,16})$/.exec(suffix)?.[1]
    if (!dir || !folder) throw new ResticError('other', `Not a system folder of ${sandbox}: ${volume}`)
    // Only the folder itself of the sandbox's volume, a subpath: its work folder is the kernel's
    if (usesSystemVolume(dir)) return ['--mount', `type=volume,src=${systemVolume(sandbox)},dst=/data/${suffix}${readOnly ? ',readonly' : ''},volume-nocopy,volume-subpath=${folder}/upper`]
    if (!readOnly) throw new ResticError('other', `${sandbox} still has its system folders as before 0.26: its data cannot be loaded into it. Restart it, or see in the log of p9m-executor why it was not moved`)
    return ['--mount', `type=volume,src=${sandboxesVolume(await stackOfFiles())},dst=/data/${suffix},readonly,volume-nocopy,volume-subpath=${dir.slice(sandboxesDir().length + 1)}/${SYSTEM_FOLDER}/${folder}/upper`]
  }

  /** What a backup has at this path: a folder comes with what is in it. */
  async function list(snapshot: string, path: string, signal?: AbortSignal): Promise<Record<string, unknown>[]> {
    return jsonLines(printed(await run(['ls', '--json', snapshot, path], [], signal), signal))
  }

  /** Docker itself refuses to run a container with a profile where it has no seccomp: said here, before a sandbox is stopped. */
  async function seccompThere(): Promise<void> {
    let timer: NodeJS.Timeout | undefined
    // Not left to the kill alone: every later backup waits for this one too (readying)
    const late = new Promise<ExecResult>(resolve => {
      timer = setTimeout(() => resolve({ code: 1, stdout: '', stderr: `it did not answer in ${INFO_TIMEOUT / 1000} s` }), INFO_TIMEOUT)
    })
    const r = await Promise.race([exec(['info', '--format', '{{json .SecurityOptions}}'], undefined, INFO_TIMEOUT), late]).finally(() => clearTimeout(timer))
    let options: unknown
    try { options = JSON.parse(r.stdout) } catch { /* it did not say */ }
    // null: none at all
    if (r.code !== 0 || (options !== null && !Array.isArray(options))) throw new ResticError('other', `Docker did not say whether it has seccomp: ${lastWords(r.stderr) || `it ended with ${r.code}`}`)
    // "name=seccomp,profile=...": the daemon's own default, "unconfined" on Docker Desktop. Ours is used whatever it is
    if (!(options ?? []).some(o => /^name=seccomp(,|$)/.test(String(o)))) {
      throw new ResticError('other', "This host's Docker has no seccomp: a backup would run with rights Purgatorium does not give it. Backups stay off (docs: Security)")
    }
  }

  async function reach(): Promise<void> {
    await seccompThere()
    const signal = AbortSignal.timeout(READY_TIMEOUT)
    // Not --no-lock: a repository that is locked or cannot be written must show before a sandbox is stopped
    const r = await run(['cat', 'config'], [], signal)
    if (r.code === 10) {
      assertNew(cfg.repository)
      checked(await runOnce(['init']))
    } else if (r.code !== 0 && r.code !== 11 && signal.aborted) {
      throw new ResticError('unreachable', `The backup storage did not answer: ${scrub(lastWords(r.stderr)).slice(-500)}`)
    } else checked(r)
    remember(cfg.repository)
  }

  /** The containers left over, by name; `running`: only those still running. */
  async function leftovers(running = false): Promise<string[]> {
    const { stdout } = checked(await exec(['ps', ...(running ? [] : ['-a']), '--filter', `label=${LABEL}`, '--format', '{{.Names}}']))
    return stdout.split('\n').map(l => l.trim()).filter(n => n && !live.has(n))
  }

  return {
    ready: () => readying ??= reach().finally(() => { readying = undefined }),

    async backup({ sandbox, backupId, volumes, tags, signal }) {
      signal?.throwIfAborted()
      const dir = sandboxDir(sandbox)
      if (!dir) throw new ResticError('other', `Sandbox not found: ${sandbox}`)
      // Its files would be missing from the backup, and nobody told
      try { assertNoDiskIn(dir) } catch (err) { throw new ResticError('other', (err as Error).message) }
      if (!volumes.length) throw new ResticError('other', `${sandbox} has no volumes`)
      for (const v of volumes) if (!v.startsWith(`${sandbox}_`)) throw new ResticError('other', `Not a volume of ${sandbox}: ${v}`)
      // The upper folders are backed up as their volumes: not a second time with the directory
      const command = ['backup', '--json', '--quiet', '--host', hostId(backupId), ...tags.flatMap(t => ['--tag', tagOf(t)]),
        ...BACKUP_EXCLUDES.flatMap(e => ['--exclude', e]), '/data']
      const overlays = await volumesExist(volumes)
      const mounts: string[] = []
      for (const v of volumes) mounts.push(...await mountOf(sandbox, v, suffixId(v.slice(sandbox.length + 1)), overlays.has(v), true))
      // By the folder, not by how the sandbox's own containers mount it: also for one made before 0.26. The place is the
      // one 0.25 used, so its backups restore and restic knows the files again
      const files = sandboxesVolume(await stackOfFiles())
      // With docker-filter's rules off `docker run` would make a missing one itself, empty
      await dockerode().getVolume(files).inspect().catch(() => {})
      const config = `type=volume,src=${files},dst=/data/_config,readonly,volume-nocopy,volume-subpath=${dir.slice(sandboxesDir().length + 1)}`
      const r = await run(command, [...SYS_ADMIN, ...mounts, '--mount', config], signal)
      const summary = jsonLines(r.stdout).find(l => l.message_type === 'summary')
      const id = typeof summary?.snapshot_id === 'string' ? summary.snapshot_id : null
      // 3: some files could not be read. Those of a running sandbox come and go
      if (id && (r.code === 0 || (r.code === 3 && tags.includes('p9m:ahead')))) return { id, added: Number(summary!.data_added_packed) || 0 }
      // An incomplete one would count among the backups kept. Not for long: the sandbox is stopped
      if (id) {
        // Not AbortSignal.timeout: in AbortSignal.any it can be garbage collected, and then never fires (Node 22)
        const limit = new AbortController()
        const timer = setTimeout(() => limit.abort(), FORGET_TIMEOUT)
        await runOnce(['forget', id], [], signal ? AbortSignal.any([signal, limit.signal]) : limit.signal).catch(() => {})
        clearTimeout(timer)
      }
      checked(r, signal)
      throw new ResticError('other', 'restic did not say which backup it made')
    },

    async snapshots(o = {}) {
      const stdout = printed(await run(['snapshots', '--json', ...(o.backupId === undefined ? [] : ['--host', hostId(o.backupId)])], [], o.signal), o.signal)
      const list: unknown = json(stdout)
      if (!Array.isArray(list)) throw new ResticError('other', "restic's list of backups could not be read")
      return list.map(s => ({ id: s.id, time: s.time, host: s.hostname, tags: s.tags ?? [], size: bytes(s.summary?.total_bytes_processed), added: bytes(s.summary?.data_added_packed) }))
    },

    async restoreVolume({ snapshot, suffix, volume, another, signal }) {
      const path = `/data/${suffixId(suffix)}`
      snapshotId(snapshot)
      const overlay = (await volumesExist([volume])).has(volume)
      // /data, not the volume's own folder: what is listed there is up to the sandbox
      if (!(await list(snapshot, '/data', signal)).some(n => n.path === path)) throw new ResticError('other', `This backup has no ${suffix}`)
      // An overlay's upper folder: loaded while its volume is not mounted (load takes the containers down first)
      if (overlay && !volume.endsWith(`_${suffix}`)) throw new ResticError('other', `Not the volume of ${suffix}: ${volume}`)
      const sandbox = overlay ? volume.slice(0, -suffix.length - 1) : ''
      const mount = await mountOf(sandbox, volume, suffix, overlay, false)
      checked(await shell(emptyScript(suffix), mount, signal), signal)
      const loaded = await run(['restore', snapshot, '--target', '/', '--include', path], [...SYS_ADMIN, ...mount], signal)
      // Also after a failed or aborted one
      const cleaned = await shell(DROP_DEVICES, mount)
      const full = loaded.code === 0 ? null : noRoom(loaded.stderr)
      if (full && !signal?.aborted) throw new ResticError('other', full)
      checked(loaded, signal)
      checked(cleaned)
      const machineId = another ? newMachineIdScript(suffix, `/data/${suffix}`) : null
      if (machineId) checked(await shell(machineId, mount, signal), signal)
    },

    async volumesIn(snapshot, signal) {
      const folders = (await list(snapshotId(snapshot), '/data', signal)).filter(n => n.type === 'dir').map(n => /^\/data\/([^/]+)$/.exec(String(n.path))?.[1])
      return folders.filter((f): f is string => f !== undefined && f !== '_config')
    },

    async readConfig(snapshot, file, signal) {
      snapshotId(snapshot)
      if (!file || file.startsWith('/') || file.split('/').includes('..')) throw new ResticError('other', `Not a file of the sandbox's directory: ${file}`)
      const path = `/data/_config/${file}`
      const node = (await list(snapshot, path, signal)).find(n => n.path === path)
      if (node?.type !== 'file' || Number(node.size ?? 0) > MAX_FILE) return null
      return printed(await run(['dump', snapshot, path], [], signal), signal)
    },

    async forget(ids, signal) {
      if (ids.length) checked(await run(['forget', ...ids.map(snapshotId)], [], signal), signal)
    },

    async keepLast(backupId, n, signal) {
      if (!(Number.isInteger(n) && n > 0)) throw new ResticError('other', `Not a number of backups to keep: ${n}`)
      checked(await run(['forget', '--host', hostId(backupId), '--tag', 'p9m:backup', '--group-by', 'host', '--keep-last', String(n)], [], signal), signal)
    },

    async upkeep(signal) {
      checked(await run(['prune'], [], signal), signal)
      checked(await run(['check', '--read-data-subset=5%'], [], signal), signal)
    },

    async size(signal) {
      const size = bytes(json(printed(await run(['stats', '--mode', 'raw-data', '--json'], [], signal), signal))?.total_size)
      if (size === null) throw new ResticError('other', "restic's size of the backup storage could not be read")
      return size
    },

    async cleanUp() {
      const names = await leftovers()
      if (names.length) {
        // Stopped first: restic then removes its own lock. --rm may be quicker than rm
        await exec([...STOP, ...names])
        await exec(['rm', '-f', ...names])
        const running = await leftovers(true)
        if (running.length) throw new ResticError('other', `Leftover backup containers could not be stopped: ${running.join(', ')}`)
      }
    },
  }
}
