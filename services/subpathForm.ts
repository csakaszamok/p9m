import path from 'path'
import yaml from 'js-yaml'
import { bindOf, fileMount, fileOf, hostPathsIn, withFilesVolume } from './composeFiles'
import { BASES_DIR } from './dockerFilter/p9mRules'
import { SANDBOX_SUBPATHS } from './dockerFilter/subpaths'
import { hostRootVolume, overlayOf } from './dockerFilter/volumeNames'
import { GATEWAY_SERVICE, hasGateway, withoutGateway, type ComposeDoc } from './egress/compose'
import { EGRESS_IMAGE } from './egress/image'
import { withSystemVolume } from './executor/systemBase'
import { guestRootOf, hostMountOf, mountForms, withMounts } from './hostMounts'
import { movedImage } from './imageMigration'

/** A sandbox's compose file brought to the form of 0.26: its files and host folders as subpaths, never paths of the host */

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Why a sandbox cannot be brought to it, for its owner and the admin */
export class MoveError extends Error {}

export interface Form {
  /** <owner>/<name>: where its folder is */
  own: string
  /** Purgatorium's own compose project */
  stack: string
  /** The folders of HOST_MOUNT_ROOTS that count */
  roots: string[]
  /** The runtimes' images this host runs: one that is newer goes into the same write */
  images: Record<string, string>
  /** Where a sysbox-vm sandbox's changes are moved to, once that is made (executor/systemBase.ts). 'whole': its folders are plain
   * volumes, put back from an archive. Without it a file with older ones still has to be moved */
  system?: { system_base: string; system_dir: string } | 'whole'
  /** docker-filter refuses what it does not know; with its rules off such a mount stays as it is */
  enforce: boolean
  /** The firewall is off: no gateway is made again */
  noGateway?: boolean
  /** Why no root holds a host folder, and what to do */
  noRoot?: (host: string) => string
  /** Also when the file is in the form already: its containers are to be made anew all the same */
  always?: boolean
}

/**
 * The file in the new form; null: it is in it already. Its own files are known by the end of the path, whatever stands
 * before /<name>/ (the install folder may have moved), its host folders by the label. Throws MoveError for any other
 * path of the host, and for a host folder that no root holds.
 */
export function withSubpaths(text: string, o: Form): string | null {
  const name = path.posix.basename(o.own)
  const load = (t: string): ComposeDoc => {
    let doc: unknown
    try { doc = yaml.load(t) } catch (err) { throw new MoveError(`its docker-compose.yml cannot be read: ${err instanceof Error ? err.message.split('\n')[0] : err}`) }
    if (!isObj(doc) || !isObj(doc.services)) throw new MoveError('its docker-compose.yml has no services')
    return doc
  }
  const before = JSON.stringify(load(text))
  const mounts = mountForms(text)
  for (const { mount, volume } of mounts) if (volume === null && o.enforce && !hostMountOf(mount, o)) throw new MoveError(o.noRoot?.(mount.host) ?? `the host folder ${mount.host} is not at or under a folder of HOST_MOUNT_ROOTS: name it there`)
  const moves = mounts.some(({ mount, volume }) => { const at = hostMountOf(mount, o); return at !== null && volume !== hostRootVolume(o.stack, at.root) })
  const mounted = moves ? withMounts(text, mounts.map(m => m.mount), o) : text
  const doc = load(mounted)
  // Only with the filter's rules off are any of them left
  const admins = new Set(mountForms(mounted).filter(f => f.volume === null).map(f => guestRootOf(mounted) + f.mount.target))

  let files = false
  for (const [service, s] of Object.entries(doc.services as Obj)) {
    if (!isObj(s) || !Array.isArray(s.volumes)) continue
    s.volumes = s.volumes.map((v: unknown) => {
      const has = fileOf(v)
      if (has) { files = true; return has.own === o.own ? v : fileMount(o.own, has.file, String((v as Obj).target), (v as Obj).read_only === true ? 'ro' : 'rw') }
      const bind = bindOf(v)
      if (!bind) return v
      const source = bind.source.replace(/\\/g, '/').replace(/\/+$/, ''), at = source.lastIndexOf(`/${name}/`)
      // ./inner, as one writes it by hand: beside the file, which is in the sandbox's folder
      let file = source.startsWith('./') ? path.posix.normalize(source.slice(2)) : at < 0 ? '' : source.slice(at + name.length + 2), target = bind.target
      // Before 0.12.22 the whole folder, with the client's keys in it
      if (service === 'sandbox' && file === 'certs') { file = 'certs/server'; target = `${target}/server` }
      const place = SANDBOX_SUBPATHS.find(p => p.service === service && p.subpath === file)
      if (place) { files = true; return fileMount(o.own, file, target, place.mode) }
      if (!o.enforce || (service === 'sandbox' && admins.has(bind.target))) return v
      throw new MoveError(`its ${service} mounts ${bind.source} on ${bind.target}, which is not one of its own files, nor a host folder of its Resources tab: take it out of its docker-compose.yml`)
    })
  }
  if (files) withFilesVolume(doc, o.stack)
  const old = oldIn(doc), volumes = doc.volumes as Obj
  if (o.system) for (const dir of old) {
    if (o.system === 'whole') volumes[`system_${dir}`] = null
    else (volumes[`system_${dir}`] as { driver_opts: Obj }).driver_opts.o = overlayOf(o.system.system_base, o.system.system_dir, dir).replace(/\$/g, '$$$$') // compose reads $$ as $
  }
  if (old.length && o.system && o.system !== 'whole') withSystemVolume(doc, o.stack)
  if (!o.always && !old.length && JSON.stringify(doc) === before) return null

  // In the same write, so that it restarts once: docker-filter makes a gateway on this release's image only
  if (hasGateway(doc)) {
    if (o.noGateway) withoutGateway(doc, name)
    else (doc.services as Record<string, Obj>)[GATEWAY_SERVICE].image = EGRESS_IMAGE
  }
  const next = yaml.dump(doc, { lineWidth: -1 })
  return movedImage(next, o.images) ?? next
}

/** One laid over a base below opt/sandboxes, as before 0.26 */
const isOldOverlay = (v: unknown): v is Obj => isObj(v) && isObj(v.driver_opts) && v.driver_opts.type === 'overlay' && String(v.driver_opts.o).includes(`/${BASES_DIR}/`)

/** The system folders of a sysbox-vm sandbox that its file still has in its own directory: etc, usr, … */
export function oldOverlays(text: string): string[] {
  if (!text.includes(`/${BASES_DIR}/`)) return []
  let doc: unknown
  try { doc = yaml.load(text) } catch { return [] }
  return oldIn(isObj(doc) ? doc : {})
}
const oldIn = (doc: Obj): string[] => Object.entries(isObj(doc.volumes) ? doc.volumes : {}).flatMap(([key, v]) => {
  const dir = /^system_([a-z]{1,16})$/.exec(key)?.[1]
  return dir && isOldOverlay(v) ? [dir] : []
})

/** A container as far as this looks at it */
export interface MadeContainer { service: string; mounts?: { Type?: string; Name?: string; Destination: string }[] }

/** Whether one of them was made before its file: it has a path of the host, or an own volume, that the file does not name */
export function madeBefore(text: string, containers: MadeContainer[]): boolean {
  const paths = hostPathsIn(text)
  return containers.some(c => (c.mounts ?? []).some(m => m.Type === 'bind' ? !paths.has(`${c.service} ${m.Destination}`)
    : /_sandboxes$|_host_[0-9a-f]{12}$/.test(m.Name ?? '') && !text.includes(m.Name!)))
}

/** By its file, and by its containers: a start that was cut short leaves a new file and old containers */
export function needsMove(text: string, containers: MadeContainer[], o: Form): 'file' | 'containers' | null {
  if (withSubpaths(text, o) !== null) return 'file'
  return madeBefore(text, containers) ? 'containers' : null
}
