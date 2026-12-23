import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, expect, it, vi } from 'vitest'
import { answerWith, goneSignal } from '../../services/webAnswer'

let server: http.Server
afterEach(async () => { vi.restoreAllMocks(); server.closeAllConnections(); await new Promise(r => server.close(r)) })

/** A server whose route waits for `route`, with a request that has the signal; every signal is in `signals` */
async function serve(route: (signal: AbortSignal) => Promise<Response>) {
  const signals: AbortSignal[] = [], done: Array<Promise<void>> = []
  server = http.createServer((req, res) => {
    done.push(answerWith(req, res, { log: ['[test]'], body: () => 'error' }, async () => {
      const r = new Request('http://localhost/', { signal: goneSignal(res) })
      signals.push(r.signal)
      return { response: await route(r.signal) }
    }))
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  return { signals, done, port: (server.address() as AddressInfo).port }
}

it('a client that goes away ends its request, and that is no error in the log', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  const s = await serve(signal => new Promise((_, no) => { signal.addEventListener('abort', () => no(signal.reason)) }))
  const c = http.get({ port: s.port, host: '127.0.0.1' }).on('error', () => {})
  await vi.waitFor(() => expect(s.signals).toHaveLength(1))
  expect(s.signals[0].aborted).toBe(false)
  c.destroy()
  await vi.waitFor(() => expect(s.signals[0].aborted).toBe(true))
  await s.done[0]
  expect(errors).not.toHaveBeenCalled()
})

it('a client that had left before the signal was made: ended at once', async () => {
  let res!: http.ServerResponse
  server = http.createServer((_req, r) => { res = r })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const c = http.get({ port: (server.address() as AddressInfo).port, host: '127.0.0.1' }).on('error', () => {})
  await vi.waitFor(() => expect(res).toBeDefined())
  c.destroy()
  await vi.waitFor(() => expect(res.destroyed).toBe(true))
  await new Promise(r => setTimeout(r, 20))
  expect(goneSignal(res).aborted).toBe(true)
})

it('one that was answered is not ended', async () => {
  const s = await serve(async () => new Response('ok'))
  expect(await (await fetch(`http://127.0.0.1:${s.port}/`)).text()).toBe('ok')
  await s.done[0]
  server.closeAllConnections()
  await new Promise(r => setTimeout(r, 50))
  expect(s.signals[0].aborted).toBe(false)
})
