import dns from 'node:dns'
import http from 'node:http'
import { KEYS_NAME } from '../egress/envoyConfig'
import { forward, GITHUB, say, type Connect } from './forward'
import { askOf } from './request'
import type { Store } from './store'
import { WHO_ANSWER, type Api, type WebOps, type Which } from './wire'

export const SETUP_LINE = `git config --global url."http://${KEYS_NAME}/github/".insteadOf https://github.com/`
const HOW = `Git reads GitHub through here, with the token this sandbox's owner gave in Purgatorium, if they gave one. Set it up once:\n${SETUP_LINE}`

export interface Limits { all: number; each: number }

/**
 * http://keys.p9m, as the sandboxes see it through their gateways (services/egress/envoyConfig.ts). Who asks is the
 * gateway's address on egress-net and nothing in the request. A repository that is not on the sandbox's list goes on without
 * the token: the sandbox may reach GitHub by itself too, and its firewall is asked for that here as well.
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

  async function handle(req: http.IncomingMessage, res: http.ServerResponse, ip: string): Promise<void> {
    const index = req.url === '/' && req.method === 'GET'
    const ask = index ? null : askOf(req.method ?? '', req.url ?? '')
    if (ask && 'error' in ask) return void say(res, ask.status, ask.error)
    let address = ''
    if (ask) { try { address = await lookup(GITHUB.host) } catch { return void say(res, 502, `${GITHUB.host} could not be looked up`) } }
    let w: (Which & { allowed: boolean }) | null
    try { w = await who(ip, ask && { ...GITHUB, address }) } catch { return void say(res, 503, 'Purgatorium does not say just now whose request this is: try again') }
    if (!w) return void say(res, 403, 'Only for a sandbox')
    if (!ask) return void say(res, 200, `${HOW}\n\nWith a token: ${o.store.github(w)?.repos.join(', ') || 'no repository'}`)
    if (!w.allowed) return void say(res, 403, `The firewall of this sandbox does not let it reach ${GITHUB.host}: its owner allows it on the Outgoing tab in Purgatorium`)
    const token = o.store.githubToken(w, ask.repo)
    const status = await forward(ask, token, address, req, res, o.connect)
    log(`${w.name} github ${ask.repo} read ${token === null ? 'without a token' : 'with its token'}: ${status}`)
  }

  const server = http.createServer({ maxHeaderSize: 16 * 1024, headersTimeout: 10_000, requestTimeout: 0 }, (req, res) => {
    const ip = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '')
    const n = busy.get(ip) ?? 0
    if (all >= limits.all || n >= limits.each) { req.resume(); return void say(res, 429, 'Too many requests at once: try again') }
    all++
    busy.set(ip, n + 1)
    res.once('close', () => { all--; const left = busy.get(ip)! - 1; if (left) busy.set(ip, left); else busy.delete(ip) })
    handle(req, res, ip).catch(err => {
      // Its name alone: the text of an error can quote what was sent
      log(`a request failed: ${err instanceof Error ? err.name : 'error'}`)
      say(res, 500, 'This did not work')
    })
  })
  // A client that sends nothing more keeps no place
  server.timeout = 6 * 60_000
  server.maxConnections = 1024
  return server
}
