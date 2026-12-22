// The admin scripts' way to Purgatorium's web, from p9m-executor (no network there): a Unix socket the web listens
// on for them, which takes only the routes they use (services/scriptSocket.ts). Each request carries a proof that it is
// the admin's, from p9m-login's socket for the scripts, which only p9m-executor mounts; the executor checks it.
import http from 'node:http'

export const WEB_SOCKET = () => process.env.P9M_WEB_SOCKET ?? '/run/p9m-web/web.sock'
export const LOGIN_SOCKET = () => process.env.P9M_LOGIN_SCRIPTS_SOCKET || '/run/p9m-login-scripts/scripts.sock'

/** No proof was given, so the web was not asked and nothing was done. */
export class NoProof extends Error {}

/** One request on a socket: its status and its text */
function send(socketPath, method, path, body, { headers = {}, timeoutMs = 0, signal } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body)
    const failed = err => reject(signal?.aborted ? signal.reason : err)
    const req = http.request({
      socketPath, method, path, signal,
      headers: { host: 'p9m', ...headers, ...(data === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }) },
    }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }))
      res.on('error', failed)
    })
    if (timeoutMs > 0) req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error(`no answer in ${timeoutMs / 1000} s`), { code: 'NO_ANSWER' })))
    req.on('error', failed)
    req.end(data)
  })
}

const NOT_THERE = ['ENOENT', 'ECONNREFUSED']
const asRoot = socket => `${socket} is not open to this user: run this as docker compose exec p9m-executor does, as root`
const jsonOf = text => { try { return JSON.parse(text) ?? {} } catch { return {} } }

/**
 * A proof that this is the admin's: it holds for a minute, so each call has a new one. Why there is none is said for
 * the person at the terminal; what p9m-login answered is not repeated.
 */
export async function scriptProof({ socket = LOGIN_SOCKET(), timeoutMs = 10_000, signal } = {}) {
  let r
  try { r = await send(socket, 'POST', '/v1/scriptProof', {}, { timeoutMs, signal }) } catch (err) {
    const look = 'docker compose logs p9m-login says what is wrong'
    if (signal?.aborted) throw new NoProof(err instanceof Error ? err.message : String(err))
    if (NOT_THERE.includes(err.code)) throw new NoProof(`p9m-login is not listening on ${socket}: run this in the p9m-executor container of 0.26.0 or later, with p9m-login running (${look})`)
    if (err.code === 'EACCES') throw new NoProof(asRoot(socket))
    if (err.code === 'NO_ANSWER') throw new NoProof(`p9m-login did not answer in ${timeoutMs / 1000} s (${look})`)
    throw new NoProof(`p9m-login gave no proof: ${err.code ?? err.message} (${look})`)
  }
  const { proof } = jsonOf(r.text)
  // As a header carries it; anything else is not one
  if (r.status !== 200 || typeof proof !== 'string' || !/^[\x20-\x7e]+$/.test(proof)) throw new NoProof(`p9m-login gave no proof (${r.status}): docker compose logs p9m-login says what is wrong`)
  return proof
}

/**
 * One request: its status and its JSON answer ({} when it has none). With timeoutMs, a request quiet that long fails;
 * without, it waits as long as the web works on it (a stop waits for the sandbox's probes in flight: minutes at worst).
 * Throws NoProof when p9m-login gives none. One the executor did not take is not sent again: part of it may be done.
 */
export async function web(method, url, body, { socket = WEB_SOCKET(), timeoutMs = 0, signal } = {}) {
  const proof = await scriptProof({ signal, ...(timeoutMs > 0 ? { timeoutMs } : {}) })
  let r
  try { r = await send(socket, method, url, body, { headers: { 'x-p9m-proof': proof }, timeoutMs, signal }) } catch (err) {
    if (NOT_THERE.includes(err?.code)) throw new Error(`Purgatorium's web is not listening on ${socket}: run this in the p9m-executor container of 0.24.0 or later, with p9m running`)
    if (err?.code === 'EACCES') throw new Error(asRoot(socket))
    throw err
  }
  const json = jsonOf(r.text)
  if (r.status === 401) json.error = "Purgatorium did not take this script's proof (it holds for a minute): look how far this got, then run it again. If it stays so, docker compose logs p9m p9m-login p9m-executor says why"
  if (r.status === 503 && /^Sign-in is not available/.test(json.error)) json.error += ' If it stays so, docker compose logs p9m-login p9m-executor says why'
  return { status: r.status, json }
}
