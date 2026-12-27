import fs from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import path from 'node:path'
import { takeProof } from './login/context'

/**
 * The admin scripts' way to the web (clone-sandbox.mjs, export-app.mjs, restore-backups.mjs, pause.mjs, sign-out-all.mjs, certificates.mjs, sbx.mjs): they run in p9m-executor,
 * which has no network and no secret of the sign-in, so the web listens for them on a Unix socket in a volume only
 * the two of them mount (read-only in the executor). What comes on it with the admin's proof is the admin's, but only
 * the routes the scripts use: anything else is refused before any route sees it. The scripts have the proof from
 * p9m-login (its socket for them is in the executor alone), and the executor checks it. Whoever is in the executor can
 * do these anyway: it holds Docker and the sandbox folders.
 */

export const SCRIPT_SOCKET = (env: NodeJS.ProcessEnv = process.env): string => env.P9M_WEB_SOCKET ?? '/run/p9m-web/web.sock'

// A sandbox's full name (services/naming.ts: the prefix, a dash, a raw name of up to 63): no dot or slash, so no path climbs out
const NAME = '[a-z0-9][a-z0-9_-]{0,127}'
/** Method and path (no query) of each route a script calls */
export const SCRIPT_ROUTES: ReadonlyArray<[string, RegExp]> = [
  ['POST', /^\/sandboxes$/],
  ['GET', new RegExp(`^/sandboxes/${NAME}$`)],
  ['GET', new RegExp(`^/sandboxes/${NAME}/ports$`)],
  ['PUT', new RegExp(`^/sandboxes/${NAME}/ports$`)],
  // Which sandbox has the folder (sbx.mjs)
  ['GET', new RegExp(`^/sandboxes/${NAME}/mounts$`)],
  ['POST', new RegExp(`^/sandboxes/${NAME}/(copy-claim|start|stop|keep-awake)$`)],
  ['POST', /^\/audit\/events$/],
  // What a copy's owner may have (clone-sandbox.mjs copyOwner): the egress settings are the web's
  ['GET', /^\/egress\/settings$/],
  // Stopping and starting the whole server (pause.mjs), and a new admin password (sign-out-all.mjs)
  ['GET', /^\/sandboxes$/],
  ['POST', /^\/(pause|resume)$/],
  ['POST', /^\/users\/sign-out-all$/],
  // The way back in without a client certificate (certificates.mjs)
  ['PUT', /^\/certificates\/required$/],
]

export function scriptAllowed(method: string | undefined, url: string | undefined): boolean {
  const p = (url ?? '').split('?')[0]
  return SCRIPT_ROUTES.some(([m, re]) => m === method && re.test(p))
}

type Handle = (req: IncomingMessage, res: ServerResponse, internal: boolean, scriptProof?: string) => Promise<void>

/**
 * Listens when its folder is there (the docker-compose.yml of 0.24.0 mounts it); else says so and does nothing. Each
 * request is who its proof says: its Authorization and cookies are dropped, and without a proof it is nobody's.
 */
export async function startScriptSocket(handle: Handle, o: { path?: string; log?: (s: string) => void } = {}): Promise<Server | null> {
  const at = o.path ?? SCRIPT_SOCKET()
  const log = o.log ?? (s => console.log(s))
  if (!fs.existsSync(path.dirname(at))) { log(`[scripts] no socket for the admin scripts: ${path.dirname(at)} is not there (a docker-compose.yml from before 0.24.0?)`); return null }
  fs.rmSync(at, { force: true })
  const server = createServer((req, res) => {
    if (!scriptAllowed(req.method, req.url)) { res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'not a route the admin scripts use' })); return }
    delete req.headers.cookie
    delete req.headers.authorization
    // Never a forwarded address: the scripts are on this host
    delete req.headers['x-forwarded-for']; delete req.headers['x-real-ip']
    void handle(req, res, false, takeProof(req))
  })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(at, () => { server.off('error', reject); resolve() }) })
  if (process.platform !== 'win32') fs.chmodSync(at, 0o600)
  log(`[scripts] listening for the admin scripts on ${at}`)
  return server
}
