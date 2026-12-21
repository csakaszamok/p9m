// The admin scripts' way to Purgatorium's web, from p9m-executor (no network there): a Unix socket the web listens
// on for them, which takes only the routes they use and makes each request the admin's (services/scriptSocket.ts).
import http from 'node:http'

export const WEB_SOCKET = () => process.env.P9M_WEB_SOCKET ?? '/run/p9m-web/web.sock'

/** One request: its status and its JSON answer ({} when it has none). A request that gets no answer in timeoutMs fails */
export function web(method, url, body, { socket = WEB_SOCKET(), timeoutMs = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body)
    const req = http.request({
      socketPath: socket, method, path: url,
      headers: { host: 'p9m', ...(data === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }) },
    }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => {
        let json = {}
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { /* not JSON */ }
        resolve({ status: res.statusCode ?? 0, json })
      })
      res.on('error', reject)
    })
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`no answer in ${timeoutMs / 1000} s`)))
    req.on('error', err => reject(err.code === 'ENOENT' || err.code === 'ECONNREFUSED'
      ? new Error(`Purgatorium's web is not listening on ${socket}: run this in the p9m-executor container of 0.24.0 or later, with p9m running`)
      : err))
    req.end(data)
  })
}
