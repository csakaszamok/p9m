import type { ContainerRow, Shown, VolumeRow } from '../innerTypes'
import { VOLUMES_DIR, volumeOf } from '../volumePath'
import { InnerError } from './carry'
import { innerDocker } from './docker'
import { Held } from './ledger'
import { cut as cutTo, own } from './own'
import type { Asked } from './wire'

/**
 * The containers and the volumes in a sandbox's own Docker, for the Containers and the Files tab. That Docker belongs to
 * the sandbox: any field of its answer may be missing or of any type, and there may be any number of anything. So the
 * rows are built anew from fields that are checked, each with a limit, and no more is looked at than a real one has; an
 * environment, a command or a mount's source is in none.
 */

/** A longer list is refused before anything is done with its entries; of the mounts of all containers no more are looked at */
export const ENTRIES_MAX = 20_000
/** What is shown. users: the containers of all volumes together */
export const CONTAINERS_MAX = 1000, VOLUMES_MAX = 1000, USERS_MAX = 5000
export const NAME_MAX = 255
const IMAGE_MAX = 512, STATE_MAX = 40, STATUS_MAX = 200, MOUNT_MAX = 1024

type Fields = Record<string, unknown>
type Cut = (what: string) => void
const none: Cut = () => {}
const listOf = (v: unknown): unknown[] => Array.isArray(v) ? v : []
const recordOf = (v: unknown): Fields => v && typeof v === 'object' ? v as Fields : {}
/** Its end says that it was cut, and nothing of the long one is kept. What is no text: empty */
const text = (v: unknown, max: number): string => typeof v !== 'string' ? '' : v.length <= max ? v : own(`${v.slice(0, max - 1)}…`)
const label = (labels: unknown, key: string): string | null => {
  const v = recordOf(labels)[`com.docker.compose.${key}`]
  return typeof v === 'string' ? text(v, NAME_MAX) : null
}
/** Its first name, without Docker's slash */
const nameOf = (c: Fields): string => {
  const n = listOf(c.Names)[0]
  return typeof n === 'string' ? text(n.startsWith('/') ? n.slice(1) : n, NAME_MAX) : ''
}
const isRunning = (c: Fields): boolean => c.State === 'running'

function notTooMany(list: unknown[], what: string): void {
  if (list.length > ENTRIES_MAX) throw new Error(`the sandbox's Docker lists more than ${ENTRIES_MAX} ${what}: too many to show`)
}

/** At most max, those that matter before the others */
function firstOf<T>(list: T[], max: number, matters: (v: T) => boolean, over: () => void): T[] {
  if (list.length <= max) return list
  over()
  const first: T[] = [], rest: T[] = []
  for (const v of list) (matters(v) ? first : rest).push(v)
  return [...first, ...rest].slice(0, max)
}

const byProject = (a: { project: string | null; name: string }, b: { project: string | null; name: string }): number =>
  (a.project === b.project ? 0 : (a.project ?? '').localeCompare(b.project ?? '')) || a.name.localeCompare(b.name)

/** Every container that has a name or an id, running ones first, then by compose project and name. cut: told what there was too much of */
export function containerRows(containers: unknown[], cut: Cut = none): ContainerRow[] {
  notTooMany(containers, 'containers')
  const known = containers.flatMap(v => {
    const c = recordOf(v), name = nameOf(c) || (typeof c.Id === 'string' ? cutTo(c.Id, 12) : '')
    return name ? [{ c, name }] : []
  })
  return firstOf(known, CONTAINERS_MAX, k => isRunning(k.c), () => cut('containers'))
    .map(({ c, name }) => ({
      name,
      project: label(c.Labels, 'project'),
      service: label(c.Labels, 'service'),
      image: text(c.Image, IMAGE_MAX),
      state: text(c.State, STATE_MAX),
      status: text(c.Status, STATUS_MAX),
    }))
    .sort((a, b) => Number(b.state === 'running') - Number(a.state === 'running') || byProject(a, b))
}

type Used = VolumeRow['containers'][number]
/** A volume mount of a container, with whose it is */
interface Mount { volume: string; by: Used }
type Local = Omit<VolumeRow, 'containers'>

/** The volume mounts of all containers, as they are shown */
function mountsIn(containers: unknown[], cut: Cut): Mount[] {
  notTooMany(containers, 'containers')
  const out: Mount[] = []
  let seen = 0
  for (const v of containers) {
    const c = recordOf(v)
    let of: Omit<Used, 'mount'> | undefined
    for (const w of listOf(c.Mounts)) {
      if (++seen > ENTRIES_MAX) { cut('mounts'); return out }
      const m = recordOf(w)
      if (m.Type !== 'volume' || typeof m.Name !== 'string' || m.Name.length > NAME_MAX) continue
      of ??= { name: nameOf(c), service: label(c.Labels, 'service'), running: isRunning(c) }
      out.push({ volume: m.Name, by: { ...of, mount: text(m.Destination, MOUNT_MAX) } })
    }
  }
  return out
}

/** The local volumes: another driver keeps its files elsewhere */
function localIn(volumes: unknown[]): Local[] {
  notTooMany(volumes, 'volumes')
  return volumes.flatMap(w => {
    const { Name: name, Driver, Labels } = recordOf(w)
    if (Driver !== 'local' || typeof name !== 'string' || name.length > NAME_MAX) return []
    const path = `${VOLUMES_DIR}/${name}/_data`
    // The whole name is one folder's: with a slash in it, it would be a path of the sandbox's choice
    return volumeOf(path)?.name === name ? [{ name, path, project: label(Labels, 'project') }] : []
  })
}

/** Each with the containers that mount it */
function rowsOf(local: Local[], mounts: Mount[], cut: Cut): VolumeRow[] {
  const used = new Set(mounts.map(m => m.volume))
  // By name: one that is listed many times would have all its containers as many times
  const rows = new Map<string, VolumeRow>()
  for (const v of firstOf(local, VOLUMES_MAX, v => v.project !== null || used.has(v.name), () => cut('volumes'))) rows.set(v.name, { ...v, containers: [] })
  let users = 0
  for (const { volume, by } of mounts) {
    const row = rows.get(volume)
    if (!row) continue
    if (++users > USERS_MAX) { cut('mounts'); break }
    row.containers.push(by)
  }
  return [...rows.values()].sort(byProject)
}

/** The local volumes, each with the containers that mount it. cut: told what there was too much of */
export const volumeRows = (volumes: unknown[], containers: unknown[], cut: Cut = none): VolumeRow[] => rowsOf(localIn(volumes), mountsIn(containers, cut), cut)

/** A refusal without its words, which are the sandbox's */
function told(name: string, err: unknown): unknown {
  const status = (err as { statusCode?: unknown } | null)?.statusCode
  return typeof status === 'number' ? new Error(`Docker in ${name} answered ${status}`) : err
}

const SAID_EVERY_MS = 3_600_000
const said = new Map<string, number>()

/** A tab asks again and again: what is left out is said once an hour */
function say(name: string, cut: Set<string>): void {
  if (!cut.size || Date.now() - (said.get(name) ?? -Infinity) < SAID_EVERY_MS) return
  said.set(name, Date.now())
  console.warn(`[inner] ${name}: its Docker has more than is shown (${[...cut].join(', ')}): at most ${CONTAINERS_MAX} containers, ${VOLUMES_MAX} volumes and ${USERS_MAX} mounts of them`)
}

/** One question of a kind under way for a sandbox, whoever asks: a Docker that drips its answer takes one connection, not one for each tab */
const underWay = new Map<string, Promise<unknown>>()
function shared<T>(key: string, ask: () => Promise<T>): Promise<T> {
  const now = underWay.get(key) as Promise<T> | undefined
  if (now) return now
  const p = ask().finally(() => { underWay.delete(key) })
  underWay.set(key, p)
  return p
}

function containersIn(name: string, list: unknown): unknown[] {
  if (!Array.isArray(list)) throw new Error(`Docker in ${name} answered with no list of containers`)
  return list
}

const shown = <T>(rows: T[], cut: Set<string>): Shown<T> => ({ rows, ...(cut.size ? { more: true as const } : {}) })

export const containersOf = (asked: Asked): Promise<Shown<ContainerRow>> => shared(`containers ${asked.name}`, async () => {
  const { name } = asked
  let list: unknown
  try { list = await innerDocker(asked).listContainers({ all: true }) } catch (err) { throw told(name, err) }
  const cut = new Set<string>()
  const rows = containerRows(containersIn(name, list), what => cut.add(what))
  say(name, cut)
  return shown(rows, cut)
})

/** What rows take in memory, about: their texts, and what each object and text has beside that */
const sizeOf = (rows: object[]): number => rows.length * 400 + 2 * JSON.stringify(rows).length

export const volumesOf = (asked: Asked): Promise<Shown<VolumeRow>> => shared(`volumes ${asked.name}`, async () => {
  const { name } = asked, cut = new Set<string>(), left = (what: string) => { cut.add(what) }
  let tooMuch!: (err: Error) => void
  const ended = new Promise<never>((_, reject) => { tooMuch = reject })
  const held = new Held(asked, () => tooMuch(new InnerError('full', name)), 'lists')
  // The one that is there first waits for the other, which may take its time: only what is shown of it is kept
  const kept = <T extends object>(rows: T[]): T[] => { held.count(sizeOf(rows)); return rows }
  const local = async (): Promise<Local[]> => {
    const answer: unknown = await innerDocker(asked).listVolumes()
    // Docker says null when there are none; what is no JSON comes as a buffer (limits.ts)
    const isObject = !!answer && typeof answer === 'object' && !Array.isArray(answer) && !Buffer.isBuffer(answer)
    const volumes = isObject ? (answer as { Volumes?: unknown }).Volumes ?? [] : null
    if (!Array.isArray(volumes)) throw new Error(`Docker in ${name} answered with no list of volumes`)
    return kept(localIn(volumes))
  }
  const mounts = async (): Promise<Mount[]> => kept(mountsIn(containersIn(name, await innerDocker(asked).listContainers({ all: true })), left))
  try {
    const [volumes, by] = await Promise.race([Promise.all([local(), mounts()]), ended])
    const rows = rowsOf(volumes, by, left)
    say(name, cut)
    return shown(rows, cut)
  } catch (err) { throw told(name, err) } finally { held.close() }
})
