import fs from 'node:fs'
import { writeFileDurable } from '../atomicWrite'

/**
 * A hard disk limit for each sandbox: all it keeps on the server has one project number of the file system, and the
 * kernel holds that number to a limit. Which sandbox has which number, and that everything of it has it, is said here;
 * tool.c does it.
 *
 * Only new sandboxes: one that has data already is not in the list, and stays as it was (`limited: false`).
 */

/** Numbers from here on are Purgatorium's: an admin's own, given by hand, are small ones */
export const FIRST_NUMBER = 1_000_000
/** The inodes of an ext4 can run out too, for everybody: one file for each of these many bytes of the limit */
export const BYTES_PER_FILE = 8192
/**
 * A sandbox writes files of its own when it starts. One that is full gets this much more for that long, or it would not
 * start, and nobody could remove anything in it. most: never further above its limit, however often it is started
 */
export const START = { room: 100 * 1024 ** 2, ms: 2 * 60_000, most: 1024 ** 3 }

/** Where the server's folders are for this process */
export interface Places { docker: string; containerd: string; sandboxes: string }
/** Runs tool.c: what it wrote; throws with what it complained of */
export type Tool = (args: string[]) => Promise<string>

export interface Entry { id: number; /** bytes; null: the default, SANDBOX_DISK as it is now */ limit: number | null; /** those whose own files have the number */ containers: string[] }
/** The list, as docker-filter reads it too. hard: whether limits hold where Docker keeps its volumes; why: if not, why not */
export interface Listed { hard: boolean; why: string | null; sandboxes: Record<string, Entry> }

/** Said to whoever asked, as it is */
export class QuotaError extends Error {}

const SANDBOX = /^[a-z0-9][a-z0-9_-]{0,70}$/
const VOLUME = /^[A-Za-z0-9][\w.-]{0,200}$/
const CONTAINER = /^[0-9a-f]{64}$/
/** <owner>/<name>, neither of them a step up */
const FOLDER = /^(?!\.{1,2}\/)[^/\\\x00-\x1f\x7f]+\/[\w-]+$/
export const MARK = /^\.p9m-quota-[0-9a-f]{32}$/

export interface DiskQuotaApi {
  /** Before the first volume of a sandbox is made: it gets its number and its limit. fresh: it has no volume yet */
  sandbox(a: { sandbox: string; fresh: boolean }): Promise<{ limited: boolean }>
  /** A volume of it was made, nothing is in it yet */
  volume(a: { sandbox: string; volume: string }): Promise<{ limited: boolean }>
  /** Before a container of it first starts. folder: <owner>/<name>; mark: a file of that name is in the container's /; volumes: the sandbox's that it has */
  container(a: { sandbox: string; container: string; folder: string; mark: string; limit: number | null; volumes: string[] }): Promise<{ limited: boolean }>
  /** Before each of its later starts: room for it, if it is full */
  start(a: { sandbox: string }): Promise<{ limited: boolean }>
}
export const OPS = ['sandbox', 'volume', 'container', 'start'] as const

export function readList(file: string): Listed | null {
  let text: string
  try { text = fs.readFileSync(file, 'utf8') } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
  return JSON.parse(text) as Listed
}

export function createDiskQuota(o: { places: Places; file: string; tool: Tool; defaultLimit: number; log: (line: string) => void; startMs?: number }) {
  const { places, tool, log } = o
  const list: Listed = readList(o.file) ?? { hard: false, why: null, sandboxes: {} }
  const save = () => writeFileDurable(o.file, JSON.stringify(list, null, 1), 0o644)
  const bytesOf = (e: Entry) => e.limit ?? o.defaultLimit
  const asLimit = (e: Entry, bytes = bytesOf(e), files = bytesOf(e) / BYTES_PER_FILE) => `${e.id}:${Math.ceil(bytes / 1024)}:${Math.ceil(files)}`

  /** The disk of a folder, whether limits hold there, and the folder's number; null: there is no such folder */
  async function stateOf(folder: string): Promise<{ disk: string; on: boolean; number: number } | null> {
    if (!fs.existsSync(folder)) return null
    const [, disk, on, number] = /^(\S+) (on|off) (\d+)$/m.exec(await tool(['state', folder])) ?? []
    if (!disk) throw new Error(`no state of ${folder}`)
    return { disk, on: on === 'on', number: Number(number) }
  }

  /** One folder for each disk where limits hold: a number has a limit of its own on each */
  async function disks(): Promise<string[]> {
    const found = new Map<string, string>()
    for (const folder of [`${places.docker}/volumes`, places.containerd, places.sandboxes]) {
      const s = await stateOf(folder)
      if (s?.on && !found.has(s.disk)) found.set(s.disk, folder)
    }
    return [...found.values()]
  }

  async function look(): Promise<void> {
    const s = await stateOf(`${places.docker}/volumes`)
    const why = !s ? "Docker's folder is not there: DOCKER_ROOT in .env has to be what docker info calls Docker Root Dir" : s.on ? null : "the disk with Docker's data has no project quotas"
    if (list.hard === (why === null) && list.why === why) return
    Object.assign(list, { hard: why === null, why })
    save()
  }

  /** The tool on each disk, for all of these: what it wrote */
  async function forAll(what: 'use' | 'limit', of: string[]): Promise<string> {
    let said = ''
    for (const disk of await disks()) for (let i = 0; i < of.length; i += 500) said += await tool([what, disk, ...of.slice(i, i + 500)])
    return said
  }
  const setLimits = (entries: Entry[]) => forAll('limit', entries.map(e => asLimit(e)))

  const roomUntil = new Map<string, number>()
  /** START, for those of these that are full */
  async function roomToStart(sandboxes: string[]): Promise<void> {
    const byId = new Map(sandboxes.map(s => [list.sandboxes[s].id, s])), full = new Map<string, string>()
    for (const [, id, used, files] of (await forAll('use', [...byId.keys()].map(String))).matchAll(/^(\d+) (\d+) (\d+)$/gm)) {
      const sandbox = byId.get(Number(id))!, e = list.sandboxes[sandbox], bytes = bytesOf(e)
      const more = (limit: number, use: number, per: number) => Math.max(limit, Math.min(use + START.room / per, limit + START.most / per))
      const to = asLimit(e, more(bytes, Number(used), 1), more(bytes / BYTES_PER_FILE, Number(files), BYTES_PER_FILE))
      if (to !== asLimit(e)) full.set(sandbox, to)
    }
    if (!full.size) return
    await forAll('limit', [...full.values()])
    log(`full, with a little more room for a start: ${[...full.keys()].join(', ')}`)
    const ms = o.startMs ?? START.ms, until = Date.now() + ms
    for (const s of full.keys()) roomUntil.set(s, until)
    setTimeout(() => {
      // Not one that was started again meanwhile
      const over = [...full.keys()].filter(s => roomUntil.get(s) === until && roomUntil.delete(s))
      void inTurn(() => setLimits(over.flatMap(s => list.sandboxes[s] ?? []))).catch((err: unknown) => log(`limits after a start: ${err instanceof Error ? err.message : String(err)}`))
    }, ms).unref()
  }

  /** Puts all of the folders under the number, those on a disk without limits left out */
  async function number(e: Entry, folders: string[]): Promise<void> {
    const on: string[] = []
    for (const folder of folders) {
      const s = await stateOf(folder)
      if (!s) throw new QuotaError(`${folder.slice(folder.lastIndexOf('/', folder.lastIndexOf('/') - 1) + 1)} is not where it should be on the server`)
      if (s.on) on.push(folder)
    }
    if (on.length) await tool(['number', String(e.id), ...on])
  }

  async function newNumber(): Promise<number> {
    const used = new Set(Object.values(list.sandboxes).map(e => e.id))
    // Also those only the disk knows of: a list that was lost
    for (const disk of await disks()) for (const n of (await tool(['taken', disk, String(FIRST_NUMBER)])).split('\n')) used.add(Number(n))
    return Math.max(FIRST_NUMBER - 1, ...used) + 1
  }

  async function layer(mark: string): Promise<string[]> {
    const snapshots = 'io.containerd.snapshotter.v1.overlayfs/snapshots'
    // Docker's two ways to keep a container's files, and containerd as a program of its own or started by Docker
    for (const [folder, sub] of [[`${places.docker}/overlay2`, 'diff'], [`${places.containerd}/${snapshots}`, 'fs'], [`${places.docker}/containerd/daemon/${snapshots}`, 'fs']]) {
      const found = (await tool(['find', mark, folder, sub])).split('\n').filter(Boolean)
      if (found.length > 1) throw new QuotaError("a container's files were found twice")
      if (found.length) {
        fs.rmSync(`${found[0]}/${mark}`)
        return [found[0], `${found[0].slice(0, -sub.length)}work`]
      }
    }
    throw new QuotaError("a container's files were not found: Docker keeps them in a way Purgatorium does not know")
  }

  function volumeOf(sandbox: string, volume: string): string {
    if (!volume.startsWith(`${sandbox}_`)) throw new QuotaError("this volume is not that sandbox's")
    return `${places.docker}/volumes/${volume}/_data`
  }

  const api: DiskQuotaApi = {
    async sandbox({ sandbox, fresh }) {
      await look()
      if (list.sandboxes[sandbox]) return { limited: true }
      if (!list.hard || !fresh) return { limited: false }
      const e: Entry = { id: await newNumber(), limit: null, containers: [] }
      // The limit first: nothing has the number yet
      await setLimits([e])
      list.sandboxes[sandbox] = e
      save()
      return { limited: true }
    },
    async volume({ sandbox, volume }) {
      const e = list.sandboxes[sandbox]
      if (!e) return { limited: false }
      await number(e, [volumeOf(sandbox, volume)])
      return { limited: true }
    },
    async container({ sandbox, container, folder, mark, limit, volumes }) {
      const e = list.sandboxes[sandbox], data = volumes.map(v => volumeOf(sandbox, v))
      if (!e) return { limited: false }
      if (e.limit !== limit) {
        await setLimits([{ ...e, limit }])
        e.limit = limit
        save()
      }
      const keys = `${places.sandboxes}/${folder}/ssh-host-keys`
      // Not existsSync, which takes a link that leads nowhere here for nothing
      if (fs.lstatSync(keys, { throwIfNoEntry: false })) data.push(keys)
      const folders = [`${places.docker}/containers/${container}`, ...await layer(mark)]
      // What is in one that has its number has it too. It is not gone through again: its owner can fill it with a million
      // files, and every other sandbox would wait
      for (const f of data) if ((await stateOf(f))?.number !== e.id) folders.push(f)
      await number(e, folders)
      e.containers = [...e.containers.filter(c => c !== container && fs.existsSync(`${places.docker}/containers/${c}`)), container]
      save()
      await roomToStart([sandbox])
      return { limited: true }
    },
    async start({ sandbox }) {
      if (!list.sandboxes[sandbox]) return { limited: false }
      await roomToStart([sandbox])
      return { limited: true }
    },
  }

  // One after the other: each reads the list, waits for the disk, and writes the list
  let last: Promise<unknown> = Promise.resolve()
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const now = last.then(work)
    last = now.catch(() => {})
    return now
  }

  return {
    list: () => list,
    /** Limits are lost when a disk's quotas were off and on again (numbers are not): all of them are set anew */
    start: () => inTurn(async () => {
      await look()
      const all = Object.values(list.sandboxes)
      if (list.hard) {
        await setLimits(all)
        // After a restart of the server, Docker starts them itself, and asks nobody
        await roomToStart(Object.keys(list.sandboxes))
      }
      // docker-filter reads it, and knows from it that this service was here
      save()
      log(list.hard ? `limits hold: ${all.length} sandbox${all.length === 1 ? '' : 'es'}` : `no hard disk limits: ${list.why}`)
    }),
    /** What came over the socket, looked at whole */
    call: (op: string, a: Record<string, unknown>): Promise<unknown> => {
      const good = (key: string, form: RegExp) => { if (typeof a[key] !== 'string' || !form.test(a[key])) throw new QuotaError(`not a ${key}`); return a[key] }
      return inTurn(async () => {
        const sandbox = good('sandbox', SANDBOX)
        if (op === 'sandbox') return api.sandbox({ sandbox, fresh: a.fresh === true })
        if (op === 'volume') return api.volume({ sandbox, volume: good('volume', VOLUME) })
        if (op === 'start') return api.start({ sandbox })
        if (op !== 'container') throw new QuotaError('no such call')
        const limit = a.limit ?? null
        if (limit !== null && !(Number.isSafeInteger(limit) && Number(limit) > 0)) throw new QuotaError('not a limit')
        const volumes = a.volumes ?? []
        if (!Array.isArray(volumes) || volumes.length > 100 || !volumes.every(v => typeof v === 'string' && VOLUME.test(v))) throw new QuotaError('not volumes')
        return api.container({ sandbox, container: good('container', CONTAINER), folder: good('folder', FOLDER), mark: good('mark', MARK), limit: limit as number | null, volumes })
      })
    },
  }
}
export type DiskQuota = ReturnType<typeof createDiskQuota>
