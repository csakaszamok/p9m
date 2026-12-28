import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import net from 'node:net'

vi.mock('../../services/tcpNames', () => ({ publicTcpPorts: vi.fn() }))
vi.mock('../../services/wake', () => ({ findSandboxDirByHost: vi.fn(), wakeInProgress: vi.fn(async () => false) }))
vi.mock('../../services/docker', () => ({ getSandboxState: vi.fn() }))
vi.mock('../../services/sandbox', () => ({ sandboxService: { startSandbox: vi.fn(async () => {}) } }))
vi.mock('../../services/sandboxSsh', () => ({ sandboxHasSsh: vi.fn(() => true) }))
vi.mock('../../services/dockerAccess', () => ({ dockerAccessState: vi.fn(() => 'ready') }))

import { engineSandboxOf, resolveEngine, resolveTcpHost, sshSandboxOf, resolveDockerHost, _resetTcpRoutes } from '../../services/tcpRoutes'
import { dockerAccessState } from '../../services/dockerAccess'
import { publicTcpPorts } from '../../services/tcpNames'
import { findSandboxDirByHost, wakeInProgress } from '../../services/wake'
import { getSandboxState } from '../../services/docker'
import { sandboxHasSsh } from '../../services/sandboxSsh'
import { sandboxService } from '../../services/sandbox'
import { tempAuditLog } from '../helpers/auditLog'

const running = { name: 'p9m-shop', status: 'running', finishedAt: '', deepSleepAfter: '7d', staleNetwork: false, error: '' }
async function listener(): Promise<{ port: number; close: () => void }> {
  const s = net.createServer(sock => sock.end()); await new Promise<void>(r => s.listen(0, '127.0.0.1', r))
  return { port: (s.address() as net.AddressInfo).port, close: () => s.close() }
}

beforeEach(() => {
  vi.clearAllMocks()
  _resetTcpRoutes()
  vi.stubEnv('HOST_DOMAIN', 'lvh.me')
  vi.mocked(findSandboxDirByHost).mockImplementation((h, o) => (h.startsWith('shop-') ? 'p9m-shop' : h.startsWith('aaa-') && o?.appNames !== false ? 'p9m-shop' : null))
})

describe('sshSandboxOf', () => {
  it('only the name of a sandbox\x27s own sshd: its traffic keeps the sandbox awake', () => {
    expect(sshSandboxOf('Shop-Shell-tcp.lvh.me')).toBe('p9m-shop')
    for (const other of ['shop-db-tcp.lvh.me', 'shop-shell.lvh.me', 'none-shell-tcp.lvh.me', 'shop-shell-tcp.other.me']) expect(sshSandboxOf(other)).toBeNull()
  })
})

describe("a sandbox's Docker for p9m-gateway", () => {
  it('only its own name; as a TCP address it is nobody\x27s and wakes nothing', async () => {
    expect(engineSandboxOf('Shop-Docker-tcp.lvh.me')).toBe('p9m-shop')
    for (const other of ['shop-db-tcp.lvh.me', 'shop-docker.lvh.me', 'shop-db-docker-tcp.lvh.me', 'none-docker-tcp.lvh.me', 'shop-docker-tcp.other.me']) expect(engineSandboxOf(other), other).toBeNull()
    vi.mocked(getSandboxState).mockResolvedValue({ ...running, status: 'exited' } as never)
    for (const name of ['shop-docker-tcp.lvh.me', 'SHOP-DOCKER-TCP.lvh.me']) expect(await resolveTcpHost(name, { deadlineMs: 500 })).toBeNull()
    expect(getSandboxState).not.toHaveBeenCalled()
    expect(sandboxService.startSandbox).not.toHaveBeenCalled()
  })
  it('goes to a running one, whatever names its certificate has, and wakes none', async () => {
    const l = await listener(), at = { host: '127.0.0.1', port: l.port, deadlineMs: 2000 }
    vi.mocked(dockerAccessState).mockReturnValue('needs-certs')
    vi.mocked(getSandboxState).mockResolvedValue(running as never)
    expect(await resolveEngine('p9m-shop', at)).toEqual({ host: '127.0.0.1', port: l.port })
    vi.mocked(getSandboxState).mockResolvedValue({ ...running, status: 'exited' } as never)
    expect(await resolveEngine('p9m-shop', at)).toBeNull()
    expect(sandboxService.startSandbox).not.toHaveBeenCalled()
    vi.mocked(dockerAccessState).mockReturnValue('ready')
    l.close()
  })
})

describe('resolveTcpHost', () => {
  it('sends <sandbox>-shell-tcp to port 22 of the sandbox container, without asking for published ports', async () => {
    const l = await listener()
    vi.mocked(getSandboxState).mockResolvedValue(running)
    expect(await resolveTcpHost('shop-shell-tcp.lvh.me', { host: '127.0.0.1', sshPort: l.port, deadlineMs: 2000, retryMs: 50 }))
      .toEqual({ host: '127.0.0.1', port: l.port })
    expect(publicTcpPorts).not.toHaveBeenCalled()
    l.close()
  })

  it('answers no such address at once for <sandbox>-shell-tcp of a sandbox without SSH', async () => {
    vi.mocked(sandboxHasSsh).mockReturnValueOnce(false)
    const started = Date.now()
    expect(await resolveTcpHost('shop-shell-tcp.lvh.me', { deadlineMs: 5000 })).toBeNull()
    expect(Date.now() - started).toBeLessThan(500)
    expect(getSandboxState).not.toHaveBeenCalled() // nothing woken
  })

  it('maps a -tcp name of a running sandbox to its container and port', async () => {
    const l = await listener()
    vi.mocked(getSandboxState).mockResolvedValue(running)
    vi.mocked(publicTcpPorts).mockResolvedValue([{ host: 'shop-inner-db-port5432-tcp.lvh.me', port: l.port, privatePort: l.port }])
    expect(await resolveTcpHost('shop-inner-db-port5432-tcp.lvh.me', { host: '127.0.0.1' }))
      .toEqual({ host: '127.0.0.1', port: l.port })
    expect(findSandboxDirByHost).toHaveBeenCalledWith('shop-inner-db-port5432.lvh.me', { appNames: false })
    expect(sandboxService.startSandbox).not.toHaveBeenCalled()
    l.close()
  })

  it('rejects names without -tcp, other domains, unknown sandboxes and unpublished ports', async () => {
    vi.mocked(getSandboxState).mockResolvedValue(running)
    vi.mocked(publicTcpPorts).mockResolvedValue([])
    expect(await resolveTcpHost('shop-inner-db-port5432.lvh.me')).toBeNull()
    expect(await resolveTcpHost('shop-x-tcp.example.com')).toBeNull()
    expect(await resolveTcpHost('nobody-x-tcp.lvh.me')).toBeNull()
    expect(await resolveTcpHost('shop-portainer-tcp.lvh.me', { deadlineMs: 300, retryMs: 50 })).toBeNull()
  })

  it('answers at once, without waiting, when a running sandbox has no such published port (e.g. 127.0.0.1-only)', async () => {
    vi.mocked(getSandboxState).mockResolvedValue(running)
    vi.mocked(publicTcpPorts).mockResolvedValue([{ host: 'shop-other-port80-tcp.lvh.me', port: 80, privatePort: 80 }])
    const t0 = Date.now()
    expect(await resolveTcpHost('shop-pgpriv-port5433-tcp.lvh.me', { retryMs: 50 })).toBeNull()
    expect(Date.now() - t0).toBeLessThan(1000)
  })

  it('a granted app name (no prefix) is a web address only: its -tcp name finds nothing and wakes nothing', async () => {
    vi.mocked(getSandboxState).mockResolvedValue({ ...running, status: 'exited' })
    expect(await resolveTcpHost('aaa-x-tcp.lvh.me', { host: '127.0.0.1', deadlineMs: 200, retryMs: 50 })).toBeNull()
    expect(sandboxService.startSandbox).not.toHaveBeenCalled()
  })
  it('wakes a sleeping sandbox, opens its Sablier session, and waits until the port answers', async () => {
    vi.mocked(getSandboxState).mockResolvedValue({ ...running, status: 'exited' })
    let l: { port: number; close: () => void } | null = null
    vi.mocked(publicTcpPorts).mockImplementation(async () => {
      if (!l) { l = await listener(); throw new Error('inner docker not up yet') }
      return [{ host: 'shop-inner-db-port5432-tcp.lvh.me', port: l.port, privatePort: l.port }]
    })
    const target = await resolveTcpHost('shop-inner-db-port5432-tcp.lvh.me', { host: '127.0.0.1', retryMs: 50 })
    expect(sandboxService.startSandbox).toHaveBeenCalledWith(expect.objectContaining({ task: 'tcp' }), 'p9m-shop', { unlessUnderWay: true })
    expect(target?.port).toBe(l!.port)
    l!.close()
  })

  it('keeps retrying while the port refuses, until the app listens', async () => {
    vi.mocked(getSandboxState).mockResolvedValue(running)
    const probe = await listener(); const port = probe.port; probe.close()
    vi.mocked(publicTcpPorts).mockResolvedValue([{ host: 'shop-db-tcp.lvh.me', port, privatePort: port }])
    let late: net.Server | null = null
    setTimeout(() => { late = net.createServer(s => s.end()).listen(port, '127.0.0.1') }, 300)
    const target = await resolveTcpHost('shop-db-tcp.lvh.me', { host: '127.0.0.1', retryMs: 50, deadlineMs: 5000 })
    expect(target).toEqual({ host: '127.0.0.1', port })
    late!.close()
  })
})

describe('resolveTcpHost under load and while waking', () => {
  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString()

  it('wakes a sandbox once for many connections at the same time', async () => {
    const l = await listener()
    let up = false
    vi.mocked(getSandboxState).mockImplementation(async () => (up ? { ...running, startedAt: minutesAgo(0) } : { ...running, status: 'exited' }))
    vi.mocked(sandboxService.startSandbox).mockImplementation(async () => { await new Promise(r => setTimeout(r, 100)); up = true; return 'started' as const })
    vi.mocked(publicTcpPorts).mockResolvedValue([{ host: 'shop-db-tcp.lvh.me', port: l.port, privatePort: l.port }])
    const all = await Promise.all(Array.from({ length: 10 }, () => resolveTcpHost('shop-db-tcp.lvh.me', { host: '127.0.0.1', retryMs: 20 })))
    expect(all.every(t => t?.port === l.port)).toBe(true)
    expect(sandboxService.startSandbox).toHaveBeenCalledTimes(1)
    l.close()
  })

  it('does not start a sandbox the HTTP wake is already bringing up', async () => {
    const l = await listener()
    vi.mocked(getSandboxState).mockResolvedValue({ ...running, status: 'deep_sleep' } as never)
    vi.mocked(wakeInProgress).mockResolvedValue(true)
    vi.mocked(publicTcpPorts).mockResolvedValue([{ host: 'shop-db-tcp.lvh.me', port: l.port, privatePort: l.port }])
    expect((await resolveTcpHost('shop-db-tcp.lvh.me', { host: '127.0.0.1', retryMs: 20 }))?.port).toBe(l.port)
    expect(sandboxService.startSandbox).not.toHaveBeenCalled()
    l.close()
  })

  it('asks the inner Docker once for connections arriving together', async () => {
    const l = await listener()
    vi.mocked(getSandboxState).mockResolvedValue({ ...running, startedAt: minutesAgo(10) })
    vi.mocked(publicTcpPorts).mockResolvedValue([{ host: 'shop-db-tcp.lvh.me', port: l.port, privatePort: l.port }])
    await Promise.all(Array.from({ length: 10 }, () => resolveTcpHost('shop-db-tcp.lvh.me', { host: '127.0.0.1' })))
    expect(vi.mocked(publicTcpPorts).mock.calls.length).toBeLessThanOrEqual(2)
    l.close()
  })

  it('stops waiting when the client has gone', async () => {
    vi.mocked(getSandboxState).mockResolvedValue({ ...running, status: 'exited' })
    vi.mocked(publicTcpPorts).mockRejectedValue(new Error('not up'))
    const gone = new AbortController()
    setTimeout(() => gone.abort(), 150)
    const t0 = Date.now()
    expect(await resolveTcpHost('shop-db-tcp.lvh.me', { retryMs: 20, signal: gone.signal })).toBeNull()
    expect(Date.now() - t0).toBeLessThan(1500)
  })

  it('keeps waiting for a sandbox that has only just started, even though its port is not listed yet', async () => {
    const l = await listener()
    vi.mocked(getSandboxState).mockResolvedValue({ ...running, startedAt: minutesAgo(0.05) })
    let calls = 0
    vi.mocked(publicTcpPorts).mockImplementation(async () => (++calls < 3 ? [] : [{ host: 'shop-db-tcp.lvh.me', port: l.port, privatePort: l.port }]))
    expect((await resolveTcpHost('shop-db-tcp.lvh.me', { host: '127.0.0.1', retryMs: 20 }))?.port).toBe(l.port)
    l.close()
  })
})

describe('resolveDockerHost', () => {
  it('sends <raw>-docker to the sandbox dockerd, only when its certificate is ready', async () => {
    const l = await listener()
    vi.mocked(getSandboxState).mockResolvedValue({ name: 'p9m-shop', status: 'running' } as never)
    expect(await resolveDockerHost('shop-docker.lvh.me', { host: '127.0.0.1', port: l.port, deadlineMs: 2000 })).toEqual({ host: '127.0.0.1', port: l.port })
    vi.mocked(dockerAccessState).mockReturnValueOnce('needs-certs')
    expect(await resolveDockerHost('shop-docker.lvh.me', { host: '127.0.0.1', port: l.port, deadlineMs: 2000 })).toBeNull()
    l.close()
  })
  it('null for another sandbox\'s longer name, an unknown sandbox, or a -tcp name', async () => {
    expect(await resolveDockerHost('shop-x-docker.lvh.me', { deadlineMs: 500 })).toBeNull()
    expect(await resolveDockerHost('nope-docker.lvh.me', { deadlineMs: 500 })).toBeNull()
    expect(await resolveDockerHost('shop-tcp.lvh.me', { deadlineMs: 500 })).toBeNull()
  })
  // Docker Desktop keeps every context connected and reconnects at once: waking on a connection woke the
  // sandbox again each time it went to sleep. Answered at once, without the wait.
  it('does not wake a sleeping sandbox', async () => {
    vi.mocked(wakeInProgress).mockResolvedValue(false) // an earlier test leaves it true
    vi.mocked(sandboxService.startSandbox).mockClear()
    vi.mocked(getSandboxState).mockResolvedValue({ name: 'p9m-shop', status: 'exited' } as never)
    const t0 = Date.now()
    expect(await resolveDockerHost('shop-docker.lvh.me', { deadlineMs: 5000 })).toBeNull()
    expect(Date.now() - t0).toBeLessThan(1000)
    expect(sandboxService.startSandbox).not.toHaveBeenCalled()
  })
  it('waits for a wake already under way (Wake in the UI, an app opened)', async () => {
    const l = await listener()
    vi.mocked(wakeInProgress).mockResolvedValue(true)
    vi.mocked(getSandboxState).mockResolvedValue({ name: 'p9m-shop', status: 'exited' } as never)
    expect(await resolveDockerHost('shop-docker.lvh.me', { host: '127.0.0.1', port: l.port, deadlineMs: 2000 })).toEqual({ host: '127.0.0.1', port: l.port })
    vi.mocked(wakeInProgress).mockResolvedValue(false)
    l.close()
  })
})

describe('sandbox.wake by a TCP or SSH connection', () => {
  let log: ReturnType<typeof tempAuditLog>
  beforeEach(() => { log = tempAuditLog(); vi.mocked(wakeInProgress).mockResolvedValue(false); vi.spyOn(console, 'log').mockImplementation(() => {}) })
  afterEach(() => { log.close(); vi.restoreAllMocks() })

  it('one event for ten connections at once, with the first one\'s address', async () => {
    const l = await listener()
    let up = false
    vi.mocked(getSandboxState).mockImplementation(async () => (up ? { ...running, startedAt: new Date().toISOString() } : { ...running, status: 'exited' }))
    vi.mocked(sandboxService.startSandbox).mockImplementation(async () => { await new Promise(r => setTimeout(r, 100)); up = true; return 'started' as const })
    vi.mocked(publicTcpPorts).mockResolvedValue([{ host: 'shop-db-tcp.lvh.me', port: l.port, privatePort: l.port }])
    await Promise.all(Array.from({ length: 10 }, (_, i) => resolveTcpHost('Shop-DB-tcp.lvh.me', { host: '127.0.0.1', retryMs: 20, ip: `10.0.0.${i + 1}` })))
    const evs = await log.events()
    expect(evs).toHaveLength(1)
    expect(evs[0]).toMatchObject({
      action: 'sandbox.wake', outcome: 'ok', channel: 'api', actor: { sub: 'anonymous' }, ip: '10.0.0.1',
      target: { kind: 'sandbox', name: 'p9m-shop' }, detail: { by: 'tcp', address: 'shop-db-tcp.lvh.me' },
    })
    l.close()
  })

  it("by ssh: the sandbox's shell and its claude-code container's SSH address", async () => {
    vi.mocked(getSandboxState).mockResolvedValue({ ...running, status: 'exited' })
    vi.mocked(sandboxService.startSandbox).mockResolvedValue('started')
    vi.mocked(publicTcpPorts).mockResolvedValue([])
    await resolveTcpHost('shop-shell-tcp.lvh.me', { host: '127.0.0.1', sshPort: 1, deadlineMs: 50, retryMs: 10, ip: '10.0.0.9' })
    await resolveTcpHost('shop-claude-code-tcp.lvh.me', { host: '127.0.0.1', deadlineMs: 50, retryMs: 10, ip: '10.0.0.9' })
    const evs = await log.events()
    expect(evs.map(e => [e.detail?.by, e.detail?.address])).toEqual([['ssh', 'shop-shell-tcp.lvh.me'], ['ssh', 'shop-claude-code-tcp.lvh.me']])
  })

  it('a failed start: failed; a limit, a hold, a running sandbox or a wake under way: no event', async () => {
    vi.mocked(getSandboxState).mockResolvedValue({ ...running, status: 'exited' })
    vi.mocked(sandboxService.startSandbox)
      .mockRejectedValueOnce(new Error('compose start failed'))
      .mockRejectedValueOnce(Object.assign(new Error('Running limit reached'), { code: 'LIMIT' }))
      .mockRejectedValueOnce(Object.assign(new Error('being backed up'), { code: 'HELD' }))
    for (let i = 0; i < 3; i++) expect(await resolveTcpHost('shop-db-tcp.lvh.me', { deadlineMs: 50, retryMs: 10, ip: '10.0.0.9' })).toBeNull()
    vi.mocked(getSandboxState).mockResolvedValue(running)
    vi.mocked(publicTcpPorts).mockResolvedValue([])
    await resolveTcpHost('shop-db-tcp.lvh.me', { deadlineMs: 50, retryMs: 10 })
    vi.mocked(getSandboxState).mockResolvedValue({ ...running, status: 'exited' })
    vi.mocked(wakeInProgress).mockResolvedValue(true)
    await resolveTcpHost('shop-db-tcp.lvh.me', { deadlineMs: 50, retryMs: 10 })
    const evs = await log.events()
    expect(evs.map(e => e.outcome)).toEqual(['failed'])
    expect(evs[0]).toMatchObject({ action: 'sandbox.wake', ip: '10.0.0.9', detail: { by: 'tcp' } })
  })

  it('locked: no address, at once, and one refused wake in the audit log', async () => {
    vi.mocked(getSandboxState).mockResolvedValue({ ...running, status: 'exited' })
    vi.mocked(sandboxService.startSandbox).mockRejectedValue(Object.assign(new Error('p9m-shop is locked'), { code: 'LOCKED' }))
    const t = Date.now()
    for (let i = 0; i < 3; i++) expect(await resolveTcpHost('shop-shell-tcp.lvh.me', { deadlineMs: 5000, retryMs: 10, ip: '10.0.0.9' })).toBeNull()
    expect(Date.now() - t).toBeLessThan(2000)
    vi.mocked(sandboxService.startSandbox).mockReset().mockResolvedValue('started')
    const evs = await log.events()
    expect(evs).toHaveLength(1)
    expect(evs[0]).toMatchObject({ action: 'sandbox.wake', outcome: 'denied', ip: '10.0.0.9', detail: { by: 'ssh', address: 'shop-shell-tcp.lvh.me' } })
  })

  it("a start another path began (Wake in the panel, a web request): no second start, no event; one that finds it running: no event", async () => {
    vi.mocked(getSandboxState).mockResolvedValue({ ...running, status: 'exited' })
    vi.mocked(publicTcpPorts).mockResolvedValue([])
    vi.mocked(sandboxService.startSandbox).mockResolvedValue('under_way')
    await resolveTcpHost('shop-db-tcp.lvh.me', { deadlineMs: 50, retryMs: 10, ip: '10.0.0.9' })
    expect(sandboxService.startSandbox).toHaveBeenCalledWith(expect.anything(), 'p9m-shop', { unlessUnderWay: true })
    expect(await log.events()).toEqual([])
    vi.mocked(sandboxService.startSandbox).mockClear()
    vi.mocked(sandboxService.startSandbox).mockResolvedValueOnce('running')
    await resolveTcpHost('shop-db-tcp.lvh.me', { deadlineMs: 50, retryMs: 10, ip: '10.0.0.9' })
    expect(sandboxService.startSandbox).toHaveBeenCalledTimes(1)
    expect(await log.events()).toEqual([])
  })

  it('an unknown address wakes nothing and writes nothing', async () => {
    expect(await resolveTcpHost('nope-db-tcp.lvh.me', { deadlineMs: 50, ip: '10.0.0.9' })).toBeNull()
    expect(await log.events()).toEqual([])
  })
})

describe('the limit', () => {
  it("an asleep sandbox at its owner's limit: answered at once (null), not after the wait", async () => {
    vi.mocked(getSandboxState).mockResolvedValue({ ...running, status: 'exited' })
    vi.mocked(sandboxService.startSandbox).mockRejectedValueOnce(Object.assign(new Error('Running limit reached'), { code: 'LIMIT' }))
    const t0 = Date.now()
    expect(await resolveTcpHost('shop-db-tcp.lvh.me', { deadlineMs: 5000, retryMs: 10 })).toBeNull()
    expect(Date.now() - t0).toBeLessThan(1000)
  })
})
