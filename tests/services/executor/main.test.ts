import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { setAuditWriterForTests } from '../../../services/audit'
import { useRangesStore } from '../../../services/egress/ranges'
import { createSocketExecutor } from '../../../services/executor/client'
import { systemCaller } from '../../../services/executor/index'
import { socketPath, startExecutor, type Running } from '../../../services/executor/main'
import type { Caller } from '../../../services/executor/types'
import { testProofs } from '../../helpers/proofs'
import { testSocket } from '../../helpers/testSocket'

const { proofs, proofFor } = testProofs()
const ADMIN: Caller = { sub: 'admin', role: 'admin', via: 'admin-token' }
let running: Running | null = null
beforeEach(() => { vi.stubEnv('P9M_INNER_SOCKET', '/nowhere/inner.sock') })
afterEach(async () => { await running?.close(); running = null; useRangesStore(null); setAuditWriterForTests(null); vi.unstubAllEnvs(); vi.restoreAllMocks() })

function dataDir() {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-main-'))
  vi.stubEnv('EXECUTOR_DATA_DIR', path.join(data, 'executor'))
  vi.stubEnv('AUDIT_DIR', path.join(data, 'executor', 'audit'))
  return data
}

describe("the executor's entry point", () => {
  it('the socket path: EXECUTOR_SOCKET, else /run/p9m-executor/executor.sock', () => {
    expect(socketPath({})).toBe('/run/p9m-executor/executor.sock')
    expect(socketPath({ EXECUTOR_SOCKET: '/x/e.sock' })).toBe('/x/e.sock')
  })

  it('leaves data/ alone (p9m-executor-data copies), answers on its socket, keeps its own log, and checks every call', async () => {
    const data = dataDir()
    fs.writeFileSync(path.join(data, 'registry-gc.json'), '{}')
    const at = testSocket()
    running = await startExecutor({ path: at, background: false, proofs, engine: async () => {} })
    expect(fs.existsSync(path.join(data, 'executor', 'registry-gc.json'))).toBe(false)
    // Whose the names are is known before anybody can ask for one
    expect(JSON.parse(fs.readFileSync(path.join(data, 'executor', 'name-owners.json'), 'utf8'))).toMatchObject({ names: {} })
    const exec = createSocketExecutor({ path: at, proofFor })
    // audit.event is the admin's; a user is refused before any handler runs
    await exec.call(ADMIN, 'audit.event', { event: { action: 'backup.restore', outcome: 'ok', channel: 'api', actor: { sub: 'admin' } } })
    await expect(exec.call({ sub: 'u@x.test', role: 'user', via: 'token' }, 'audit.event', { event: { action: 'backup.restore', outcome: 'ok', channel: 'api', actor: { sub: 'admin' } } })).rejects.toMatchObject({ status: 403 })
    const drained = await exec.call(systemCaller('audit'), 'audit.drain', { after: { boot: 'none', seq: 0 } })
    expect(drained.events.map(e => e.action)).toEqual(['backup.restore', 'executor.audit.event', 'executor.audit.event'])
    expect(fs.readdirSync(path.join(data, 'executor', 'audit')).length).toBe(1)
  })

  it("the registry's key pair is there before it listens; without one only the registry stands still", async () => {
    const data = dataDir()
    vi.stubEnv('REGISTRY_KEY_DIR', path.join(data, 'key'))
    vi.stubEnv('REGISTRY_CERT_DIR', path.join(data, 'cert'))
    const listen = vi.spyOn(net.Server.prototype, 'listen').mockImplementationOnce(() => { throw new Error('listening now') })
    await expect(startExecutor({ path: testSocket(), background: false, proofs, engine: async () => {} })).rejects.toThrow('listening now')
    listen.mockRestore()
    expect([fs.existsSync(path.join(data, 'key', 'registry-auth.key')), fs.existsSync(path.join(data, 'cert', 'registry-auth.crt'))]).toEqual([true, true])
    // A file where its folder should be
    vi.stubEnv('REGISTRY_KEY_DIR', path.join(data, 'cert', 'registry-auth.crt'))
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const at = testSocket()
    running = await startExecutor({ path: at, background: false, proofs, engine: async () => {} })
    expect(errors.mock.calls.flat().join()).toMatch(/no key pair for the registry's tokens/)
    expect(await createSocketExecutor({ path: at, proofFor }).call(systemCaller('audit'), 'audit.drain', { after: { boot: 'none', seq: 0 } })).toMatchObject({ events: [] })
  })

  it('its background waits for the first egress.ready', async () => {
    dataDir()
    const at = testSocket()
    running = await startExecutor({ path: at, background: false, proofs, engine: async () => {} })
    let ready = false
    void running.egressReady.then(() => { ready = true })
    await new Promise(r => setTimeout(r, 20))
    expect(ready).toBe(false)
    await createSocketExecutor({ path: at, proofFor }).call(systemCaller('egress'), 'egress.ready', { status: 'off' }).catch(() => {})
    await running.egressReady
    expect(ready).toBe(true)
  })
})

it("does not start without the login service's key: there is no way to do without proofs", async () => {
  vi.stubEnv('P9M_LOGIN_KEY', '')
  await expect(startExecutor({ path: testSocket(), background: false })).rejects.toThrow('P9M_LOGIN_KEY is not set')
})
it('does not start without the socket of p9m-inner; that nobody answers there is no reason', async () => {
  dataDir()
  vi.stubEnv('P9M_INNER_SOCKET', '')
  await expect(startExecutor({ path: testSocket(), background: false, proofs })).rejects.toThrow('P9M_INNER_SOCKET is not set')
  vi.stubEnv('P9M_INNER_SOCKET', testSocket())
  running = await startExecutor({ path: testSocket(), background: false, proofs, engine: async () => {} })
})

describe('no network', () => {
  it('starting it and calling its operations opens no TCP connection', async () => {
    const tcp: string[] = []
    const connect = net.Socket.prototype.connect
    vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function (this: net.Socket, ...args: unknown[]) {
      // Node passes [options, callback] from its own http client, or (options), (path), (port, host)
      const o = Array.isArray(args[0]) ? args[0][0] : args[0]
      const isPath = typeof o === 'string' || (typeof o === 'object' && o !== null && typeof (o as { path?: unknown }).path === 'string')
      if (!isPath) { tcp.push(typeof o === 'object' && o ? `${(o as { host?: string }).host}:${(o as { port?: number }).port}` : String(o)); throw new Error('TCP connection in the executor') }
      return (connect as (...a: unknown[]) => net.Socket).apply(this, args)
    })
    vi.stubGlobal('fetch', () => { tcp.push('fetch'); throw new Error('fetch in the executor') })
    // The trap itself: a TCP connection is caught, a Unix socket's is not
    expect(() => net.connect({ host: '127.0.0.1', port: 9 })).toThrow('TCP connection')
    expect(tcp).toEqual(['127.0.0.1:9'])
    tcp.length = 0
    dataDir()
    vi.stubEnv('DOCKER_HOST', '')
    const at = testSocket()
    running = await startExecutor({ path: at, background: false, proofs, engine: async () => {} })
    const exec = createSocketExecutor({ path: at, proofFor })
    // Operations that reach Docker, the host and the folders: they may fail here (no Docker), never by TCP
    for (const [op, args] of [['host.info', { want: ['defaultRuntime', 'kvm'] }], ['sandboxes.list', {}], ['sandbox.state', { name: 'p9m-nope' }], ['backup.config', {}]] as const)
      await exec.call(ADMIN, op as never, args as never).catch(() => {})
    vi.unstubAllGlobals()
    expect(tcp).toEqual([])
  })
})
