import { GVISOR_NOT_YET, gvisorServiceOn } from './allowedRuntimes'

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

/** The runtime Docker's text says it does not know, else null: at a start by itself, before p9m-gvisor has registered gVisor */
export const runtimeRefusal = (error: string): string | null => /unknown or invalid runtime name: ([\w.-]+)/.exec(error)?.[1] ?? null

/** The kernel has no macvlan (or no dummy interface to put it on): when the sandbox's network is made, or a container is put on it. Only the bare error: a bridge network's says what of it failed */
const NO_MACVLAN = /failed to create (?:network \S+: (?:Error response from daemon: )?|the macvlan port: )operation not supported/

/** A kernel started with ipv6.disable=1 has none of IPv6's settings, and a container that asks for one is not made: the gateway, a qemu sandbox */
const NO_IPV6 = /net[./]ipv6[./]conf[./](?:all|default)[./][^\n]*no such file or directory/

/** What a user reads instead of Docker's words about a start: of a sandbox's own files, its network, the kernel, or gVisor not being there; else null */
export function startWords(error: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (NO_MACVLAN.test(error)) return "Docker cannot make the sandbox's own network (macvlan) here: update Docker Desktop, or on a Linux server load the kernel modules it needs (modprobe -a macvlan dummy; not found: install the kernel's extra modules, or restart the server if its kernel was updated)"
  if (NO_IPV6.test(error)) return "This server's kernel has IPv6 switched off as a whole (ipv6.disable=1, or its module is not loaded), and a sandbox's containers cannot be made so: take that out of the kernel's command line (on WSL: kernelCommandLine in .wslconfig), and set the sysctl net.ipv6.conf.all.disable_ipv6=1 instead; or load the module: modprobe ipv6"
  if (runtimeRefusal(error) !== 'gvisor') return ownFileWords(error)
  return gvisorServiceOn(env) ? GVISOR_NOT_YET : 'gVisor is not registered with Docker here: on Docker Desktop add docker-compose.desktop.yml to COMPOSE_FILE in .env, on a Linux server run scripts/install-gvisor.sh'
}

/** Sandboxes whose last start Docker refused so: a visit does not try again (each would fail as fast as the page asks) */
const refused = new Set<string>()
export const startWasRefused = (name: string): boolean => refused.has(name)
export const forgetRefusal = (name: string): void => { refused.delete(name) }

/** barred: its containers may not be started as they are (subpathMigration.ts) */
export const noteBarredStart = (name: string): void => { refused.add(name) }

/** How a start failed: compose's words are in stderr, or in the cause of the error a user reads */
export function noteFailedStart(name: string, err: unknown): void {
  const { barred, unanswered } = (err ?? {}) as { barred?: unknown; unanswered?: unknown }
  // Where Docker only did not answer, the next visit tries again
  if (barred === true && unanswered !== true) return noteBarredStart(name)
  const e = err as { stderr?: unknown; message?: unknown; cause?: { stderr?: unknown; message?: unknown } } | null
  if ([e?.stderr, e?.message, e?.cause?.stderr, e?.cause?.message].some(t => typeof t === 'string' && mountRefusal(t))) refused.add(name)
}
