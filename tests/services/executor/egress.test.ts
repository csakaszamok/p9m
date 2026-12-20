import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'fs'
import nodeOs from 'node:os'
import path from 'path'

const root = fs.mkdtempSync(path.join(nodeOs.tmpdir(), 'p9m-exec-egress-'))
vi.stubEnv('SANDBOXES_DIR', path.join(root, 'sandboxes'))
vi.stubEnv('EGRESS_SETTINGS_FILE', path.join(root, 'egress.json'))
vi.stubEnv('EGRESS_SEEN_DIR', path.join(root, 'seen'))
vi.stubEnv('HOST_ADDRESSES', '203.0.113.7')
afterAll(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }) })

const LO = { lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '', internal: true, cidr: '127.0.0.1/8' }] }
const ETH = { ...LO, eth0: [{ address: '172.20.0.5', netmask: '255.255.0.0', family: 'IPv4', mac: '', internal: false, cidr: '172.20.0.5/16' }] }
let interfaces: object = ETH
vi.mock('node:os', async orig => {
  const real = await orig<typeof import('node:os')>()
  const networkInterfaces = () => interfaces
  return { ...real, networkInterfaces, default: { ...real, networkInterfaces } }
})
const docker = vi.hoisted(() => ({
  restartIfRunning: vi.fn(async (_c: string) => {}),
  execRun: vi.fn(async (_c: string, _cmd: string[], _o: unknown) => ({ code: 0, stdout: '', stderr: '' })),
  containerRunState: vi.fn(async (_c: string): Promise<{ running: boolean; startedAt: string } | null> => ({ running: true, startedAt: 's1' })),
}))
vi.mock('../../../services/docker', () => docker)
const move = vi.hoisted(() => ({ setGateway: vi.fn(async (_n: string, _on: boolean) => {}) }))
vi.mock('../../../services/egress/migration', () => move)

const { executor, systemCaller } = await import('../../../services/executor')
const { applyMode, writeState } = await import('../../../services/executor/egressFiles')
const { serverRanges, rangesStore } = await import('../../../services/egress/ranges')
const { policyOf, settings, writeSettings, _resetSettingsForTests } = await import('../../../services/egress/settings')
const { stateOf } = await import('../../../services/egress/state')
const { forgetGateways } = await import('../../../services/egress/gateways')
const { gatewayCommand, pingAddAll, pingDeleteAll, PING_FLUSH, pingReplace } = await import('../../../services/egress/image')
const { forgetSandboxDir } = await import('../../../services/sandboxPaths')
const { allow, remove, setMode } = await import('../../../services/egress/actions')
const { forget, waitingOf } = await import('../../../services/egress/seen')
const { runAuditCall } = await import('../../../services/audit/context')
type Entry = import('../../../services/egress/decide').Entry
type Change = import('../../../services/executor/ops').EgressChange
type Caller = import('../../../services/executor/types').Caller

const A = 'p9m-a'
const dir = path.join(root, 'sandboxes', 'admin', A)
const alice = { sub: 'alice@example.com', role: 'user', via: 'session' } as const
const boss = { sub: 'admin', role: 'admin', via: 'session' } as const
const egress = systemCaller('egress')
const at = '2026-12-01T00:00:00.000Z'
const entry = (host: string, over: Partial<Entry> = {}): Entry => ({ host, by: alice.sub, role: 'user', at, ...over })
const rules = (entries: Entry[] = [], over = {}) => writeState(A, { mode: 'block', baseList: true, gateway: true, entries, ...over })
const hosts = () => stateOf(A)!.entries.map(e => e.host)
const change = (caller: Caller, c: Change) => executor().call(caller, 'egress.change', { name: A, change: c })
const envoy = () => fs.readFileSync(path.join(dir, 'envoy.yaml'), 'utf8')

beforeEach(() => {
  interfaces = ETH
  fs.rmSync(path.join(root, 'sandboxes'), { recursive: true, force: true })
  fs.rmSync(path.join(root, 'egress.json'), { force: true })
  _resetSettingsForTests()
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), 'services:\n  egress:\n    networks:\n      egress-net: { ipv4_address: 10.214.1.0 }\n')
  forgetSandboxDir(); forgetGateways()
  vi.clearAllMocks()
  forget(A)
  rules()
})

describe("the server's ranges", () => {
  it('are what policyOf goes by, and the admin\'s limits for owners and new sandboxes', () => {
    writeSettings({ ...settings(), never: ['evil.example', '198.51.100.0/24'], newMode: 'monitor', ownersMayMonitor: false })
    const p = policyOf(A)
    expect(p.never).toContain('172.20.0.0/16')
    expect(serverRanges()).toEqual({ never: p.never, hostRanges: p.hostRanges, closed: false, newMode: 'monitor', ownersMayMonitor: false })
  })
  it('a damaged file with nothing read before it: closed, never the defaults', () => {
    fs.writeFileSync(path.join(root, 'egress.json'), '{')
    expect(serverRanges()).toEqual({ never: ['0.0.0.0/0'], hostRanges: [], closed: true, newMode: 'block', ownersMayMonitor: false })
  })
  it('make the same envoy.yaml where only the loopback interface is seen (the executor has no network)', async () => {
    rules([], { mode: 'monitor' })
    const r = serverRanges()
    await applyMode(A)
    const web = envoy()
    expect(web).toContain('172.20.0.0')
    fs.rmSync(path.join(dir, 'envoy.yaml'))
    interfaces = LO
    vi.useFakeTimers({ now: Date.now() + 120_000 })
    try {
      expect(serverRanges().never).not.toContain('172.20.0.0/16')
      await applyMode(A, r)
    } finally { vi.useRealTimers() }
    expect(envoy()).toBe(web)
  })
})

describe('egress.change', () => {
  it('allow: the entry written as its caller\'s; a mode: the gateway restarted once', async () => {
    expect(await change(alice, { allow: { entries: [{ host: 'registry.npmjs.org', port: 443 }] } })).toEqual({ expired: [] })
    expect(stateOf(A)!.entries).toEqual([{ host: 'registry.npmjs.org', port: 443, by: alice.sub, role: 'user', at: expect.any(String) }])
    expect(docker.restartIfRunning).not.toHaveBeenCalled()
    await change(alice, { mode: { mode: 'monitor' } })
    expect(stateOf(A)!.mode).toBe('monitor')
    expect(docker.restartIfRunning.mock.calls).toEqual([['p9m-a-egress']])
  })
  it.each<[string, Caller]>([
    ["an owner's token", { ...alice, via: 'token' } as Caller],
    ['ADMIN_TOKEN', { ...boss, via: 'admin-token' } as Caller],
    ['Purgatorium itself', egress],
    ['another of its tasks', systemCaller('wake')],
  ])('%s changes no rule', async (_what, caller) => {
    for (const c of [{ allow: { entries: [{ host: 'a.example' }] } }, { remove: { host: 'a.example' } }, { mode: { mode: 'monitor' } }, { gateway: { gateway: false } }] as Change[]) {
      await expect(change(caller, c)).rejects.toMatchObject({ status: 403 })
    }
    expect(stateOf(A)).toMatchObject({ mode: 'block', entries: [] })
    expect(move.setGateway).not.toHaveBeenCalled()
  })
  it('only Purgatorium drops what ran out, only one change comes at a time, an unknown one is none', async () => {
    await expect(change(boss, { expire: true })).rejects.toMatchObject({ status: 400 })
    await expect(change(systemCaller('wake'), { expire: true })).rejects.toMatchObject({ status: 403 })
    await expect(change(boss, { mode: { mode: 'monitor' }, gateway: { gateway: false } } as unknown as Change)).rejects.toMatchObject({ status: 400 })
    await expect(change(boss, {} as Change)).rejects.toMatchObject({ status: 400 })
  })
  it("refuses an owner what only an admin gives, whatever the web let through", async () => {
    writeSettings({ ...settings(), never: ['evil.example'], ownersMayMonitor: false })
    rules([entry('kept.example', { role: 'admin', by: 'admin' })])
    const allow = (e: object) => change(alice, { allow: { entries: [e] } })
    for (const e of [{ host: '10.0.0.5' }, { host: '203.0.113.7' }, { host: '172.20.0.9', port: 5432 }, { host: 'prog.hu', ping: true }]) await expect(allow(e)).rejects.toMatchObject({ status: 403 })
    await expect(change(boss, { allow: { entries: [{ host: 'evil.example' }] } })).rejects.toMatchObject({ status: 400 })
    await expect(change(alice, { remove: { host: 'kept.example' } })).rejects.toMatchObject({ status: 403 })
    for (const body of [{ mode: 'monitor' }, { private_open: true }]) await expect(change(alice, { mode: body })).rejects.toMatchObject({ status: 403 })
    await expect(change(alice, { gateway: { gateway: false } })).rejects.toMatchObject({ status: 403 })
    expect(stateOf(A)).toMatchObject({ mode: 'block', entries: [{ host: 'kept.example' }] })
    expect(move.setGateway).not.toHaveBeenCalled()
    await change(boss, { gateway: { gateway: false } })
    expect(move.setGateway).toHaveBeenCalledWith(A, false)
  })
  it('closed: nothing can be allowed, but an entry can be taken away', async () => {
    rules([entry('a.example')])
    vi.spyOn(rangesStore, 'get').mockReturnValue({ never: ['0.0.0.0/0'], hostRanges: [], closed: true, newMode: 'block', ownersMayMonitor: false })
    try {
      await expect(change(boss, { allow: { entries: [{ host: 'b.example' }] } })).rejects.toMatchObject({ status: 503 })
      await change(alice, { remove: { host: 'a.example' } })
    } finally { vi.mocked(rangesStore.get).mockRestore() }
    expect(hosts()).toEqual([])
  })
  it('changes at once are all kept', async () => {
    await Promise.all(Array.from({ length: 20 }, (_, i) => change(i % 2 ? alice : boss, { allow: { entries: [{ host: `h${i}.example` }] } })))
    expect(hosts()).toHaveLength(20)
  })
  it('what ran out leaves with any change that is written, and is told; a refused one leaves it', async () => {
    const past = new Date(Date.now() + 40).toISOString()
    rules([entry('old.example', { port: 443, until: past }), entry('prog.hu', { ping: true, role: 'admin', until: past }), entry('a.example')])
    await new Promise(r => setTimeout(r, 60))
    await expect(change(alice, { remove: { host: 'none.example' } })).rejects.toMatchObject({ status: 404 })
    await expect(change(alice, { remove: { host: 'old.example', port: 443 } })).rejects.toMatchObject({ status: 404 })
    expect(hosts()).toContain('old.example')
    expect(await change(alice, { remove: { host: 'a.example' } })).toEqual({ expired: [{ host: 'old.example', port: 443 }] })
    expect(hosts()).toEqual([])
    // Late: allowed again meanwhile, it stays
    await change(alice, { allow: { entries: [{ host: 'old.example', port: 443 }] } })
    expect(await change(egress, { expire: true })).toEqual({ expired: [] })
    expect(hosts()).toEqual(['old.example'])
  })
  it('no rules, or no such sandbox: refused, nothing made', async () => {
    fs.rmSync(path.join(dir, 'egress.json'))
    await expect(change(boss, { allow: { entries: [{ host: 'a.example' }] } })).rejects.toMatchObject({ status: 409 })
    await expect(executor().call(boss, 'egress.change', { name: 'p9m-gone', change: { mode: { mode: 'block' } } })).rejects.toMatchObject({ status: 409 })
    expect(fs.existsSync(path.join(dir, 'egress.json'))).toBe(false)
  })
})

describe('a gateway that could not be restarted', () => {
  const fails = () => docker.restartIfRunning.mockRejectedValueOnce(new Error('docker is gone'))
  beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); vi.spyOn(console, 'log').mockImplementation(() => {}) })
  afterEach(() => { vi.useRealTimers(); vi.mocked(console.error).mockRestore(); vi.mocked(console.log).mockRestore() })

  const mark = () => fs.existsSync(path.join(dir, 'envoy.yaml.pending'))
  it('the same mode asked for again: told again; whatever the file times say, the mark decides', async () => {
    vi.useFakeTimers()
    fails()
    expect((await change(alice, { mode: { mode: 'monitor' } })).warning).toMatch(/docker is gone/)
    expect(mark()).toBe(true)
    // A clock set back, a copy: the file's time says nothing
    fs.utimesSync(path.join(dir, 'envoy.yaml'), new Date('2001-01-01'), new Date('2001-01-01'))
    expect(await change(alice, { mode: { mode: 'monitor' } })).toEqual({ expired: [] })
    expect([docker.restartIfRunning.mock.calls.length, mark()]).toEqual([2, false])
    await vi.advanceTimersByTimeAsync(20_000)
    expect(vi.getTimerCount()).toBe(0)
    // Told: the same again asks nothing of Docker, also with a time in the future
    fs.utimesSync(path.join(dir, 'envoy.yaml'), new Date('2099-01-01'), new Date('2099-01-01'))
    await applyMode(A)
    await change(alice, { mode: { mode: 'monitor' } })
    expect(docker.restartIfRunning).toHaveBeenCalledTimes(2)
  })
  it('the mark outlasts Purgatorium: a later start of it, or of the sandbox, tells the gateway', async () => {
    fails()
    await change(alice, { mode: { mode: 'monitor' } })
    vi.resetModules()
    const again = await import('../../../services/executor/egressFiles')
    await again.applyMode(A)
    expect([docker.restartIfRunning.mock.calls.length, mark()]).toEqual([2, false])
  })
  it('a mark left by a write cut short (no restart yet): told at the next call', async () => {
    await applyMode(A)
    fs.writeFileSync(path.join(dir, 'envoy.yaml.pending'), '')
    docker.restartIfRunning.mockClear()
    await applyMode(A)
    expect([docker.restartIfRunning.mock.calls.length, mark()]).toEqual([1, false])
  })
  it('is tried again by itself every 20 seconds until it works, then no more', async () => {
    vi.useFakeTimers()
    fails(); fails()
    await change(alice, { mode: { mode: 'monitor' } })
    await vi.advanceTimersByTimeAsync(20_000)
    expect(docker.restartIfRunning).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(docker.restartIfRunning).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(docker.restartIfRunning).toHaveBeenCalledTimes(3)
  })
  it('a new never list too; one round for a sandbox, none for one that is gone', async () => {
    vi.useFakeTimers()
    fails(); fails()
    const all = () => executor().call(egress, 'egress.applyAll', {})
    expect(await all()).toEqual([{ sandbox: A, error: 'docker is gone' }])
    expect(await all()).toEqual([{ sandbox: A, error: 'docker is gone' }])
    fs.rmSync(dir, { recursive: true }); forgetSandboxDir()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(docker.restartIfRunning).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })
  it('a change of the base list alone asks nothing of it', async () => {
    await change(alice, { mode: { base_list: false } })
    expect(docker.restartIfRunning).not.toHaveBeenCalled()
  })
})

describe("the web's part around it (actions.ts)", () => {
  const t = { host: 'a.example', port: 443 }
  it('one refused lets the next go on; changes and what ran out meanwhile do not wait for each other for good', async () => {
    const [first, second] = await Promise.allSettled([remove(A, alice, t), allow(A, alice, { entries: [t] })])
    expect(first).toMatchObject({ status: 'rejected', reason: { status: 404, message: 'No such entry: a.example:443' } })
    expect(second.status).toBe('fulfilled')
    await Promise.all([allow(A, alice, { entries: [{ host: 'b.example' }] }), change(egress, { expire: true }), allow(A, boss, { entries: [{ host: 'c.example' }] })])
    expect(hosts()).toEqual(['a.example', 'b.example', 'c.example'])
  })
  it('a removed entry waits again, a refused removal changes nothing', async () => {
    await allow(A, boss, { entries: [t] })
    const before = stateOf(A)
    await expect(remove(A, alice, t)).rejects.toMatchObject({ status: 403 })
    expect([stateOf(A), waitingOf(A)]).toEqual([before, []])
    await remove(A, boss, t)
    expect(waitingOf(A)).toMatchObject([{ ...t, was: 'removed' }])
  })
  it('the audit log has what was done: for an hour, and private open ended by block mode', async () => {
    const granted = { detail: {} }, blocked = { detail: {} }
    await runAuditCall(granted, () => allow(A, alice, { entries: [t, t], for: '1h' }))
    expect(granted.detail).toEqual({ entries: '1: a.example:443', for: '1h' })
    rules([], { mode: 'monitor', privateOpen: true })
    await runAuditCall(blocked, () => setMode(A, boss, { mode: 'block' }))
    expect(blocked.detail).toEqual({ mode: 'block', private_open: false })
    expect(stateOf(A)).not.toHaveProperty('privateOpen')
  })
})

describe('egress.ping', () => {
  const ping = (set: import('../../../services/executor/ops').PingSet) => executor().call(egress, 'egress.ping', { name: A, set })
  const sent = () => docker.execRun.mock.calls.map(c => c[1])
  const admins = (host: string, over: Partial<Entry> = {}) => entry(host, { ping: true, role: 'admin', by: 'admin', ...over })

  it('only to what an admin\'s entry lets it: its own address, or any public one while a name is allowed', async () => {
    rules([entry('a.example')])
    for (const set of [{ add: [{ ip: '94.199.48.135' }] }, { replace: [{ ip: '94.199.48.135' }] }]) await expect(ping(set)).rejects.toMatchObject({ status: 403 })
    rules([admins('94.199.48.135')])
    await ping({ replace: [{ ip: '94.199.48.135' }] })
    await expect(ping({ add: [{ ip: '94.199.48.136' }] })).rejects.toMatchObject({ status: 403 })
    rules([admins('prog.hu')])
    await ping({ add: [{ ip: '94.199.48.136', timeoutS: 3600 }] })
    for (const ip of ['10.0.0.5', '169.254.169.254', '203.0.113.7', '172.20.0.5', '1.1.1.0/24', '$(id)']) await expect(ping({ add: [{ ip: '94.199.48.136' }, { ip }] })).rejects.toThrow()
    expect(sent()).toEqual([pingReplace([{ ip: '94.199.48.135' }]), pingAddAll([{ ip: '94.199.48.136', timeoutS: 3600 }])])
    expect(sent().every(gatewayCommand)).toBe(true)
  })
  it('never for longer than the entry lasts', async () => {
    rules([admins('prog.hu', { until: new Date(Date.now() + 100_000).toISOString() })])
    await ping({ add: [{ ip: '94.199.48.135' }, { ip: '94.199.48.136', timeoutS: 3600 }, { ip: '94.199.48.137', timeoutS: 5 }] })
    expect(sent()[0].filter(w => /^\d+s$/.test(w)).map(w => parseInt(w))).toEqual([expect.closeTo(100, -1), expect.closeTo(100, -1), 5])
  })
  it('taken out whatever the rules say, closed too; a failure is told', async () => {
    fs.writeFileSync(path.join(root, 'egress.json'), '{')
    await ping({ flush: true })
    await ping({ delete: ['94.199.48.135'] })
    expect(sent()).toEqual([PING_FLUSH, pingDeleteAll(['94.199.48.135'])])
    docker.execRun.mockResolvedValueOnce({ code: 1, stdout: '', stderr: 'No such file' })
    await expect(ping({ flush: true })).rejects.toThrow('nft flush set ended with 1: No such file')
  })
  it('when its gateway started; null while it does not run', async () => {
    const started = () => executor().call(egress, 'egress.gatewayStarted', { name: A })
    expect(await started()).toBe('s1')
    docker.containerRunState.mockResolvedValueOnce({ running: false, startedAt: 's1' })
    expect(await started()).toBeNull()
    expect(docker.containerRunState).toHaveBeenCalledWith('p9m-a-egress')
  })
})
