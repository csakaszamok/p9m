import http from 'node:http'
import https from 'node:https'
import type { Duplex } from 'node:stream'
import type Dockerode from 'dockerode'
import { CONNECT_MS, InnerError } from './carry'
import { inTurn, timed } from './pace'

/** The largest answer read (a list of some thousand containers), and how much of an error's text */
export const ANSWER_MAX = 8 * 1024 * 1024, ERROR_MAX = 64 * 1024
/** A question from its start to its answer's end, a stream until it begins; and how long nothing at all may come to a question */
export const DEADLINE_MS = 30_000, SILENT_MS = CONNECT_MS

type Callback = (err: unknown, data?: unknown) => void
type Codes = Record<string, unknown>
interface Context { isStream?: boolean; hijack?: boolean; openStdin?: boolean; statusCodes: Codes }
interface Modem {
  buildRequest(options: https.RequestOptions, context: Context, data: unknown, cb: Callback): void
  buildPayload(err: null, isStream: boolean, codes: Codes, openStdin: boolean | undefined, req: unknown, res: unknown, json: unknown, cb: Callback): void
}

/** Where the connections come from. stale: one of them failed, so the ones kept beside it are not to be trusted */
export interface Connections { agent(): https.Agent; stale(): void }

/** What went wrong with a connection, by its code alone: an error's text or fields could tell more than they should */
export function innerFault(name: string, why: 'refused' | 'tls', err: unknown): InnerError {
  return Object.assign(new InnerError(why, name), { cause: String((err as { code?: unknown } | null)?.code ?? 'closed') })
}

/** Gone while it was kept, before a byte of an answer */
const GONE = new Set(['ECONNRESET', 'EPIPE'])

/** An error's text, for docker-modem to put in its own: it joins them, and throws at what cannot be a text */
function errorText(json: unknown, body: Buffer): { message: string } {
  const { message, error } = (json && typeof json === 'object' ? json : {}) as { message?: unknown; error?: unknown }
  const said = [message, error, json, json && typeof json === 'object' && !Buffer.isBuffer(json) ? '' : body.toString()].find(v => typeof v === 'string' && v.trim() !== '')
  // Never empty: docker-modem would write "[object Object]" in its place
  return { message: said as string | undefined ?? 'it gave no reason' }
}

/**
 * Makes docker-modem's requests in its place. A sandbox's Docker belongs to the sandbox: root there can answer without
 * end, never, or with a redirect, which docker-modem would follow and could end this process with (it throws at an
 * address it does not know). So no redirect is followed, and an answer has a limit in size and time. What is asked for
 * as a stream (a followed log, a terminal) is handed on as it is once it begins, without a clock; only its error is read here.
 */
export function limitAnswers(docker: Dockerode, name: string, from: Connections, maxBytes = ANSWER_MAX): Dockerode {
  const modem = docker.modem as unknown as Modem
  const { buildPayload } = modem

  modem.buildRequest = (options, context, data, cb) => {
    if (data !== undefined && typeof data !== 'string' && !Buffer.isBuffer(data)) return cb(new Error('nothing is uploaded to a sandbox\'s Docker'))
    const question = !context.isStream && !context.hijack
    const signal = options.signal
    let req: http.ClientRequest | undefined
    let settled = false, again = question && options.method === 'GET'

    const done: Callback = (err, out) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      cb(err, out)
    }
    const fail = (err: unknown): void => {
      if (settled) return
      done(signal?.aborted ? signal.reason : err instanceof InnerError ? err : innerFault(name, /^(ERR_SSL_|EPROTO$)/.test(String((err as NodeJS.ErrnoException | null)?.code)) ? 'tls' : 'refused', err))
    }
    /** Ends its connection too: nothing more of it is read */
    const giveUp = (why: 'timeout' | 'too slow' | 'too long'): void => {
      if (why === 'timeout') from.stale()
      fail(new InnerError(why, name))
      req?.destroy()
    }
    const timer = setTimeout(() => giveUp('too slow'), DEADLINE_MS)

    const answer = (res: http.IncomingMessage): void => {
      const codes = context.statusCodes, ok = codes[String(res.statusCode)] === true
      // Docker opens a terminal by an upgrade, never by an answer
      if (ok && context.hijack) { fail(null); return void res.destroy() }
      if (ok && !question) return buildPayload.call(modem, null, true, codes, context.openStdin, req, res, null, done)
      const chunks: Buffer[] = [], max = ok ? maxBytes : ERROR_MAX
      let size = 0
      const whole = (): void => {
        // Called by an event: what is thrown here would end the process
        try {
          const body = Buffer.concat(chunks).subarray(0, max)
          let json: unknown = body
          try { json = timed(name, () => JSON.parse(body.toString()) as unknown) || body } catch { /* as docker-modem: what is no JSON stays a buffer */ }
          buildPayload.call(modem, null, false, codes, false, req, res, ok ? json : errorText(json, body), done)
        } catch (err) { fail(err) }
      }
      res.on('data', (c: Buffer) => {
        if (settled) return
        chunks.push(c)
        size += c.length
        if (size <= max) return
        if (ok) return giveUp('too long')
        whole() // an error's text: its beginning will do
        res.destroy()
      })
      res.on('end', () => { if (!settled) whole() })
      res.on('error', fail)
      res.on('close', () => fail(null)) // after 'end': settled already
    }

    const send = (): void => {
      let answered = false
      const r = req = https.request({ ...options, agent: from.agent() })
      if (question) r.setTimeout(SILENT_MS, () => giveUp('timeout'))
      r.on('response', res => { answered = true; answer(res) })
      if (context.hijack) r.on('upgrade', (_res, socket: Duplex, head: Buffer) => {
        answered = true
        if (settled) return void socket.destroy()
        if (head.length) socket.unshift(head)
        done(null, socket)
      })
      r.on('error', (err: NodeJS.ErrnoException) => {
        if (settled || r !== req) return
        if (r.reusedSocket) from.stale()
        // A kept connection its other end had closed meanwhile. A read may be asked twice, and only a read
        if (!(again && r.reusedSocket && !answered && !signal?.aborted && GONE.has(String(err.code)))) return fail(err)
        again = false
        try { send() } catch (e) { fail(e) }
      })
      r.on('close', () => { if (r === req && !answered) fail(null) })
      if (data !== undefined) r.write(data)
      if (!context.openStdin) r.end()
    }
    const start = (): void => {
      if (settled) return // given up while it waited
      try { send() } catch (err) { fail(err) }
    }
    if (!question) return start()
    signal?.addEventListener('abort', () => fail(null), { once: true })
    inTurn(name, start)
  }
  return docker
}
