/**
 * The images Purgatorium runs on the host's Docker: docker-filter lets it create a container on these and pull these,
 * and no other. A template's images are not here: they run in the sandbox's own Docker.
 *
 * Only Node's standard library: this runs in the docker-filter container, beside the Docker socket.
 */
import fs from 'node:fs'
import path from 'node:path'
import { EGRESS_IMAGE } from '../egress/image'
import { HELPER_IMAGE } from '../helperImage'

/** The same image services/backup/restic.ts runs (a test holds the two together). */
export const RESTIC_IMAGE = 'ghcr.io/csakaszamok/restic:0.20.0@sha256:93999df80d4ac6cb148e82d2ef1fe6a81996f17ff535e772723538211b31555a'
/** scripts/clone-sandbox.mjs's tar image. */
export const CLONE_IMAGE = 'debian:13-slim'

/** Repositories of the sandboxes older releases made, each with the service it was for */
export const OLD_IMAGES: Record<string, string> = { 'csakaszamok/foxglove': 'sandbox', 'alpine/socat': 'socat', 'fatedier/frps': 'frps' }
export const OLD_REPOSITORIES = Object.keys(OLD_IMAGES)

/** A reference's repository, and its digest or else its tag ('' without either), read as Docker reads them */
function parts(ref: string): { repository: string; version: string } {
  const at = ref.indexOf('@')
  const name = at < 0 ? ref : ref.slice(0, at)
  const colon = name.lastIndexOf(':')
  const tagged = colon > name.lastIndexOf('/')
  // Taken off only where Docker adds them itself: docker.io/ghcr.io/a/b is a/b's namesake on Docker Hub, not ghcr.io's
  const repository = (tagged ? name.slice(0, colon) : name)
    .replace(/^docker\.io\/(?!localhost(?:\/|$)|[^/]*[.:])/, '').replace(/^library\/(?=[^/]+$)/, '')
  return {
    repository,
    version: at >= 0 ? ref.slice(at + 1) : tagged ? name.slice(colon + 1) : '',
  }
}

/** Repository of a reference, without tag or digest; docker.io/ and library/ taken off */
export const repositoryOf = (ref: string): string => parts(ref).repository

/** Its tag, also beside a digest; '' without one */
export function tagOf(ref: string): string {
  const name = ref.split('@')[0]
  return name.lastIndexOf(':') > name.lastIndexOf('/') ? name.slice(name.lastIndexOf(':') + 1) : ''
}

/** A service of a runtime file: its key, its image, and its OCI runtime (runc when the file names none) */
export interface RuntimeService { service: string; image: string; runtime: string }

const valueOf = (key: string) => new RegExp(`^([ \\t]*)${key}:[ \\t]+(["']?)([^\\s"'#]+)\\2[ \\t]*(?:#.*)?$`)
const IMAGE = valueOf('image'), RUNTIME = valueOf('runtime')
const KEY = /^[ \t]*(["']?)([\w.-]+)\1:[ \t]*(?:#.*)?$/

/**
 * The services in a runtime file's text, read line by line (no YAML parser here): each image: line, the runtime: line
 * beside it at the same indent, and the key above both.
 */
export function servicesIn(text: string): RuntimeService[] {
  // Without the empty and the comment lines, which may be indented anyhow
  const lines = text.split(/\r?\n/).filter(l => !/^[ \t]*(#|$)/.test(l))
  const indent = (l: string) => /^[ \t]*/.exec(l)![0].length
  return lines.flatMap((line, i) => {
    const image = IMAGE.exec(line)
    if (!image) return []
    const depth = image[1].length
    let first = i, last = i
    while (first > 0 && indent(lines[first - 1]) >= depth) first--
    while (last + 1 < lines.length && indent(lines[last + 1]) >= depth) last++
    const runtime = lines.slice(first, last + 1).map(l => RUNTIME.exec(l)).find(m => m?.[1].length === depth)
    return [{ service: (first > 0 && KEY.exec(lines[first - 1])?.[2]) || '', image: image[3], runtime: runtime?.[3] ?? 'runc' }]
  })
}

/** The services of every runtime file. No folder: none */
export function runtimeServices(dir = '/app/runtimes'): RuntimeService[] {
  let files: string[]
  try { files = fs.readdirSync(dir).filter(f => f.endsWith('.yaml')) } catch { return [] }
  return files.flatMap(f => {
    try { return servicesIn(fs.readFileSync(path.join(dir, f), 'utf8')) } catch (err) {
      console.error(`[docker-filter] cannot read the runtime file ${JSON.stringify(f)} (${(err as NodeJS.ErrnoException).code ?? 'error'}): its images are not allowed`)
      return []
    }
  })
}

/** Their images, each once */
export const runtimeImages = (dir?: string): string[] => [...new Set(runtimeServices(dir).map(s => s.image))].sort()

/** By repository, not by tag: a sandbox keeps the tag of the release that made it until it is moved to a newer one */
export function sandboxImageAllowed(image: unknown, runtimes: string[]): boolean {
  if (typeof image !== 'string') return false
  const repository = repositoryOf(image)
  return OLD_REPOSITORIES.includes(repository) || runtimes.some(r => repositoryOf(r) === repository)
}

/** The helpers that run on Purgatorium's own image */
export const OWN_IMAGE_KINDS: readonly string[] = ['disk-free', 'disk-usage', 'kvm-probe', 'export-sparse', 'holder']

/** ownImageId: docker-filter's own image, which is the executor's too; '' when not known */
export function helperImageAllowed(kind: string, image: unknown, runtimes: string[], ownImageId: string): boolean {
  if (typeof image !== 'string' || !image) return false
  if (OWN_IMAGE_KINDS.includes(kind)) return image === ownImageId
  switch (kind) {
    case 'restic': return image === RESTIC_IMAGE
    // GNU tar, for the attributes
    case 'clone': case 'base-unpack': case 'system-move': return image === CLONE_IMAGE
    // By its id: an image built on the host, which has no digest of a registry
    case 'system-base': return /^sha256:[0-9a-f]{64}$/.test(image) || (repositoryOf(image).endsWith('/foxglove') && sandboxImageAllowed(image, runtimes))
    default: return image === HELPER_IMAGE
  }
}

/** A pull, as Docker is asked for it: `tag` holds the tag or the digest, and wins over one in `fromImage` */
export function pullAllowed(fromImage: string | null, tag: string | null, runtimes: string[]): boolean {
  if (!fromImage) return false
  if (sandboxImageAllowed(fromImage, runtimes)) return true
  const asked = parts(fromImage)
  const version = tag || asked.version
  return [EGRESS_IMAGE, HELPER_IMAGE, RESTIC_IMAGE, CLONE_IMAGE].map(parts).some(i => i.repository === asked.repository && i.version === version)
}
