import dns from 'node:dns'
import http from 'node:http'
import { KEYS_NAME } from '../egress/envoyConfig'
import { forward, GITHUB, say, type Connect } from './forward'
import { addressText, callOf, forwardP9m, judged, p9mPath } from './p9m'
import { askOf } from './request'
import type { KeyView, Store } from './store'
import { forwardWeb, webPath, webTarget } from './webService'
import { WHO_ANSWER, type Api, type Pushed, type WebOps, type Which } from './wire'

export const SETUP_LINE = `git config --global url."http://${KEYS_NAME}/github/".insteadOf https://github.com/`
const HOW = `Git reads GitHub through here, with the token this sandbox's owner gave in Purgatorium, if they gave one. Set it up once:\n${SETUP_LINE}`

/** What is here for a sandbox, as http://keys.p9m/ tells it */
function indexOf(keys: KeyView[]): string {
  const at = `http://${KEYS_NAME}`
  const lines = (kind: KeyView['kind'], of: (k: KeyView) => string) => keys.filter(k => k.kind === kind).map(k => `\n  ${of(k)}`).join('') || ' none'
  return [HOW,
    `GitHub, with a token:${lines('github', k => k.kind === 'github' ? k.repos.map(r => `${r.repo} (${r.write ? 'read and write' : 'read'})`).join(', ') : '')}`,
    `Web services, the token is put on outside:${lines('web', k => k.kind === 'web' ? `${at}/web/${k.name}/ is ${k.address}/` : '')}`,
    `Other p9m servers:${lines('p9m', k => k.kind === 'p9m' ? `${at}/p9m/${k.name} (MCP: /mcp after it): the sandbox ${k.sandbox} at ${k.address}` : '')}`,
    `Secrets this sandbox may read:${lines('plain', k => `${at}/secret/${k.name}`)}`].join('\n\n')
}

export interface Limits { all: number; each: number }

/**
 * http://keys.p9m, as the sandboxes see it through their gateways (services/egress/envoyConfig.ts). Who asks is the
 * gateway's address on egress-net and nothing in the request. A repository that is not on the sandbox's list goes on without
 * the token: the sandbox may reach GitHub by itself too, and its firewall is asked for that here as well. A push goes on only to a
 * repository its owner gave for writing, whatever the token could do. What is in one is not looked at: which branch, whether
 * it is forced or deleted, is between git and GitHub.
 */
export function keysServer(o: {
  store: Store; web: Api<WebOps>; lookup?: (host: string) => Promise<string>; connect?: Connect; limits?: Limits; log?: (line: string) => void
}): http.Server {
  const limits = o.limits ?? { all: 128, each: 8 }
  const lookup = o.lookup ?? (async host => (await dns.promises.lookup(host, { family: 4 })).address)
  const log = o.log ?? (line => console.log(`[keys] ${line}`))
  const busy = new Map<string, number>()
  let all = 0

  async function who(ip: string, reach: WebOps['who']['in']['reach']): Promise<WebOps['who']['out']> {
    const answer = WHO_ANSWER(await o.web.call('who', { ip, reach }), 'who')
    if (!answer.ok) throw new Error(answer.rule)
    return answer.value
  }

  /** For the audit log; the push does not wait for it */
  function told(w: Which, repo: string, result: string): void {
    const p: Pushed = { name: w.name, owner: w.owner, created: w.created, repo, result }
    o.web.call('pushed', p).catch(() => log(`${w.name} github ${repo} push (${result}): not in the audit log, the web did not take it`))
  }

  const UNSAID = 'Purgatorium does not say just now whose request this is: try again'

  /** /p9m/<entry>/…: a call to another p9m server, with the token the owner gave for it */
  async function toServer(req: http.IncomingMessage, res: http.ServerResponse, ip: string, { entry, rest }: { entry: string; rest: string }): Promise<void> {
    let w: Which | null
    try { w = await who(ip, null) } catch { return void say(res, 503, UNSAID) }
    if (res.destroyed) return
    if (!w) return void say(res, 403, 'Only for a sandbox')
    const e = o.store.find(w, 'p9m', entry)
    if (!e) return void say(res, 404, "No p9m server of that name is here for this sandbox. Its owner gives it under Keys in Purgatorium, and ticks this sandbox there")
    const call = callOf(req.method ?? '', rest, e.sandbox)
    if ('error' in call) return void say(res, call.status, call.error)
    let where: Awaited<ReturnType<typeof judged>>
    try { where = await judged(e.server, { lookup }, async (s, address) => (await who(ip, { ...s, address }))?.allowed === true) } catch { return void say(res, 503, UNSAID) }
    if ('error' in where) return void say(res, where.status, where.error)
    if (res.destroyed) return
    const taken = new AbortController()
    const done = o.store.use(w, e, () => taken.abort())
    if (!done) return void say(res, 409, 'This entry was changed just now: try again')
    const status = await forwardP9m(call, { server: e.server, address: where.address, token: e.token, certificate: e.certificate }, req, res, o.connect, taken.signal).finally(done)
    log(`${w.name} p9m ${entry} (${addressText(e.server)}) ${call.mcp ? 'mcp' : req.method}: ${taken.signal.aborted ? 'ended, its owner took that away' : status}`)
  }

  /** /web/<name>/…: a call to any web service, with the token the owner gave for it */
  async function toWeb(req: http.IncomingMessage, res: http.ServerResponse, ip: string, { name, rest }: { name: string; rest: string }): Promise<void> {
    let w: Which | null
    try { w = await who(ip, null) } catch { return void say(res, 503, UNSAID) }
    if (res.destroyed) return
    if (!w) return void say(res, 403, 'Only for a sandbox')
    const k = o.store.find(w, 'web', name)
    if (!k) return void say(res, 404, 'No web service of that name is here for this sandbox. Its owner gives it under Keys in Purgatorium, and ticks this sandbox there')
    const target = webTarget(k.path, rest)
    if ('error' in target) return void say(res, target.status, target.error)
    let where: Awaited<ReturnType<typeof judged>>
    try { where = await judged(k.server, { lookup }, async (s, address) => (await who(ip, { ...s, address }))?.allowed === true) } catch { return void say(res, 503, UNSAID) }
    if ('error' in where) return void say(res, where.status, where.error)
    if (res.destroyed) return
    const taken = new AbortController()
    const done = o.store.use(w, k, () => taken.abort())
    if (!done) return void say(res, 409, 'This key was changed just now: try again')
    const status = await forwardWeb(k, name, target.path, where.address, req, res, o.connect, taken.signal).finally(done)
    // Not its path: some services have a secret in it
    log(`${w.name} web ${name} (${addressText(k.server)}) ${req.method}: ${taken.signal.aborted ? 'ended, its owner took that away' : status}`)
  }

  /** /secret/<name>: one that is no web service's, which the sandbox gets to see. Its owner was told so */
  async function toSecret(req: http.IncomingMessage, res: http.ServerResponse, ip: string, name: string): Promise<void> {
    if (req.method !== 'GET') return void say(res, 405, 'GET only')
    let w: Which | null
    try { w = await who(ip, null) } catch { return void say(res, 503, UNSAID) }
    if (!w) return void say(res, 403, 'Only for a sandbox')
    const k = o.store.find(w, 'plain', name)
    const done = k && o.store.use(w, k, () => {})
    if (!k || !done) return void say(res, 404, 'No secret of that name is here for this sandbox. Its owner gives it under Keys in Purgatorium, and ticks this sandbox there')
    done()
    log(`${w.name} secret ${name}: given`)
    if (!res.destroyed) res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }).end(k.value)
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse, ip: string): Promise<void> {
    const other = p9mPath(req.url ?? '')
    if (other) return toServer(req, res, ip, other)
    const web = webPath(req.url ?? '')
    if (web) return toWeb(req, res, ip, web)
    const secret = /^\/secret\/([a-z0-9-]{1,32})$/.exec(req.url ?? '')
    if (secret) return toSecret(req, res, ip, secret[1])
    const index = req.url === '/' && req.method === 'GET'
    const ask = index ? null : askOf(req.method ?? '', req.url ?? '')
    if (ask && 'error' in ask) return void say(res, ask.status, ask.error)
    let address = ''
    if (ask) { try { address = await lookup(GITHUB.host) } catch { return void say(res, 502, `${GITHUB.host} could not be looked up`) } }
    // Whoever asked may have left meanwhile: then nobody else is asked for it
    if (res.destroyed) return
    let w: (Which & { allowed: boolean }) | null
    try { w = await who(ip, ask && { ...GITHUB, address }) } catch { return void say(res, 503, UNSAID) }
    if (res.destroyed) return
    if (!w) return void say(res, 403, 'Only for a sandbox')
    if (!ask) return void say(res, 200, indexOf(o.store.of(w)))
    if (!w.allowed) return void say(res, 403, `The firewall of this sandbox does not let it reach ${GITHUB.host}: its owner allows it on the Outgoing tab in Purgatorium`)
    const access = o.store.githubAccess(w, ask.repo)
    if (ask.write && access !== 'write') {
      log(`${w.name} github ${ask.repo} push: refused`)
      told(w, ask.repo, 'refused')
      return void say(res, 403, `Purgatorium does not let this sandbox push to ${ask.repo}: ${access ? 'it is there for reading only' : 'it is not on the list'}. Its owner puts it under "Read and write" for a key of this sandbox, under Keys in Purgatorium; the token needs Contents: Read and write at GitHub`)
    }
    const taken = new AbortController()
    const { token, done } = o.store.useGithub(w, ask.repo, ask.write, () => taken.abort())
    const { status, github, sent } = await forward(ask, token, address, req, res, o.connect, taken.signal).finally(done)
    log(`${w.name} github ${ask.repo} ${ask.write ? 'push' : 'read'} ${token === null ? 'without a token' : 'with its token'}: ${taken.signal.aborted ? 'ended, its owner took that away' : status}`)
    if (!ask.write) return
    const pack = req.method === 'POST'
    if (github === 200) {
      // git asks with an empty question (0000) before a large push: that is none yet
      if (pack && sent > 4) told(w, ask.repo, 'sent')
    } else if (github !== null) told(w, ask.repo, `GitHub ${github}`)
    else if (pack) told(w, ask.repo, 'broken off')
  }

  const server = http.createServer({ maxHeaderSize: 16 * 1024, headersTimeout: 10_000, requestTimeout: 0 }, (req, res) => {
    const ip = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '')
    const n = busy.get(ip) ?? 0
    if (all >= limits.all || n >= limits.each) { req.resume(); return void say(res, 429, 'Too many requests at once: try again') }
    all++
    busy.set(ip, n + 1)
    const over = new Promise<void>(r => res.once('close', () => r()))
    const handled = handle(req, res, ip).catch(err => {
      // Its name alone: the text of an error can quote what was sent
      log(`a request failed: ${err instanceof Error ? err.name : 'error'}`)
      say(res, 500, 'This did not work')
    })
    // Both: a client that left is still being looked up, and its place is not another's until that is over
    void Promise.all([over, handled]).then(() => { all--; const left = busy.get(ip)! - 1; if (left) busy.set(ip, left); else busy.delete(ip) })
  })
  // A client that sends nothing more keeps no place
  server.timeout = 6 * 60_000
  server.maxConnections = 1024
  return server
}
