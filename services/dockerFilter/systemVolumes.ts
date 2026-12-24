/**
 * The volumes of a sysbox-vm sandbox's system folders (services/executor/systemBase.ts):
 *
 *   <project>_system            its own changes: <dir>/upper and <dir>/work
 *   <stack>_base_<key>          the image's folders, shared by the sandboxes of that image: <dir>
 *   <project>_system_<dir>      the overlay of the two, which the sandbox mounts
 *
 * Docker mounts an overlay's folders by their paths on the host and follows links on the way. So nobody but the helpers
 * below ever writes in the first two, and none of their commands leaves a link where such a path passes.
 *
 * Only Node's standard library: this runs in the docker-filter container, beside the Docker socket.
 */
import { hostPath } from './ownFolders'
import { isEmpty, isObj, PROJECT, type Labels, type Obj } from './refused'
import { BASE_LABEL, baseKeyOf, baseVolume, isBaseName, overlayOf, SYSTEM_DIR, SYSTEM_LABEL, systemVolume } from './volumeNames'

// Each is read by whoever finds its sandbox refused
export const SYSTEM_RULE = "the volumes behind a sandbox's system folders are mounted only by Purgatorium's own helpers, each at its place, with nocopy"
export const SYSTEM_NAME_RULE = "a volume whose name ends with _system is only the one behind a sandbox's system folders, a runtime's own needs another key"
export const BASE_USED_RULE = 'a base that a sandbox uses is not written again'
export const DATA_FOLDER_RULE = "the path of Docker's data folder has a comma, a colon, an equals sign or a backslash, which an overlay cannot have"
export const HOLDER_RULE = "the container that keeps a sandbox's system folders is only made and removed, in one shape"

/** A volume as Docker describes it */
export interface Volume { labels: Labels; driver?: unknown; options?: Record<string, unknown> | null; mountpoint?: unknown }
export type SystemVolume = { kind: 'system'; project: string } | { kind: 'base'; key: string }

/**
 * Which of the two it is, by its name and its label together: another project may have a volume of the same name
 * (`p9m-a` with the key `b_system`, or anyone's project <stack>_base), and that one is not ours to use here. A sandbox's
 * keeps the name of the stack that made it when the install folder, and with it the stack, is renamed: that its label is
 * there is what says that only helpers wrote in it.
 */
export function systemVolumeOf(name: string, labels: Labels, stack: string): SystemVolume | null {
  const project = labels[PROJECT], key = baseKeyOf(name, stack)
  if (key !== null) return project === undefined && labels[BASE_LABEL] === stack ? { kind: 'base', key } : null
  return project !== undefined && labels[SYSTEM_LABEL] !== undefined && name === systemVolume(project) ? { kind: 'system', project } : null
}

/**
 * Whether the name is one of theirs. What decides who may mount or make such a volume is this name, never a label it has
 * or has not at the moment: Docker finds an overlay's folders by the name, at every start of a container made long
 * before, and the volume may have been removed and made again since.
 */
export const mayBeSystem = (name: string): boolean => name.endsWith('_system') || isBaseName(name)

/**
 * Its folder on the host, as Docker says it: the data folder may be on any disk, or behind a link. Null: not a plain
 * local volume; one with options is somewhere else once it is mounted.
 */
export function folderOf(v: Volume): string | null {
  if (v.driver !== 'local' || !isEmpty(v.options) || typeof v.mountpoint !== 'string' || v.mountpoint === '/') return null
  return hostPath(v.mountpoint) === v.mountpoint ? v.mountpoint : null
}

const OVERLAY = /^lowerdir=[^,]*\/([^/,]+)\/_data\/([^/,]+),/

/** The base's volume that an overlay's options name, or null: then it is no overlay of these volumes */
export const baseNamed = (options: string, stack: string): string | null => {
  const name = OVERLAY.exec(options)?.[1]
  return name !== undefined && baseKeyOf(name, stack) !== null ? name : null
}

/**
 * The rule an overlay's options break, or null. They are compared with what the filter writes itself, from where Docker
 * says the two volumes are now: another path, a fourth option or a second lower folder is another text.
 */
export async function overlayProblem(options: string, name: unknown, o: { project: string; stack: string; volume: (name: string) => Promise<Volume | null> }): Promise<string | null> {
  const dir = OVERLAY.exec(options)?.[2] ?? '', base = baseNamed(options, o.stack)
  if (base === null || !SYSTEM_DIR.test(dir) || name !== `${systemVolume(o.project)}_${dir}`) return 'overlay'
  const folders: string[] = []
  for (const [volume, kind] of [[base, 'base'], [systemVolume(o.project), 'system']] as const) {
    const found = await o.volume(volume)
    const folder = found && systemVolumeOf(volume, found.labels, o.stack)?.kind === kind ? folderOf(found) : null
    if (folder === null) return 'overlay'
    if (/[,:=\\]/.test(folder)) return DATA_FOLDER_RULE
    folders.push(folder)
  }
  return options === overlayOf(folders[0], folders[1], dir) ? null : 'overlay'
}

// ---- Who mounts them

type Place = { kind: SystemVolume['kind']; target: string | null; mode: 'ro' | 'rw' | 'any'; upper: 'must' | 'may' | 'no' }
/** upper: only <dir>/upper of it, as a subpath */
const PLACES: ReadonlyMap<string, Place> = new Map(Object.entries({
  'system-folders': { kind: 'system', target: '/s', mode: 'rw', upper: 'no' },
  'system-move': { kind: 'system', target: '/s', mode: 'rw', upper: 'no' },
  // Read-only for its look whether a base is whole
  'base-unpack': { kind: 'base', target: '/b', mode: 'any', upper: 'no' },
  restic: { kind: 'system', target: null, mode: 'any', upper: 'must' },
  'disk-usage': { kind: 'system', target: null, mode: 'ro', upper: 'may' },
} satisfies Record<string, Place>))

/** The kinds that mount nothing else at all, but for what system-move reads (subpaths.ts) */
export const SYSTEM_HELPERS: readonly string[] = ['system-folders', 'system-move', 'base-unpack']
/** The kinds without any network: the first runs an image's programs as root */
export const NO_NETWORK: readonly string[] = ['system-base', ...SYSTEM_HELPERS]

const UPPER = /^([^/]+)\/upper$/

/** The rule that a helper's mount of one of the two volumes breaks, or null. m: one of HostConfig.Mounts, read already */
export function systemMountProblem(m: Obj, helper: string | null, volume: SystemVolume): string | null {
  const place = helper === null ? undefined : PLACES.get(helper)
  const options = isObj(m.VolumeOptions) ? m.VolumeOptions : {}
  if (!place || place.kind !== volume.kind || m.Type !== 'volume' || options.NoCopy !== true || !isEmpty(m.BindOptions) || !isEmpty(m.TmpfsOptions)) return SYSTEM_RULE
  if (place.target !== null && m.Target !== place.target) return SYSTEM_RULE
  if ((place.mode === 'ro' && m.ReadOnly !== true) || (place.mode === 'rw' && !isEmpty(m.ReadOnly))) return SYSTEM_RULE
  if (!('Subpath' in options)) return place.upper === 'must' ? SYSTEM_RULE : null
  const dir = typeof options.Subpath === 'string' ? UPPER.exec(options.Subpath)?.[1] : undefined
  if (place.upper === 'no' || dir === undefined || !SYSTEM_DIR.test(dir)) return SYSTEM_RULE
  // Where a backup has it: the same name as in one from before these volumes
  return helper === 'restic' && m.Target !== `/data/system_${dir}` ? SYSTEM_RULE : null
}

// ---- The holder

/**
 * Docker does not know that an overlay uses a volume: `docker volume rm` and `docker volume prune -a` would take the
 * folders of a running machine away. A container that names both volumes stops them, also one that never ran. It has no
 * compose project, so it stays when deep sleep takes the sandbox's containers down.
 */
export const HOLDER = 'holder'
/** Its label with the sandbox's project */
export const HOLDS = 'p9m.holds'
export const holderName = (project: string): string => `${project}-holder`

/** Its two mounts, which are read already: the sandbox's own volume and a base, each whole and read-only */
export function holderMountsProblem(mounts: unknown, volumes: (SystemVolume | null)[], project: string): string | null {
  if (!Array.isArray(mounts) || mounts.length !== 2) return HOLDER_RULE
  const at = mounts.map((m: Obj, i) => {
    const options = isObj(m.VolumeOptions) ? m.VolumeOptions : {}, v = volumes[i]
    if (!v || m.Type !== 'volume' || m.ReadOnly !== true || options.NoCopy !== true || 'Subpath' in options || !isEmpty(m.BindOptions) || !isEmpty(m.TmpfsOptions)) return ''
    return v.kind === 'base' ? (m.Target === '/base' ? 'base' : '') : m.Target === '/system' && v.project === project ? 'system' : ''
  })
  return at.sort().join() === 'base,system' ? null : HOLDER_RULE
}

/** Whether a holder is of this Purgatorium, by the base it names: another one on this Docker may have a sandbox of that name */
export const holderIsOf = (stack: string, volumes: unknown[]): boolean => volumes.some(v => typeof v === 'string' && baseKeyOf(v, stack) !== null)

export { baseVolume, systemVolume }
