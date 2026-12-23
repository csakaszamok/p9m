import type { ContainerRow, Shown, VolumeRow } from '../../innerTypes'
import { VOLUMES_DIR, volumeOf } from '../../sandboxFiles'
import { InnerError } from './carry'
import { innerDocker } from './docker'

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
/** Of Docker's answer: a thousand of them with long labels fit. Parsing a larger one holds up every other sandbox */
const CONTAINERS_BYTES = 4 * 1024 * 1024, VOLUMES_BYTES = 2 * 1024 * 1024
const IMAGE_MAX = 512, STATE_MAX = 40, STATUS_MAX = 200, MOUNT_MAX = 1024

type Fields = Record<string, unknown>
type Cut = (what: string) => void
const none: Cut = () => {}
const listOf = (v: unknown): unknown[] => Array.isArray(v) ? v : []
const recordOf = (v: unknown): Fields => v && typeof v === 'object' ? v as Fields : {}
/** Its end says that it was cut. What is no text: empty */
const text = (v: unknown, max: number): string => typeof v !== 'string' ? '' : v.length <= max ? v : `${v.slice(0, max - 1)}…`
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
    const c = recordOf(v), name = nameOf(c) || (typeof c.Id === 'string' ? c.Id.slice(0, 12) : '')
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

/** The volume mounts of all containers, with whose each is */
function mountsIn(containers: unknown[], over: () => void): Array<{ c: Fields; volume: string; at: unknown }> {
  const out: Array<{ c: Fields; volume: string; at: unknown }> = []
  let seen = 0
  for (const v of containers) {
    const c = recordOf(v)
    for (const w of listOf(c.Mounts)) {
      if (++seen > ENTRIES_MAX) { over(); return out }
      const m = recordOf(w)
      if (m.Type === 'volume' && typeof m.Name === 'string' && m.Name.length <= NAME_MAX) out.push({ c, volume: m.Name, at: m.Destination })
    }
  }
  return out
}

/** The local volumes (another driver keeps its files elsewhere), each with the containers that mount it. */
export function volumeRows(volumes: unknown[], containers: unknown[], cut: Cut = none): VolumeRow[] {
  notTooMany(volumes, 'volumes')
  notTooMany(containers, 'containers')
  const mounts = mountsIn(containers, () => cut('mounts'))
  const used = new Set(mounts.map(m => m.volume))
  const local = volumes.flatMap(w => {
    const { Name: name, Driver, Labels } = recordOf(w)
    if (Driver !== 'local' || typeof name !== 'string' || name.length > NAME_MAX) return []
    const path = `${VOLUMES_DIR}/${name}/_data`
    // The whole name is one folder's: with a slash in it, it would be a path of the sandbox's choice
    return volumeOf(path)?.name === name ? [{ name, path, project: label(Labels, 'project') }] : []
  })
  // By name: one that is listed many times would have all its containers as many times
  const rows = new Map<string, VolumeRow>()
  for (const v of firstOf(local, VOLUMES_MAX, v => v.project !== null || used.has(v.name), () => cut('volumes'))) rows.set(v.name, { ...v, containers: [] })
  let users = 0
  for (const { c, volume, at } of mounts) {
    const row = rows.get(volume)
    if (!row) continue
    if (++users > USERS_MAX) { cut('mounts'); break }
    row.containers.push({ name: nameOf(c), service: label(c.Labels, 'service'), running: isRunning(c), mount: text(at, MOUNT_MAX) })
  }
  return [...rows.values()].sort(byProject)
}

/** Why a connection fails while the sandbox's Docker is not listening yet (undefined: dropped as the sandbox stopped) */
const NOT_YET = new Set<unknown>([undefined, 'closed', 'CLOSED', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'EHOSTUNREACH', 'ETIMEDOUT'])

/** How long after the sandbox's start its Docker may take a connection and say nothing yet */
const STARTING_MS = 90_000
async function startedJustNow(name: string): Promise<boolean> {
  const state = await (await import('../../docker')).containerRunState(name).catch(() => null)
  return !!state?.running && Date.now() - Date.parse(state.startedAt) < STARTING_MS
}

/** As the web is to hear it: a Docker that only starts by its code (filesRoute.ts), a refusal without its words, which are the sandbox's */
async function told(name: string, err: unknown): Promise<unknown> {
  if (err instanceof InnerError) {
    const starting = err.why === 'timeout' ? await startedJustNow(name) : err.why === 'refused' && NOT_YET.has(err.cause)
    return starting ? Object.assign(new InnerError(err.why, name), { code: 'docker_starting' }) : err
  }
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

export const containersOf = (name: string): Promise<Shown<ContainerRow>> => shared(`containers ${name}`, async () => {
  let list: unknown
  try { list = await innerDocker(name, { maxBytes: CONTAINERS_BYTES }).listContainers({ all: true }) } catch (err) { throw await told(name, err) }
  const cut = new Set<string>()
  const rows = containerRows(containersIn(name, list), what => cut.add(what))
  say(name, cut)
  return shown(rows, cut)
})

export const volumesOf = (name: string): Promise<Shown<VolumeRow>> => shared(`volumes ${name}`, async () => {
  let answer: unknown, list: unknown
  try {
    [answer, list] = await Promise.all([
      innerDocker(name, { maxBytes: VOLUMES_BYTES }).listVolumes(),
      innerDocker(name, { maxBytes: CONTAINERS_BYTES }).listContainers({ all: true }),
    ])
  } catch (err) { throw await told(name, err) }
  const containers = containersIn(name, list)
  // Docker says null when there are none; what is no JSON comes as a buffer (limits.ts)
  const isObject = !!answer && typeof answer === 'object' && !Array.isArray(answer) && !Buffer.isBuffer(answer)
  const volumes = isObject ? (answer as { Volumes?: unknown }).Volumes ?? [] : null
  if (!Array.isArray(volumes)) throw new Error(`Docker in ${name} answered with no list of volumes`)
  const cut = new Set<string>()
  const rows = volumeRows(volumes, containers, what => cut.add(what))
  say(name, cut)
  return shown(rows, cut)
})
