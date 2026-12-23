import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Readable } from 'node:stream'
import Dockerode from 'dockerode'
import { limitAnswers, ERROR_MAX } from '../../services/innerDocker'

// A sandbox's Docker is the sandbox's own: root there can put anything on that port
const CHUNK = Buffer.alloc(64 * 1024, 'x')
let server: http.Server, sent = 0, closed = 0
const flood = (res: http.ServerResponse) => {
  sent = 0
  const more = () => { while (!res.destroyed && res.write(CHUNK)) sent += CHUNK.length }
  res.on('drain', more); res.on('close', () => { closed++ }); more()
}
const docker = (limits = {}) => limitAnswers(new Dockerode({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, protocol: 'http' }), { maxBytes: 1024 * 1024, deadlineMs: 400, ...limits })

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const p = req.url!.split('?')[0]
    if (p === '/containers/json') return res.end('[{"Id":"abc"}]')
    if (p === '/volumes') return flood(res)
    if (p === '/info') { res.write('{'); const t = setInterval(() => res.write(' '), 20); res.on('close', () => { clearInterval(t); closed++ }); return }
    if (p === '/version') { res.write('{"a":'); return void setTimeout(() => res.destroy(), 20) }
    if (p === '/containers/no/json') { res.statusCode = 404; return res.end('{"message":"No such container: no"}') }
    if (p === '/containers/bad/json' || p === '/containers/bad/logs' || p === '/exec/bad/start') { res.statusCode = 500; return flood(res) }
    if (p === '/containers/ok/logs') { res.write('first\n'); return void setTimeout(() => res.end('last\n'), 600) }
    res.statusCode = 204; res.end()
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
})
afterAll(() => { server.closeAllConnections(); server.close() })

describe("limitAnswers: what a sandbox's own Docker answers", () => {
  it('an ordinary answer and an error are as before', async () => {
    expect(await docker().listContainers()).toMatchObject([{ Id: 'abc' }])
    await expect(docker().getContainer('no').inspect()).rejects.toMatchObject({ statusCode: 404, reason: 'no such container', message: expect.stringContaining('No such container: no') })
    await expect(docker().getContainer('x').start()).resolves.toBeDefined()
  })
  it('one without end is cut off at the limit, and its connection closed', async () => {
    const before = closed
    await expect(docker().listVolumes()).rejects.toThrow(/too large/)
    await expect.poll(() => closed).toBe(before + 1)
    expect(sent).toBeLessThan(16 * 1024 * 1024)
  })
  it('an error without end, too: also of a followed log and a terminal', async () => {
    const bad = docker().getContainer('bad')
    for (const ask of [() => bad.inspect(), () => bad.logs({ follow: true, stdout: true }), () => docker().getExec('bad').start({ hijack: true, stdin: true })]) {
      const err = await ask().then(() => null, (e: Error & { statusCode?: number }) => e)
      expect(err?.statusCode).toBe(500)
      expect(err!.message.length).toBeLessThan(ERROR_MAX + 200)
    }
  })
  it('one that drips on is given up after the deadline', async () => {
    const before = closed
    await expect(docker().info()).rejects.toThrow(/took too long/)
    await expect.poll(() => closed).toBe(before + 1)
  })
  it('one that breaks off is an error, not half an answer', async () => {
    await expect(docker({ deadlineMs: 5000 }).version()).rejects.toThrow()
  })
  it('a followed log has neither limit', async () => {
    const s = await docker({ maxBytes: 4 }).getContainer('ok').logs({ follow: true, stdout: true }) as unknown as Readable
    let text = ''
    for await (const c of s) text += c
    expect(text).toBe('first\nlast\n')
  })
})
