/** Docker's words for a mount it could not make at a start, on p9m's volumes. It tries once: then the container is `exited`, with these words in State.Error. */
export interface MountRefusal {
  /** outside: behind a link that leads out of the volume (or in a circle) */
  kind: 'missing' | 'outside'
  /** Docker's path of it: /var/lib/docker/volumes/<volume>/_data/<subpath> */
  path: string
}

const IN_VOLUME = String.raw`/[^\n]*?/volumes/[^/\n]+/_data`
const OUTSIDE = new RegExp(String.raw`escapes the base directory, base: "?(${IN_VOLUME})"?, subpath: "?([^"\n]+?)"?\s*$`, 'm')
const AT = new RegExp(String.raw`(?:cannot access path|resolving symlinks in combined path) "?(${IN_VOLUME}[^\n]*?)"?: [^\n]*?(no such file or directory|too many (?:links|levels of symbolic links))`)
/** The folder of the volume itself: what it is bound from is gone */
const WHOLE = new RegExp(String.raw`failed to mount local volume: mount [^\n]*?:(${IN_VOLUME}),[^\n]*no such file or directory`)

/** Docker's text for a mount it could not find or that leads out of its volume, else null */
export function mountRefusal(error: string): MountRefusal | null {
  const out = OUTSIDE.exec(error)
  if (out) return { kind: 'outside', path: `${out[1]}/${out[2]}` }
  const at = AT.exec(error)
  if (at) return { kind: at[2].startsWith('no such') ? 'missing' : 'outside', path: at[1] }
  const whole = WHOLE.exec(error)
  return whole && { kind: 'missing', path: whole[1] }
}

/** The way below opt/sandboxes (<owner>/<name>/…), '' for all of it; null: of another volume */
export function belowSandboxes(path: string): string | null {
  const m = /\/volumes\/[^/]+_sandboxes\/_data(?:\/(.*))?$/.exec(path)
  return m && (m[1] ?? '')
}

/** What a user reads instead of Docker's words, when they are about a sandbox's own files; else null */
export function ownFileWords(error: string): string | null {
  const r = mountRefusal(error), below = r && belowSandboxes(r.path)
  if (!r || below === null) return null
  if (!below) return 'opt/sandboxes is not there: is its disk mounted?'
  const file = below.split('/').slice(2).join('/') || 'its folder'
  return r.kind === 'outside' ? `a file of the sandbox was replaced by a link: ${file}` : `a file of the sandbox is not there: ${file}`
}

/** Sandboxes whose last start Docker refused so: a visit does not try again (each would fail as fast as the page asks) */
const refused = new Set<string>()
export const startWasRefused = (name: string): boolean => refused.has(name)
export const forgetRefusal = (name: string): void => { refused.delete(name) }

/** How a start failed: compose's words are in stderr, or in the cause of the error a user reads */
export function noteFailedStart(name: string, err: unknown): void {
  const e = err as { stderr?: unknown; message?: unknown; cause?: { stderr?: unknown; message?: unknown } } | null
  if ([e?.stderr, e?.message, e?.cause?.stderr, e?.cause?.message].some(t => typeof t === 'string' && mountRefusal(t))) refused.add(name)
}
