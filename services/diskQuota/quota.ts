import fs from 'node:fs'
import { writeFileDurable } from '../atomicWrite'

/**
 * A hard disk limit for each sandbox: all it keeps on the server has one project number of the file system, and the
 * kernel holds that number to a limit. Which sandbox has which number, and that everything of it has it, is said here;
 * tool.c does it.
 *
 * One that was made before there were limits is not in the list until its next start: it gets its number then, while
 * nothing of it runs, and as much room above what it uses as it needs to go on.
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
/** What one that uses more than its limit gets on top of what it uses, for as long as it does */
export const ROOM = 1024 ** 3

/** Where the server's folders are for this process */
export interface Places { docker: string; containerd: string; sandboxes: string }
/** Runs tool.c: what it wrote; throws with what it complained of. takesLong: it may, for as long as it needs */
export type Tool = (args: string[], takesLong?: boolean) => Promise<string>

export interface Room { bytes: number; files: number }
export interface Entry {
  id: number
  /** bytes; null: the default, SANDBOX_DISK as it is now */
  limit: number | null
  /** What it is held to: its limit, or more while it uses more than that */
  held: Room | null
  /** those whose own files have the number */
  containers: string[]
  /**
   * One from before the limits, whose files were not all numbered yet: gone through again at its next start. With held
   * some of them could not be; without it that did not come to its end
   */
  unfinished?: true
}
/** The list, as docker-filter reads it too. hard: whether limits hold where Docker keeps its volumes; why: if not, why not */
export interface Listed { hard: boolean; why: string | null; sandboxes: Record<string, Entry> }

/** What one uses, as the kernel counts it, and what it is held to: Entry's */
export interface Use extends Pick<Entry, 'limit' | 'held' | 'unfinished'> { used: Room }
export interface Uses extends Omit<Listed, 'sandboxes'> { sandboxes: Record<string, Use> }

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
  /**
   * Before a container of it first starts. folder: <owner>/<name>; mark: a file of that name is in the container's /;
   * volumes: the sandbox's; stopped: no container of it runs, so one from before the limits can get its number
   */
  container(a: { sandbox: string; container: string; folder: string; mark: string; limit: number | null; volumes: string[]; stopped: boolean }): Promise<{ limited: boolean }>
  /** Before each of its later starts: room for it, if it is full */
  start(a: { sandbox: string }): Promise<{ limited: boolean }>
  /** The admin's limit for it, at once, whether it runs or not. False: it has none yet, and gets it with its number */
  limit(a: { sandbox: string; limit: number | null }): Promise<{ limited: boolean }>
  /** What each of the list uses now */
  uses(): Promise<Uses>
  /** Its last volume was removed: its number is free */
  gone(a: { sandbox: string }): Promise<{ freed: boolean }>
}

/** Work of the same name one after the other, in the order it came */
export function inTurn() {
  const last = new Map<string, Promise<unknown>>()
  return <T>(name: string, work: () => Promise<T>): Promise<T> => {
    const now = (last.get(name) ?? Promise.resolve()).then(work), over = now.catch(() => {})
    last.set(name, over)
    void over.then(() => { if (last.get(name) === over) last.delete(name) })
    return now
  }
}

export function readList(file: string): Listed | null {
  let text: string
  try { text = fs.readFileSync(file, 'utf8') } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
  return JSON.parse(text) as Listed
}

interface State { disk: string; on: boolean; number: number }

export function createDiskQuota(o: { places: Places; file: string; tool: Tool; defaultLimit: number; log: (line: string) => void; startMs?: number }) {
  const { places, tool, log } = o
  const list: Listed = readList(o.file) ?? { hard: false, why: null, sandboxes: {} }
  const save = () => writeFileDurable(o.file, JSON.stringify(list, null, 1), 0o644)
  const roomOf = (limit: number | null): Room => { const bytes = limit ?? o.defaultLimit; return { bytes, files: Math.ceil(bytes / BYTES_PER_FILE) } }

  /** Of each folder its disk, whether limits hold there, and its number; null: there is no such folder. One run of the tool for all: a start may wait for it */
  async function statesOf(folders: string[]): Promise<(State | null)[]> {
    const there = folders.map(f => fs.existsSync(f)), asked = folders.filter((_, i) => there[i])
    const lines = asked.length ? (await tool(['state', ...asked])).split('\n').filter(Boolean) : []
    if (lines.length !== asked.length) throw new Error(`${lines.length} states of ${asked.length} folders`)
    const states = lines.map((line, i): State => {
      const [, disk, on, number] = /^(\S+) (on|off) (\d+)$/.exec(line) ?? []
      if (!disk) throw new Error(`no state of ${asked[i]}`)
      return { disk, on: on === 'on', number: Number(number) }
    })
    return there.map(is => (is ? states.shift()! : null))
  }

  /** One folder for each disk where limits hold: a number has a limit of its own on each */
  async function disks(): Promise<string[]> {
    const found = new Map<string, string>(), folders = [`${places.docker}/volumes`, places.containerd, places.sandboxes]
    for (const [i, s] of (await statesOf(folders)).entries()) if (s?.on && !found.has(s.disk)) found.set(s.disk, folders[i])
    return [...found.values()]
  }

  async function look(): Promise<void> {
    const [s] = await statesOf([`${places.docker}/volumes`])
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
  const asLimit = (e: Entry, { bytes, files } = e.held!) => `${e.id}:${Math.ceil(bytes / 1024)}:${files}`
  const setLimits = (entries: Entry[]) => forAll('limit', entries.map(e => asLimit(e)))
  /** What each uses, by its number; the more of two disks */
  async function usesOf(entries: Entry[]): Promise<Map<number, Room>> {
    const uses = new Map(entries.map(e => [e.id, { bytes: 0, files: 0 }]))
    for (const [, id, bytes, files] of (await forAll('use', entries.map(e => String(e.id)))).matchAll(/^(\d+) (\d+) (\d+)$/gm)) {
      const of = uses.get(Number(id))!
      uses.set(Number(id), { bytes: Math.max(Number(bytes), of.bytes), files: Math.max(Number(files), of.files) })
    }
    return uses
  }

  /**
   * Holds them to their limits. One that uses more than its limit (made before there were limits, or the limit was
   * lowered) could not write anything: it gets 1 GB above what it uses, but never more than it had. So who is at an
   * unchanged limit gets nothing from this.
   */
  async function hold(entries: Entry[]): Promise<void> {
    const uses = await usesOf(entries)
    const held = entries.map(e => {
      const to = roomOf(e.limit), use = uses.get(e.id)!
      const enough = (limit: number, uses: number, had = Infinity, per = 1) => (limit > uses ? limit : Math.max(limit, Math.min(uses + ROOM / per, had)))
      return { ...e, held: { bytes: enough(to.bytes, use.bytes, e.held?.bytes), files: enough(to.files, use.files, e.held?.files, BYTES_PER_FILE) } }
    })
    await setLimits(held)
    held.forEach(({ held: now }, i) => { entries[i].held = now })
  }
  /** One that uses less than it did is held to less, down to its limit */
  async function holdAgain(e: Entry): Promise<void> {
    if (asLimit(e) === asLimit(e, roomOf(e.limit))) return
    await hold([e])
    save()
  }

  const roomUntil = new Map<string, number>()
  /** START, for those of these that are full */
  async function roomToStart(sandboxes: string[]): Promise<void> {
    const entries = sandboxes.map(s => list.sandboxes[s]), uses = await usesOf(entries), full = new Map<string, string>()
    entries.forEach((e, i) => {
      const held = e.held!, use = uses.get(e.id)!
      const more = (limit: number, uses: number, per = 1) => Math.max(limit, Math.min(uses + START.room / per, limit + START.most / per))
      const to = asLimit(e, { bytes: more(held.bytes, use.bytes), files: more(held.files, use.files, BYTES_PER_FILE) })
      if (to !== asLimit(e)) full.set(sandboxes[i], to)
    })
    if (!full.size) return
    await forAll('limit', [...full.values()])
    log(`full, with a little more room for a start: ${[...full.keys()].join(', ')}`)
    const ms = o.startMs ?? START.ms, until = Date.now() + ms
    for (const s of full.keys()) roomUntil.set(s, until)
    setTimeout(() => {
      for (const s of full.keys()) void turns(s, async () => {
        // Not one that was started again meanwhile, or is gone
        if (roomUntil.get(s) !== until) return
        roomUntil.delete(s)
        if (list.sandboxes[s]) await setLimits([list.sandboxes[s]])
      }).catch((err: unknown) => log(`the limit of ${s} after its start: ${err instanceof Error ? err.message : String(err)}`))
    }, ms).unref()
  }

  /** Those of the folders where limits hold; all of them have to be there. but: without those of these that have this number */
  async function limitable(folders: string[], but: { folders: string[]; number: number } = { folders: [], number: 0 }): Promise<string[]> {
    const states = await statesOf(folders), gone = folders[states.indexOf(null)]
    if (gone) throw new QuotaError(`${gone.slice(gone.lastIndexOf('/', gone.lastIndexOf('/') - 1) + 1)} is not where it should be on the server`)
    return folders.filter((f, i) => states[i]!.on && !(states[i]!.number === but.number && but.folders.includes(f)))
  }
  /** Puts all in them under the number. data: what in them has it too where the folder has it; that is not gone through again */
  async function number(e: Entry, folders: string[], data: string[] = []): Promise<void> {
    const on = await limitable([...folders, ...data], { folders: data, number: e.id })
    if (on.length) await tool(['number', String(e.id), ...on])
  }

  async function newNumber(): Promise<number> {
    const used = new Set(Object.values(list.sandboxes).map(e => e.id))
    // Also those only the disk knows of: a list that was lost
    for (const disk of await disks()) for (const n of (await tool(['taken', disk, String(FIRST_NUMBER)])).split('\n')) used.add(Number(n))
    return Math.max(FIRST_NUMBER - 1, ...used) + 1
  }

  // One after the other for each sandbox. One from before the limits may take minutes: the others do not wait for it
  const turns = inTurn()
  // One after the other: two that look for a number at once would find the same
  const numbers = inTurn()
  const add = (sandbox: string, entry: Omit<Entry, 'id'>): Promise<Entry> => numbers('', async () => {
    const e = { id: await newNumber(), ...entry }
    // The limit first: nothing has the number yet
    if (e.held) await setLimits([e])
    list.sandboxes[sandbox] = e
    save()
    return e
  })

  const foldersIn = (at: string) => { try { return fs.readdirSync(at, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name) } catch { return [] } }
  const hasVolumes = (sandbox: string) => fs.readdirSync(`${places.docker}/volumes`).some(v => v.startsWith(`${sandbox}_`))
  /** Out of the list, and no limit on the number: the disk forgets one that has neither files nor a limit */
  async function free(sandboxes: string[]): Promise<void> {
    await setLimits(sandboxes.map(s => ({ ...list.sandboxes[s], held: { bytes: 0, files: 0 } })))
    for (const s of sandboxes) delete list.sandboxes[s]
    save()
  }

  // Docker's two ways to keep a container's files, and containerd as a program of its own or started by Docker
  const snapshots = 'io.containerd.snapshotter.v1.overlayfs/snapshots'
  const layers = [[`${places.docker}/overlay2`, 'diff'], [`${places.containerd}/${snapshots}`, 'fs'], [`${places.docker}/containerd/daemon/${snapshots}`, 'fs']]
  // Sysbox mounts a container's files again with a work folder of its own, beside Docker's. Without the number, nothing
  // that comes from the image could be changed or removed in the sandbox (EXDEV)
  const sysboxWork = 'work-sysbox'

  async function layer(mark: string): Promise<string[]> {
    for (const [folder, sub] of layers) {
      const found = (await tool(['find', mark, folder, sub])).split('\n').filter(Boolean)
      if (found.length > 1) throw new QuotaError("a container's files were found twice")
      if (found.length) {
        fs.rmSync(`${found[0]}/${mark}`)
        // Its work folder first: what comes from the image is made there and then moved. That works from one with the
        // number to one without it, and not the other way, if this is ended between the two
        const beside = found[0].slice(0, -sub.length)
        // Made as Sysbox would at the first start, which is too late: it takes the one that is there
        fs.mkdirSync(`${beside}${sysboxWork}`, { recursive: true, mode: 0o700 })
        return [`${beside}work`, `${beside}${sysboxWork}`, found[0]]
      }
    }
    throw new QuotaError("a container's files were not found: Docker keeps them in a way Purgatorium does not know")
  }

  /**
   * For the containers that got their number from 0.29.9 or 0.29.10, which left Sysbox's work folder without it. They may
   * run. Also where no limits hold now: the kernel looks at the numbers alone
   */
  async function numberSysboxWork(): Promise<void> {
    const pairs = layers.flatMap(([folder, sub]) => foldersIn(folder).filter(d => fs.existsSync(`${folder}/${d}/${sysboxWork}`)).map(d => [`${folder}/${d}/${sub}`, `${folder}/${d}/${sysboxWork}`]))
    let n = 0
    const failed = (pair: string[], err: unknown) => {
      if (pair.every(f => fs.existsSync(f))) log(`sysbox's work folder ${pair[1]} has no number until the next start of p9m-quota: ${err instanceof Error ? err.message : String(err)}`)
    }
    const those = async (some: string[][]): Promise<void> => {
      let of: number[]
      try { of = [...(await tool(['state', ...some.flat()])).matchAll(/^\S+ (?:on|off) (\d+)$/gm)].map(m => Number(m[1])) } catch (err) {
        // It answers for all of them or for none, and one may have been removed meanwhile
        if (some.length > 1) for (const pair of some) await those([pair])
        else failed(some[0], err)
        return
      }
      for (const [j, pair] of some.entries()) if (of[2 * j] >= FIRST_NUMBER && of[2 * j + 1] !== of[2 * j]) {
        try { await tool(['number', String(of[2 * j]), pair[1]]); n++ } catch (err) { failed(pair, err) }
      }
    }
    for (let i = 0; i < pairs.length; i += 250) await those(pairs.slice(i, i + 250))
    if (n) log(`sysbox's work folder had no number, and has it now: ${n} container${n === 1 ? '' : 's'}`)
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
      await add(sandbox, { limit: null, held: roomOf(null), containers: [] })
      return { limited: true }
    },
    async volume({ sandbox, volume }) {
      const e = list.sandboxes[sandbox]
      if (!e) return { limited: false }
      await number(e, [volumeOf(sandbox, volume)])
      return { limited: true }
    },
    async container({ sandbox, container, folder, mark, limit, volumes, stopped }) {
      const data = volumes.map(v => volumeOf(sandbox, v)), files = await layer(mark), known = list.sandboxes[sandbox]
      if (!known && !(list.hard && stopped)) return { limited: false }
      const keys = `${places.sandboxes}/${folder}/ssh-host-keys`
      // Not existsSync, which takes a link that leads nowhere here for nothing
      if (fs.lstatSync(keys, { throwIfNoEntry: false })) data.push(keys)
      const folders = [`${places.docker}/containers/${container}`, ...files]
      // Looked at before it is in the list: from then on docker-filter does not start it until all was gone through once
      const all = !known || known.unfinished ? await limitable([...folders, ...data]) : null
      const e = known ?? await add(sandbox, { limit, held: null, containers: [], unfinished: true })
      // A container it knows says what was the limit when it was made; the admin may have changed it since
      if (e.limit !== limit && !e.containers.includes(container)) {
        const now = { ...e, limit }
        // One that is gone through first is held after that
        if (!all) await hold([now])
        Object.assign(e, now)
        save()
      }
      if (all) {
        const uses = async () => (await usesOf([e])).get(e.id)!
        const T0 = Date.now(), before = await uses(), said = all.length ? await tool(['anew', String(e.id), ...all], true) : '', after = await uses()
        // The first time it has no limit until all of it is counted: what it uses is not known before. Later it gets no
        // more than it had and what was counted now, or a file that never gets the number would be worth 1 GB a start
        const now: Entry = { ...e, held: e.held && { bytes: e.held.bytes + Math.max(0, after.bytes - before.bytes), files: e.held.files + Math.max(0, after.files - before.files) } }
        await hold([now])
        e.held = now.held
        const whole = !/ failed [1-9]/.test(said)
        if (whole) delete e.unfinished
        log(`${sandbox}, made before there were limits, has one now: ${Math.round(e.held!.bytes / 1024 ** 2)} MB, after ${Math.round((Date.now() - T0) / 1000)} s${whole ? '' : ', without some of its files until its next start'}: ${said.trim()}`)
      } else {
        // What is in a volume that has its number has it too. It is not gone through again: its owner can fill it with a
        // million files
        await number(e, folders, data)
      }
      e.containers = [...e.containers.filter(c => c !== container && fs.existsSync(`${places.docker}/containers/${c}`)), container]
      save()
      await roomToStart([sandbox])
      return { limited: true }
    },
    async start({ sandbox }) {
      const e = list.sandboxes[sandbox]
      if (!e?.held) return { limited: false }
      await holdAgain(e)
      await roomToStart([sandbox])
      return { limited: true }
    },
    async limit({ sandbox, limit }) {
      const e = list.sandboxes[sandbox]
      if (!e?.held) return { limited: false }
      const now = { ...e, limit }
      await hold([now])
      Object.assign(e, now)
      save()
      return { limited: true }
    },
    async uses() {
      const all = Object.entries(list.sandboxes), uses = await usesOf(all.map(([, e]) => e))
      return { hard: list.hard, why: list.why, sandboxes: Object.fromEntries(all.map(([s, { id, limit, held, unfinished }]) => [s, { used: uses.get(id)!, limit, held, unfinished }])) }
    },
    async gone({ sandbox }) {
      if (!list.sandboxes[sandbox] || hasVolumes(sandbox)) return { freed: false }
      await free([sandbox])
      return { freed: true }
    },
  }

  /** Those that wait for their next start: made before there were limits */
  function waiting(): string[] {
    return foldersIn(places.sandboxes).flatMap(owner => foldersIn(`${places.sandboxes}/${owner}`)).filter(s => SANDBOX.test(s) && !list.sandboxes[s] && hasVolumes(s))
  }

  return {
    list: () => list,
    /**
     * Limits are lost when a disk's quotas were off and on again (numbers are not): all of them are set anew. One that
     * was removed while this did not run is forgotten
     */
    async start() {
      await look()
      if (list.hard) {
        await free(Object.keys(list.sandboxes).filter(s => !hasVolumes(s)))
        const all = Object.keys(list.sandboxes).filter(s => list.sandboxes[s].held || !list.sandboxes[s].unfinished)
        await hold(all.map(s => list.sandboxes[s]))
        // After a restart of the server, Docker starts them itself, and asks nobody
        await roomToStart(all)
      }
      await numberSysboxWork()
      // docker-filter reads it, and knows from it that this service was here
      save()
      const n = Object.keys(list.sandboxes).length, later = list.hard ? waiting() : []
      log(list.hard ? `limits hold: ${n} sandbox${n === 1 ? '' : 'es'}` : `no hard disk limits: ${list.why}`)
      if (later.length) log(`made before there were limits, they get theirs at their next start: ${later.join(', ')}`)
    },
    /** What came over the socket, looked at whole */
    call: (op: string, a: Record<string, unknown>): Promise<unknown> => {
      // Reads only, of all of them: it waits for nobody's turn
      if (op === 'uses') return api.uses()
      const good = (key: string, form: RegExp) => { if (typeof a[key] !== 'string' || !form.test(a[key])) throw new QuotaError(`not a ${key}`); return a[key] }
      return turns(String(a.sandbox), async () => {
        const sandbox = good('sandbox', SANDBOX)
        if (op === 'sandbox') return api.sandbox({ sandbox, fresh: a.fresh === true })
        if (op === 'start') return api.start({ sandbox })
        if (op === 'gone') return api.gone({ sandbox })
        if (op === 'volume') return api.volume({ sandbox, volume: good('volume', VOLUME) })
        if (op !== 'container' && op !== 'limit') throw new QuotaError('no such call')
        const limit = (a.limit ?? null) as number | null
        if (limit !== null && !(Number.isSafeInteger(limit) && limit > 0)) throw new QuotaError('not a limit')
        if (op === 'limit') return api.limit({ sandbox, limit })
        const volumes = a.volumes ?? []
        if (!Array.isArray(volumes) || volumes.length > 100 || !volumes.every(v => typeof v === 'string' && VOLUME.test(v))) throw new QuotaError('not volumes')
        return api.container({ sandbox, container: good('container', CONTAINER), folder: good('folder', FOLDER), mark: good('mark', MARK), limit, volumes, stopped: a.stopped === true })
      })
    },
  }
}
export type DiskQuota = ReturnType<typeof createDiskQuota>
