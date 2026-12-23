/**
 * What is mounted of the volume of opt/sandboxes (ownVolumes.ts), each as a subpath: a sandbox's containers get their own
 * files, a backup one sandbox's folder.
 * Only the text is checked here, as a whole. Whether a link on the way leads out Docker itself looks up inside the
 * volume, at every start: a look of the filter's would be over by then.
 *
 * Only Node's standard library: this runs in the docker-filter container, beside the Docker socket.
 */
import { hostPath } from './ownFolders'
import { isEmpty, isObj, type Obj } from './refused'
import { hostRootVolume } from './volumeNames'

// Each is read by whoever finds its sandbox refused: a plain sentence
export const SUBPATH_RULE = "a sandbox's container mounts only its own files of the sandboxes' folder, each by its name"
export const MODE_RULE = "a sandbox's own files are mounted read-only, and only its SSH host keys writable"
export const NOCOPY_RULE = "a sandbox's files are mounted with nocopy, or Docker would write the image's files among them"
export const HOST_FOLDER_RULE = 'a host folder is mounted from the volume of its folder in HOST_MOUNT_ROOTS, by its path below it'

export const BACKUP_RULE = "a backup mounts one sandbox's folder, whole and read-only, at /data/_config, and its older system folders beside it"

export type MountPlace = { service: 'sandbox' | 'frps' | 'dns' | 'egress'; subpath: string; mode: 'ro' | 'rw' }
/** One of HostConfig.Mounts, read already: no field but those p9mRules.ts lists */
export type MountBody = Obj

const of = (service: MountPlace['service'], mode: MountPlace['mode'], ...names: string[]): MountPlace[] => names.map(subpath => ({ service, subpath, mode }))

/** Below <owner>/<name>/ */
export const SANDBOX_SUBPATHS: readonly MountPlace[] = [
  // certs/server, inner and daemon.json where the sandbox runs a Docker, ports where it does not (sysbox-vm)
  ...of('sandbox', 'ro', 'certs/server', 'instance-name', 'authorized_keys', 'inner', 'daemon.json', 'ports'),
  ...of('sandbox', 'rw', 'ssh-host-keys'),
  ...of('frps', 'ro', 'frps.toml'),
  ...of('dns', 'ro', 'Corefile'),
  ...of('egress', 'ro', 'envoy.yaml'),
]

/** <owner>/<name>, neither of them a step up or none */
const OWN = /^(?!\.{1,2}\/)[^/\\]+\/(?!\.{1,2}$)[^/\\]+$/

/** The rule a mount breaks, or null. own: "<owner>/<name>", from the project's label, never from the mount itself */
export function subpathProblem(m: MountBody, o: { own: string; service: string; volume: string }): string | null {
  const options = isObj(m.VolumeOptions) ? m.VolumeOptions : {}
  const place = OWN.test(o.own) ? SANDBOX_SUBPATHS.find(p => p.service === o.service && options.Subpath === `${o.own}/${p.subpath}`) : undefined
  if (!place || m.Type !== 'volume' || m.Source !== o.volume || !isEmpty(m.BindOptions) || !isEmpty(m.TmpfsOptions)) return SUBPATH_RULE
  if (place.mode === 'ro' ? m.ReadOnly !== true : !isEmpty(m.ReadOnly)) return MODE_RULE
  return options.NoCopy === true ? null : NOCOPY_RULE
}

/** <owner>/<name> and nothing else: an owner's folder has all their sandboxes in it, and .Bases are no sandbox */
const SANDBOX_FOLDER = /^(?!\.{1,2}\/|\.Bases\/)[^/\\\x00-\x1f\x7f]+\/[\w-]+$/

/** Below it: a system folder's changes, of a sandbox made before 0.26 that could not be moved yet */
const OLD_UPPER = /^(.+)\/system\/([a-z]{1,16})\/upper$/
const partOf = (m: MountBody): { own: string; target: string } | null => {
  const subpath = isObj(m.VolumeOptions) && typeof m.VolumeOptions.Subpath === 'string' ? m.VolumeOptions.Subpath : ''
  const [, own, dir] = OLD_UPPER.exec(subpath) ?? [, subpath, null]
  return SANDBOX_FOLDER.test(own!) ? { own: own!, target: dir ? `/data/system_${dir}` : '/data/_config' } : null
}

export const OLD_SYSTEM_RULE = "a sandbox's older system folders are only read, whole, to be copied into its own volume"
/** The sandbox whose folder `system` this is, mounted for its move into its volume; null: it is not that */
export function oldSystemOf(m: MountBody, volume: string): string | null {
  const options = isObj(m.VolumeOptions) ? m.VolumeOptions : {}
  const own = typeof options.Subpath === 'string' && options.Subpath.endsWith('/system') ? options.Subpath.slice(0, -'/system'.length) : ''
  const good = SANDBOX_FOLDER.test(own) && m.Type === 'volume' && m.Source === volume && m.Target === '/from' && m.ReadOnly === true && options.NoCopy === true && isEmpty(m.BindOptions) && isEmpty(m.TmpfsOptions)
  return good ? own.split('/')[1] : null
}

/** The rule a backup's mount of that volume breaks, or null. before: those it has already, for it reads one sandbox at a time */
export function backupMountProblem(m: MountBody, o: { volume: string; before: MountBody[] }): string | null {
  const options = isObj(m.VolumeOptions) ? m.VolumeOptions : {}, part = partOf(m)
  if (!part || m.Target !== part.target || o.before.some(b => partOf(b)?.own !== part.own || b.Target === m.Target) || m.Type !== 'volume' || m.Source !== o.volume || m.ReadOnly !== true || !isEmpty(m.BindOptions) || !isEmpty(m.TmpfsOptions)) return BACKUP_RULE
  return options.NoCopy === true ? null : NOCOPY_RULE
}

/**
 * A mount of the volume of a mount root: the host folder it comes to, or the rule it breaks. Only what the text says:
 * whether that folder may be mounted is mayMountHost's to say (p9mRules.ts). The root itself has no subpath at all,
 * never an empty one, and its volume's whole name is compared.
 */
export function hostFolderOf(m: MountBody, o: { stack: string; roots: string[] }): { path: string } | { problem: string } {
  const problem = { problem: HOST_FOLDER_RULE }
  const root = o.roots.find(r => hostRootVolume(o.stack, r) === m.Source)
  if (root === undefined || m.Type !== 'volume' || !isEmpty(m.BindOptions) || !isEmpty(m.TmpfsOptions)) return problem
  if (m.ReadOnly !== undefined && typeof m.ReadOnly !== 'boolean') return problem
  const options = isObj(m.VolumeOptions) ? m.VolumeOptions : {}
  if (options.NoCopy !== true) return { problem: NOCOPY_RULE }
  if (!('Subpath' in options)) return { path: root }
  if (typeof options.Subpath !== 'string' || options.Subpath === '') return problem
  // As it came, or not at all: "..", ".", an empty part, a backslash and a slash at either end all read differently
  const path = `${root}/${options.Subpath}`
  return hostPath(path) === path ? { path } : problem
}
