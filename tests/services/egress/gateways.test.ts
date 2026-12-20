import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-egress-gateways-'))
vi.stubEnv('SANDBOXES_DIR', root)
vi.stubEnv('EGRESS_SETTINGS_FILE', path.join(root, 'egress.json'))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

const restarted: string[] = []
vi.mock('../../../services/docker', () => ({ restartIfRunning: async (n: string, startedBefore?: number) => { if (startedBefore === undefined) restarted.push(n) } }))

const g = await import('../../../services/egress/gateways')
const { applyMode, writeState } = await import('../../../services/executor/egressFiles')
const { forgetSandboxDir } = await import('../../../services/sandboxPaths')

const compose = (ip: string, subnet = '10.213.0.0/28') =>
  `services:\n  egress:\n    networks:\n      egress-net: { ipv4_address: ${ip} }\nnetworks:\n  default:\n    ipam:\n      config:\n        - subnet: ${subnet}\n`
const put = (name: string, text: string) => {
  fs.mkdirSync(path.join(root, 'admin', name), { recursive: true })
  fs.writeFileSync(path.join(root, 'admin', name, 'docker-compose.yml'), text)
}
let clock = Date.parse('2026-12-17T00:00:00Z')
/** The address index is read again after a second */
const later = () => { clock += 2000; vi.setSystemTime(clock) }

beforeEach(() => {
  fs.rmSync(path.join(root, 'admin'), { recursive: true, force: true })
  forgetSandboxDir()
  vi.useFakeTimers({ toFake: ['Date'] })
  later()
  restarted.length = 0
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

describe('egressNet', () => {
  it('the subnet, the bridge and our address', () => {
    expect(g.egressNet({})).toEqual({ subnet: '10.214.0.0/16', via: '10.214.0.1', purgatorium: '10.214.0.2', warnings: [] })
  })
  it('a bad EGRESS_NET is a warning, not a throw', () => {
    const n = g.egressNet({ EGRESS_NET: '192.168' })
    expect(n.warnings).toHaveLength(1)
    expect(n.warnings[0]).toMatch(/EGRESS_NET/)
    expect(n.subnet).toBe('')
  })
})

describe('sandboxAt', () => {
  it('the sandbox whose gateway has that address', () => {
    put('p9m-a', compose('10.214.1.0'))
    put('p9m-b', compose('10.214.1.1'))
    expect(g.sandboxAt('10.214.1.0')).toBe('p9m-a')
    expect(g.sandboxAt('10.214.1.1')).toBe('p9m-b')
    expect(g.sandboxAt('10.214.1.2')).toBeNull()
    expect(g.sandboxAt('::ffff:10.214.1.0')).toBe('p9m-a')
    for (const bad of ['', 'x', '10.214.1.0/32', undefined as unknown as string]) expect(g.sandboxAt(bad)).toBeNull()
  })
  it('follows a compose file that changes or goes', () => {
    put('p9m-a', compose('10.214.1.0'))
    expect(g.sandboxAt('10.214.1.0')).toBe('p9m-a')
    later()
    put('p9m-a', compose('10.214.1.10'))
    later()
    expect(g.sandboxAt('10.214.1.0')).toBeNull()
    expect(g.sandboxAt('10.214.1.10')).toBe('p9m-a')
    fs.rmSync(path.join(root, 'admin', 'p9m-a'), { recursive: true })
    later()
    expect(g.sandboxAt('10.214.1.10')).toBeNull()
  })
  it('two files with one address: nobody, and a log line', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    put('p9m-a', compose('10.214.1.0'))
    put('p9m-b', compose('10.214.1.0'))
    expect(g.sandboxAt('10.214.1.0')).toBeNull()
    expect(log).toHaveBeenCalledTimes(1)
    expect(String(log.mock.calls[0])).toMatch(/p9m-a.*p9m-b|p9m-b.*p9m-a/)
  })
})

describe('addressesOf', () => {
  it("the sandbox's gateway and socat on its own network", () => {
    put('p9m-a', compose('10.214.1.0', '10.213.0.32/28'))
    expect(g.addressesOf('p9m-a')).toEqual({ gateway: '10.213.0.35', socat: '10.213.0.36' })
    expect(g.addressesOf('p9m-none')).toBeNull()
  })
})

describe('gatewayAddresses', () => {
  it('every sandbox with a gateway and its address on egress-net; none for one without', () => {
    put('p9m-a', compose('10.214.1.0'))
    put('p9m-b', 'services:\n  sandbox: {}\n')
    put('p9m-c', compose('10.99.1.4'))
    forgetSandboxDir()
    expect(g.gatewayAddresses().sort((x, y) => x.name.localeCompare(y.name))).toEqual([{ name: 'p9m-a', ip: '10.214.1.0' }, { name: 'p9m-c', ip: '10.99.1.4' }])
  })
})

describe('freeEgressIp', () => {
  it('the first address from .1.0 up that no compose file holds', () => {
    expect(g.freeEgressIp()).toBe('10.214.1.0')
    put('p9m-a', compose('10.214.1.0'))
    put('p9m-b', compose('10.214.1.2'))
    expect(g.freeEgressIp()).toBe('10.214.1.1')
  })
  it('sees a file written just now (no cached index)', () => {
    expect(g.sandboxAt('10.214.1.0')).toBeNull()
    put('p9m-a', compose('10.214.1.0'))
    expect(g.freeEgressIp()).toBe('10.214.1.1')
  })
})

describe('applyMode', () => {
  const file = () => path.join(root, 'admin', 'p9m-a', 'envoy.yaml')
  beforeEach(() => put('p9m-a', compose('10.214.1.0')))

  it('writes envoy.yaml; restarts the gateway only when it changed', async () => {
    writeState('p9m-a', { mode: 'block', baseList: true, gateway: true, entries: [] })
    await applyMode('p9m-a')
    const first = fs.readFileSync(file(), 'utf8')
    expect(first).toMatch(/ON_DOWNSTREAM_DATA/)
    expect(first).toMatch(/10\.214\.0\.2/)
    expect(restarted).toEqual(['p9m-a-egress'])
    await applyMode('p9m-a')
    expect(restarted).toEqual(['p9m-a-egress'])
    writeState('p9m-a', { mode: 'monitor', baseList: true, gateway: true, entries: [] })
    await applyMode('p9m-a')
    expect(fs.readFileSync(file(), 'utf8')).not.toBe(first)
    expect(restarted).toEqual(['p9m-a-egress', 'p9m-a-egress'])
  })
  it('monitor mode: private ranges, the host and the never list still wait; private open lets private ones connect at once', async () => {
    writeState('p9m-a', { mode: 'monitor', baseList: true, gateway: true, entries: [] })
    await applyMode('p9m-a')
    const text = fs.readFileSync(file(), 'utf8')
    expect(text).toMatch(/address_prefix: 192\.168\.0\.0\s+prefix_len: 16/)
    expect(text).toMatch(/address_prefix: 169\.254\.0\.0/)
    writeState('p9m-a', { mode: 'monitor', privateOpen: true, baseList: true, gateway: true, entries: [] })
    await applyMode('p9m-a')
    const open = fs.readFileSync(file(), 'utf8')
    expect(open).not.toMatch(/address_prefix: 192\.168\.0\.0\s+prefix_len: 16/)
    // the metadata range is on the never list
    expect(open).toMatch(/address_prefix: 169\.254\.0\.0/)
  })
  it('throws for a sandbox that is not there', async () => {
    await expect(applyMode('p9m-none')).rejects.toThrow()
  })
  it('an empty directory at its place (Docker made it for a start without the file): replaced by the file', async () => {
    writeState('p9m-a', { mode: 'block', baseList: true, gateway: true, entries: [] })
    fs.mkdirSync(file())
    await applyMode('p9m-a')
    expect(fs.lstatSync(file()).isFile()).toBe(true)
    expect(fs.readFileSync(file(), 'utf8')).toMatch(/ON_DOWNSTREAM_DATA/)
  })
  it('a directory with something in it: left as it is, the error names it and what to do', async () => {
    writeState('p9m-a', { mode: 'block', baseList: true, gateway: true, entries: [] })
    fs.mkdirSync(file())
    fs.writeFileSync(path.join(file(), 'x'), 'x')
    await expect(applyMode('p9m-a')).rejects.toThrow(/envoy\.yaml is a directory.*remove it by hand/)
    expect(fs.readFileSync(path.join(file(), 'x'), 'utf8')).toBe('x')
    expect(restarted).toEqual([])
  })
})

// The firewall wanted but not ready is a state of its own: a create, the view and the migration never read it as off
describe('egressStatus: off, pending, active', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.stubEnv('SANDBOXES_DIR', root); vi.stubEnv('EGRESS_SETTINGS_FILE', path.join(root, 'egress.json')) })
  it('before the start has its answer: pending, not off', () => {
    g.egressStartBegins()
    expect(g.egressStatus()).toBe('pending')
    expect(g.egressActive()).toBe(false)
    expect(g.egressPendingWhy()).toMatch(/still starting: try again/)
  })
  it('the start ends: active at its address; off for the run; or still pending (no answer from Docker)', () => {
    g.egressStartBegins(); g.egressStartEnds({ address: '10.214.0.2' })
    expect(g.egressStatus()).toBe('active')
    g.egressStartBegins(); g.egressStartEnds('off')
    expect(g.egressStatus()).toBe('off')
    g.egressStartBegins(); g.egressStartEnds('pending')
    expect(g.egressStatus()).toBe('pending')
    expect(g.egressPendingWhy()).toMatch(/not ready: .*Docker did not answer.*restart Purgatorium/)
  })
  it('EGRESS_FIREWALL=off or a bad EGRESS_NET: off whatever the start said', () => {
    g.egressStartBegins(); g.egressStartEnds('pending')
    vi.stubEnv('EGRESS_FIREWALL', 'off')
    expect(g.egressStatus()).toBe('off')
    vi.stubEnv('EGRESS_FIREWALL', '')
    vi.stubEnv('EGRESS_NET', '192.168')
    expect(g.egressStatus()).toBe('off')
  })
  it('a create in the start window waits for the answer: active, or pending when the start got none', async () => {
    vi.useRealTimers()
    g.egressStartBegins()
    const waits = g.egressStatusSettled(5000)
    setTimeout(() => g.egressStartEnds({ address: '10.214.0.2' }), 20)
    expect(await waits).toBe('active')
    g.egressStartBegins()
    const fails = g.egressStatusSettled(5000)
    setTimeout(() => g.egressStartEnds('pending'), 20)
    expect(await fails).toBe('pending')
  })
  it('waits at most its bound; once settled it does not wait at all', async () => {
    vi.useRealTimers()
    g.egressStartBegins()
    const t = Date.now()
    expect(await g.egressStatusSettled(50)).toBe('pending')
    expect(Date.now() - t).toBeLessThan(2000)
    g.egressStartEnds('pending')
    const u = Date.now()
    expect(await g.egressStatusSettled(5000)).toBe('pending')
    expect(Date.now() - u).toBeLessThan(1000)
  })
})

// What the admin's Outgoing pages say when nothing is filtered: one sentence for each reason, something to do about it
describe('egressOffWhy', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.stubEnv('SANDBOXES_DIR', root); vi.stubEnv('EGRESS_SETTINGS_FILE', path.join(root, 'egress.json')) })
  it('active: none', () => {
    g.egressStartBegins(); g.egressStartEnds({ address: '10.214.0.2' })
    expect(g.egressOffWhy()).toBeNull()
  })
  it('EGRESS_FIREWALL=off in .env, whatever the start said', () => {
    g.egressStartBegins(); g.egressStartEnds({ address: '10.214.0.2' })
    vi.stubEnv('EGRESS_FIREWALL', 'off')
    expect(g.egressOffWhy()).toMatch(/^EGRESS_FIREWALL=off in \.env: .*docker compose up -d\.$/)
  })
  it('a bad EGRESS_NET: its warning, without the WARNING', () => {
    g.egressStartBegins(); g.egressStartEnds('off')
    vi.stubEnv('EGRESS_NET', '192.168')
    const why = g.egressOffWhy()!
    expect(why).toBe(g.egressNet().warnings[0].replace(/^WARNING: /, ''))
    expect(why).toMatch(/EGRESS_NET/)
  })
  it('Docker Engine older than 25.0: the engine warning', async () => {
    const { egressEngineWarning } = await import('../../../services/configWarnings')
    g.egressStartBegins(); g.egressStartEnds('off', g.offBecause.oldEngine(egressEngineWarning('1.43')!))
    expect(g.egressOffWhy()).toMatch(/^Docker's API 1\.43 is older than Docker Engine 25\.0.*Update Docker Engine/)
  })
  it("not on egress-net (an old docker-compose.yml): this release's file to download, and docker compose up -d", () => {
    vi.stubEnv('P9M_PACKAGE_JSON', path.resolve('package.json'))
    g.egressStartBegins(); g.egressStartEnds('off', g.offBecause.notOnEgressNet())
    const version = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8')).version
    expect(g.egressOffWhy()).toContain(`https://github.com/csakaszamok/p9m/releases/download/v${version}/docker-compose.yml`)
    expect(g.egressOffWhy()).toMatch(/not on the egress-net network.*older than this release.*docker compose up -d/)
  })
  it('on egress-net at another address than EGRESS_NET gives', () => {
    g.egressStartBegins(); g.egressStartEnds('off', g.offBecause.wrongAddress('10.214.0.9', '10.214.0.2'))
    expect(g.egressOffWhy()).toMatch(/at 10\.214\.0\.9, not at 10\.214\.0\.2.*EGRESS_NET/)
  })
  it('not in a container', () => {
    g.egressStartBegins(); g.egressStartEnds('off', g.offBecause.notAContainer())
    expect(g.egressOffWhy()).toMatch(/does not run in a container/)
  })
  it('off without a reason given: still a sentence, pointing at the log', () => {
    g.egressStartBegins(); g.egressStartEnds('off')
    expect(g.egressOffWhy()).toMatch(/log says why/)
  })
  it('pending: the pending reason, starting or not ready', () => {
    g.egressStartBegins()
    expect(g.egressOffWhy()).toBe(g.egressPendingWhy())
    g.egressStartEnds('pending')
    expect(g.egressOffWhy()).toMatch(/not ready/)
  })
})
