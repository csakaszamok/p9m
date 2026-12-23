/**
 * What a sandbox's containers mount of the volume of opt/sandboxes (ownVolumes.ts): their own files, each as a subpath.
 * Only the text is checked here, as a whole. Whether a link on the way leads out Docker itself looks up inside the
 * volume, at every start: a look of the filter's would be over by then.
 *
 * Only Node's standard library: this runs in the docker-filter container, beside the Docker socket.
 */
import { isEmpty, isObj, type Obj } from './refused'

// Each is read by whoever finds its sandbox refused: a plain sentence
export const SUBPATH_RULE = "a sandbox's container mounts only its own files of the sandboxes' folder, each by its name"
export const MODE_RULE = "a sandbox's own files are mounted read-only, and only its SSH host keys writable"
export const NOCOPY_RULE = "a sandbox's files are mounted with nocopy, or Docker would write the image's files among them"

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

/** The rule a mount breaks, or null. own: "<owner>/<name>", from the project's folder, never from the mount itself */
export function subpathProblem(m: MountBody, o: { own: string; service: string; volume: string }): string | null {
  const options = isObj(m.VolumeOptions) ? m.VolumeOptions : {}
  const place = OWN.test(o.own) ? SANDBOX_SUBPATHS.find(p => p.service === o.service && options.Subpath === `${o.own}/${p.subpath}`) : undefined
  if (!place || m.Type !== 'volume' || m.Source !== o.volume || !isEmpty(m.BindOptions) || !isEmpty(m.TmpfsOptions)) return SUBPATH_RULE
  if (place.mode === 'ro' ? m.ReadOnly !== true : !isEmpty(m.ReadOnly)) return MODE_RULE
  return options.NoCopy === true ? null : NOCOPY_RULE
}
