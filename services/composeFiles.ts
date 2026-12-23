import fs from 'fs'
import path from 'path'
import { assertNoDiskIn } from './diskInFolder'
import yaml from 'js-yaml'
import { sandboxesVolume, SYSTEM_LABEL } from './dockerFilter/volumeNames'
import { isPath, parseBind } from './dockerFilter/p9mRules'
import { parseComposeText } from './composeCache'

/**
 * A sandbox's own files in its compose file: each a subpath of the one volume docker-filter makes of opt/sandboxes, never
 * a path of the host. Docker looks the subpath up inside the volume at every start, so a link in the folder cannot lead
 * out of it. A file made before 0.26 has binds instead; readers take both until every sandbox was made anew.
 */

/** The volume's name inside a compose file (its own is <stack>_sandboxes, services/dockerFilter/volumeNames.ts) */
const FILES_VOLUME = 'p9m_files'

export interface ComposeMount { type: 'volume'; source: string; target: string; read_only: boolean; volume: { subpath: string; nocopy: true } }
type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)

/** One mount of a sandbox's file, as compose writes it. own: <owner>/<name> */
export const fileMount = (own: string, file: string, target: string, mode: 'ro' | 'rw'): ComposeMount =>
  ({ type: 'volume', source: FILES_VOLUME, target, read_only: mode === 'ro', volume: { subpath: `${own}/${file}`, nocopy: true } })

/** The volume those mounts name, in place. stack: Purgatorium's own compose project */
export function withFilesVolume(doc: Obj, stack: string): void {
  doc.volumes = { ...(isObj(doc.volumes) ? doc.volumes : {}), [FILES_VOLUME]: { external: true, name: sandboxesVolume(stack) } }
}

/** Whether a sandbox's system folders are in a volume of its own (executor/systemBase.ts), by its compose file; not: it has none, or was made before 0.26 */
export function usesSystemVolume(dir: string): boolean {
  try { return fs.readFileSync(path.join(dir, 'docker-compose.yml'), 'utf8').includes(SYSTEM_LABEL) } catch { return false }
}

const mountsIn = (doc: unknown): unknown[] =>
  Object.values(isObj(doc) && isObj(doc.services) ? doc.services : {}).flatMap(s => isObj(s) && Array.isArray(s.volumes) ? s.volumes as unknown[] : [])

/** Takes the volume out again, in place, when no service mounts it any more */
export function withoutFilesVolume(doc: Obj): void {
  if (!isObj(doc.volumes) || mountsIn(doc).some(m => isObj(m) && m.source === FILES_VOLUME)) return
  delete doc.volumes[FILES_VOLUME]
  if (!Object.keys(doc.volumes).length) delete doc.volumes
}

/** The file of a mount in this form, else null: for the readers that looked at bind sources */
export function fileOf(mount: unknown): { own: string; file: string } | null {
  if (!isObj(mount) || mount.type !== 'volume' || mount.source !== FILES_VOLUME || !isObj(mount.volume)) return null
  const m = /^([^/]+\/[^/]+)\/(.+)$/.exec(String(mount.volume.subpath ?? ''))
  return m ? { own: m[1], file: m[2] } : null
}

/** A path of the host as the source of a mount, in either way of writing it: null for a volume */
export function bindOf(v: unknown): { source: string; target: string } | null {
  if (typeof v === 'string') { const b = parseBind(v); return b && (isPath(b.source) || /^[.~]/.test(b.source)) ? b : null }
  return isObj(v) && v.type === 'bind' ? { source: String(v.source), target: String(v.target) } : null
}

/** <service> and <target> of each path of the host that the file still mounts */
export function hostPathsIn(text: string): Set<string> {
  let doc: unknown
  try { doc = parseComposeText(text) } catch { return new Set() }
  const services = isObj(doc) && isObj(doc.services) ? doc.services : {}
  return new Set(Object.entries(services).flatMap(([service, s]) => (isObj(s) && Array.isArray(s.volumes) ? s.volumes : [])
    .flatMap(v => { const b = bindOf(v); return b ? [`${service} ${b.target}`] : [] })))
}

/** Whether a file of its own is mounted from another folder than <owner>/<name> */
export function namesAnotherFolder(text: string, own: string): boolean {
  let doc: unknown
  try { doc = parseComposeText(text) } catch { return false }
  const services = isObj(doc) && isObj(doc.services) ? doc.services : {}
  return Object.values(services).some(s => isObj(s) && Array.isArray(s.volumes) && s.volumes.some(v => { const f = fileOf(v); return f !== null && f.own !== own }))
}

/**
 * Before containers are made or started: every file they mount is there. Docker makes no missing subpath, as it did a
 * missing bind, and its error does not say which file of whose sandbox it is. A link is not the file: this process would
 * follow it in its own file system, Docker in the volume. except: one that is written before they are made. text: the file it is about to get
 */
export function assertFilesThere(composePath: string, except?: string, text?: string): void {
  let doc: unknown
  try { doc = yaml.load(text ?? fs.readFileSync(composePath, 'utf8')) } catch { return } // compose says what is wrong with it
  const dir = path.dirname(composePath), name = path.basename(dir), own = `${path.basename(path.dirname(dir))}/${name}`
  const mounts = mountsIn(doc)
  if (mounts.some(fileOf)) assertNoDiskIn(dir)
  for (const mount of mounts) {
    const f = fileOf(mount)
    if (!f || f.file === except) continue
    if (f.own !== own) throw new Error(`${name} is not started: its docker-compose.yml mounts the files of opt/sandboxes/${f.own}, but it is in opt/sandboxes/${own}. Move it back there`)
    let at = dir
    for (const part of f.file.split('/')) {
      at = path.join(at, part)
      const st = fs.lstatSync(at, { throwIfNoEntry: false })
      if (!st) throw new Error(`${name} is not started: its ${f.file} is missing from opt/sandboxes/${own}. Put it back, for example from a backup`)
      if (st.isSymbolicLink()) throw new Error(`${name} is not started: its ${f.file} was replaced by a link in opt/sandboxes/${own}. Put the file itself back, for example from a backup`)
    }
  }
}
