/**
 * SPIKE, not for release: the p9m socket of the Docker filter as a pass-through that writes down what Purgatorium,
 * compose and the docker CLI really ask of Docker. Every call passes. One log line per distinct call shape, and for
 * JSON bodies one per distinct body (names, ids and addresses normalised; environment, commands and label values cut).
 */
import http from 'node:http'
import net from 'node:net'
import crypto from 'node:crypto'
import type { Duplex } from 'node:stream'

type Log = (line: string) => void
const MAX_BODY = 4 * 1024 * 1024
const seen = new Set<string>()

function shape(url: string): { path: string; query: string } {
  const q = url.indexOf('?')
  const path = (q < 0 ? url : url.slice(0, q)).replace(/^\/v\d+\.\d+(?=\/)/, '')
    .replace(/^\/(containers|exec|networks|volumes)\/(?!json$|create$|prune$)[^/]+/, '/$1/{id}')
    .replace(/^\/images\/(?!json$|create$|load$|prune$).+\/json$/, '/images/{ref}/json')
  const names = q < 0 ? [] : [...new URLSearchParams(url.slice(q + 1)).keys()].sort()
  return { path, query: names.join(',') }
}

const SECRET_KEYS = new Set(['Env', 'Cmd', 'Entrypoint', 'Test'])
function redact(value: unknown, key = ''): unknown {
  if (SECRET_KEYS.has(key)) return Array.isArray(value) ? `[${value.length}]` : value === null ? null : typeof value
  if (key === 'Labels' && value && typeof value === 'object') return Object.keys(value as object).sort()
  if (Array.isArray(value)) return value.map(v => redact(v))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value as object).map(([k, v]) => [k, redact(v, k)]))
  if (typeof value === 'string') {
    return value.replace(/\b[0-9a-f]{12,64}\b/g, 'HEX').replace(/\b\d+\.\d+\.\d+\.\d+(\/\d+)?\b/g, 'IP')
      .replace(/p9m-[a-z0-9][a-z0-9-]*?(?=_|-frps\b|-socat\b|-dns\b|\/|$|:)/g, 'p9m-X')
  }
  return value
}

function once(log: Log, line: string): void {
  const key = crypto.createHash('sha1').update(line).digest('hex')
  if (seen.has(key) || seen.size > 3000) return
  seen.add(key)
  log(line)
}

export function recordHandler(upstream: string, log: Log) {
  return (req: http.IncomingMessage, res: http.ServerResponse): void => {
    const { path, query } = shape(req.url ?? '')
    const json = /json/.test(String(req.headers['content-type'] ?? ''))
    const chunks: Buffer[] = []
    let size = 0
    const up = http.request({ socketPath: upstream, method: req.method, path: req.url, headers: { ...req.headers, host: 'docker' }, agent: false }, answer => {
      once(log, `rec ${req.method} ${path} q=${query} -> ${answer.statusCode}`)
      res.writeHead(answer.statusCode ?? 502, answer.rawHeaders)
      res.flushHeaders()
      answer.pipe(res)
      answer.on('error', () => res.destroy())
    })
    up.on('error', () => { if (!res.headersSent) { res.writeHead(502); res.end() } else res.destroy() })
    req.on('data', (c: Buffer) => { if (json && size < MAX_BODY) { chunks.push(c); size += c.length } })
    req.on('end', () => {
      if (!json || !size) return
      try { once(log, `rec-body ${req.method} ${path} ${JSON.stringify(redact(JSON.parse(Buffer.concat(chunks).toString('utf8'))))}`) }
      catch { once(log, `rec-body ${req.method} ${path} not-json ${size}`) }
    })
    req.pipe(up)
    res.on('close', () => up.destroy())
  }
}

/** attach and exec start: the request as it came, then bytes both ways. */
export function recordUpgrade(upstream: string, log: Log) {
  return (req: http.IncomingMessage, socket: Duplex, head: Buffer): void => {
    const { path, query } = shape(req.url ?? '')
    once(log, `rec-upgrade ${req.method} ${path} q=${query} upgrade=${String(req.headers.upgrade)} length=${String(req.headers['content-length'] ?? '-')}`)
    const up = net.connect(upstream)
    up.on('error', () => socket.destroy())
    socket.on('error', () => up.destroy())
    const lines = [`${req.method} ${req.url} HTTP/1.1`]
    for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`)
    up.write(lines.join('\r\n') + '\r\n\r\n')
    if (head.length) up.write(head)
    socket.pipe(up)
    up.pipe(socket)
  }
}
