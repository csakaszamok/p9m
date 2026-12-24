import { requirePrincipal, type Principal } from './principal'
import { throwSignIn } from './login/asCaller'
import { getOwnedSandbox } from './access'
import { NO_DOCKER } from './noDocker'
import { fileRootsOf, safePath } from './sandboxFiles'

/** What a Files route gets: who asks, the sandbox's name, the request's URL and its checked path (null if it gave none). */
export interface FilesCall { caller: Principal; name: string; url: URL; path: string | null }

// The service's errors → status codes; anything else is a 500
const STATUS: Array<[RegExp, number]> = [
  [/not found|^No such/, 404],
  [/^Only \/root|^Not a |^A folder|^Too big|cannot be removed|^Give a path/, 400],
  [new RegExp(`^${NO_DOCKER}$`), 409],
]

// The executor's word for a sandbox's Docker that is not listening yet (executor/inProcess/inner.ts), and a socket's errors
const DOCKER_STARTING = new Set(['docker_starting', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH'])

/** The web's own connection for it, or p9m-inner itself, is away for a moment, too much is open for the sandbox, or its Docker does not answer as one (inner/carry.ts) */
const AWAY = new Set(['no web', 'no reader', 'full', 'refused', 'tls', 'timeout', 'too slow'])
/** The status for a sandbox's Docker that could not be asked, null for any other error. Its own doing or soon over, and asked for again at each look: not for the log */
export function dockerAway(err: unknown): 502 | 503 | null {
  const why = String((err as { why?: unknown } | null)?.why)
  return AWAY.has(why) ? 503 : why === 'too long' ? 502 : null
}

/**
 * The owner (or the admin) of a running sandbox; the path (?path= or from the body) only inside the folders that
 * outlive a deep sleep. A sleeping sandbox: 409 with reason not_running (waking it is the caller's choice); one just
 * woken whose own Docker does not answer yet: 409 with reason docker_starting.
 */
export async function filesRoute(req: Request, run: (c: FilesCall) => Promise<Response>, opts: { path?: string | null } = {}): Promise<Response> {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  const url = new URL(req.url)
  const name = url.pathname.split('/')[2]
  try {
    const sandbox = await getOwnedSandbox(p, name)
    const raw = opts.path !== undefined ? opts.path : url.searchParams.get('path')
    const path = raw === null || raw === '' ? null : safePath(raw, fileRootsOf(name))
    if (sandbox.status !== 'running') {
      return Response.json({ error: 'The sandbox is not running: wake it to use its files', reason: 'not_running' }, { status: 409 })
    }
    return await run({ caller: p, name: sandbox.name, url, path })
  } catch (err) {
    throwSignIn(err)
    // Just woken: the container runs, its own Docker does not answer for a few seconds yet
    if (DOCKER_STARTING.has((err as { code?: string } | null)?.code ?? '')) {
      return Response.json({ error: "The sandbox's Docker is still starting: try again in a few seconds", reason: 'docker_starting' }, { status: 409 })
    }
    const away = dockerAway(err)
    if (away) return Response.json({ error: (err as Error).message }, { status: away })
    const msg = err instanceof Error ? err.message : String(err)
    const status = STATUS.find(([re]) => re.test(msg))?.[1] ?? 500
    if (status === 500) console.error('[files] %s:', name, err)
    return Response.json({ error: msg }, { status })
  }
}

/** A path the call must have (a removal or an upload never defaults to a folder). */
export function requirePath(c: FilesCall): string {
  if (!c.path) throw new Error('Give a path')
  return c.path
}

/** For a download's Content-Disposition: the name, ASCII-safe, and the UTF-8 one for browsers that read it. */
export function attachment(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]|["\\]/g, '_')
  return ascii === filename ? `attachment; filename="${filename}"` : `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`
}
