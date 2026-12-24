import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import { hostRootVolume } from '../../../services/dockerFilter/volumeNames'
import fs from 'fs'
import os from 'os'
import path from 'path'
import yaml from 'js-yaml'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-egress-migration-'))
const sandboxes = path.join(root, 'sandboxes')
const RUNTIMES = path.join(__dirname, '../../../runtimes')
vi.stubEnv('SANDBOXES_DIR', sandboxes)
vi.stubEnv('RUNTIMES_DIR', RUNTIMES)
vi.stubEnv('EGRESS_SETTINGS_FILE', path.join(root, 'data', 'egress.json'))
vi.stubEnv('EGRESS_SEEN_DIR', path.join(root, 'data', 'egress'))
vi.stubEnv('SANDBOX_SUBNET_POOL', '10.213.0.0/16')
vi.stubEnv('EGRESS_NET', '10.214')
vi.stubEnv('EGRESS_FIREWALL', '')
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

// This machine's own networks would be on the never list: none here
vi.mock('node:os', async orig => {
  const real = await orig<typeof import('node:os')>()
  return { ...real, default: { ...real, networkInterfaces: () => ({}) }, networkInterfaces: () => ({}) }
})

/** What compose was asked, in order: op:sandbox:what the file had then (gateway or not) */
const steps: string[] = []
const fileOf = (p: string) => fs.readFileSync(p, 'utf8')
const gated = (p: string) => (yaml.load(fileOf(p)) as { services: Record<string, unknown> }).services.egress ? 'gateway' : 'plain'
const nameOf = (p: string) => path.basename(path.dirname(p))
vi.mock('../../../services/compose', () => ({
  composeUpService: vi.fn(async (p: string, service: string, start: boolean) => { steps.push(`up-service:${nameOf(p)}:${service}:${start ? 'start' : 'no-start'}`) }),
  composeUp: vi.fn(async (p: string) => { steps.push(`up:${nameOf(p)}:${gated(p)}`) }),
  composeCreate: vi.fn(async (p: string) => { steps.push(`create:${nameOf(p)}:${gated(p)}`) }),
  composeDown: vi.fn(async (p: string, o?: { orphans?: boolean }) => { steps.push(`down:${nameOf(p)}${o?.orphans ? ':orphans' : ''}`) }),
}))
it('what a sandbox was: by its own container; one put to sleep whose gateway or frps Docker then refused did not run', async () => {
  const { wasOf } = await import('../../../services/egress/migration')
  const c = (service: string, state: string, error = '') => ({ service, state, error })
  expect(wasOf([c('sandbox', 'exited'), c('frps', 'exited', 'cannot access path'), c('egress', 'created', 'x')])).toBe('stopped')
  expect(wasOf([c('sandbox', 'exited', 'cannot access path'), c('frps', 'exited')])).toBe('running')
  expect(wasOf([c('sandbox', 'exited'), c('frps', 'running')])).toBe('running')
  expect(wasOf([])).toBe('none')
})
const states = new Map<string, { name: string; status: string; finishedAt: string; deepSleepAfter: string; staleNetwork: boolean; error: string }>()
const state = (status: string, error = '') => ({ name: 'x', status, finishedAt: '', deepSleepAfter: '7d', staleNetwork: false, error })
const restarted: string[] = []
const projects = new Map<string, Array<{ service: string; state: string; error: string }>>()
vi.mock('../../../services/docker', () => ({
  // Its project's containers: its sandbox as states has it, and a gateway when its file has one (made from its file),
  // unless a test gives the list itself (projects)
  projectContainers: vi.fn(async (name: string) => {
    if (projects.has(name)) return projects.get(name)!
    const s = states.get(name)
    if (!s) return []
    const file = path.join(sandboxes, 'admin', name, 'docker-compose.yml')
    const gate = fs.existsSync(file) && (yaml.load(fs.readFileSync(file, 'utf8')) as { services: Record<string, unknown> }).services.egress
    const st = s.status === 'running' ? 'running' : 'exited'
    return [{ service: 'sandbox', state: st, error: s.error }, ...(gate ? [{ service: 'egress', state: st, error: '' }] : [])]
  }),
  resolveHostSandboxesDir: vi.fn(async () => '/opt/p9m/opt/sandboxes'),
  restartIfRunning: vi.fn(async (n: string) => { restarted.push(n) }),
  dockerSubnets: vi.fn(async () => []),
}))
vi.mock('../../../services/executor/events', () => ({ announceStarted: vi.fn() }))
vi.mock('../../../services/executor/busy', async orig => ({ ...await orig<typeof import('../../../services/executor/busy')>(), markWoken: vi.fn(), isCreating: vi.fn(() => false) }))
vi.mock('../../../services/sleepPrune', async orig => ({ ...await orig<typeof import('../../../services/sleepPrune')>(), keepLastPrune: vi.fn(async (n: string) => { steps.push(`keep-prune:${n}`) }) }))
// The real one, unless a test makes it fail
vi.mock('../../../services/executor/egressFiles', async orig => {
  const real = await orig<typeof import('../../../services/executor/egressFiles')>()
  return { ...real, applyMode: vi.fn(real.applyMode) }
})
/** Host folders that are not there, in Docker's words */
const gone = new Set<string>()
/** The look each check was given: the round's own, which remembers, or none */
const looks: unknown[] = []
vi.mock('../../../services/executor/ownFolders', async orig => {
  const real = await orig<typeof import('../../../services/executor/ownFolders')>()
  return { ...real, stackOfFiles: vi.fn(async () => 'p9m'), assertMountsAllowed: (name: string, text: string, deps: { look?: unknown } = {}) => looks.push(deps.look) && real.assertMountsAllowed(name, text, { folders: async () => [{ path: '/srv/p9m', what: "Purgatorium's own folder" }], stack: async () => 'p9m', look: async (host, root) => { if (gone.has(host)) throw new Error(`failed to mount local volume: mount ${root}:/var/lib/docker/volumes/${hostRootVolume('p9m', root)}/_data: no such file or directory`); return { options: [], below: [] } } }) }
})
let sysbox: number[] | null = [0, 7, 1]
vi.mock('../../../services/sysboxVersion', async orig => ({ ...await orig<typeof import('../../../services/sysboxVersion')>(), sysboxVersion: vi.fn(async () => sysbox) }))
vi.mock('../../../services/kataVersion', async orig => ({ ...await orig<typeof import('../../../services/kataVersion')>(), kataVersion: vi.fn(async () => [4, 3, 1]) }))

const m = await import('../../../services/egress/migration')
const { setEgressAddress, forgetGateways } = await import('../../../services/egress/gateways')
const { stateOf, EGRESS_FILE, MOVE_FILE } = await import('../../../services/egress/state')
const { applyMode, writeState } = await import('../../../services/executor/egressFiles')
const { hasGateway } = await import('../../../services/egress/compose')
const { EGRESS_IMAGE } = await import('../../../services/egress/image')
const { egressView } = await import('../../../services/egress/view')
const { EgressError } = await import('../../../services/egress/actions')
const { stackOfFiles } = await import('../../../services/executor/ownFolders')
const { fileMount, fileOf: mountedFile } = await import('../../../services/composeFiles')
const { withBinds } = await import('../../helpers/composeBodies')
const { forgetSandboxDir } = await import('../../../services/sandboxPaths')
const { subnetLock, freeSubnet } = await import('../../../services/sandboxSubnet')
const { subnetsInCompose } = await import('../../../services/subnetPool')
const { readMounts, withMounts } = await import('../../../services/hostMounts')
const { assertNotHeld, HeldError, takeLeft } = await import('../../../services/hold')
const { composeUp, composeCreate, composeDown } = await import('../../../services/compose')
const { projectContainers } = await import('../../../services/docker')
const { claimStart, startInProgress } = await import('../../../services/startClaim')
const { setLock } = await import('../../../services/lockWrite')
const { dockerSubnets } = await import('../../../services/docker')
const { markWoken, isCreating } = await import('../../../services/executor/busy')
const { removeOnce } = await import('../../../services/removing')

const OLD = 'ghcr.io/csakaszamok/foxglove:0.14.2-sysbox'
const NEW = 'ghcr.io/csakaszamok/foxglove:0.16.0-sysbox'

/** A runtime file's compose as services/sandbox.ts renders it for a sandbox made before the firewall */
function rendered(runtime: string, name: string, image?: string): string {
  const vars: Record<string, string> = {
    name, raw_name: name.replace(/^p9m-/, ''), runtime_name: runtime, template_name: 'starter', compose_source: 'template',
    created_at: '2026-11-14T00:00:00.000Z', sandbox_path: `admin/${name}`, files_volume: 'p9m_sandboxes', system_dir: `/opt/p9m/opt/sandboxes/admin/${name}/system`, host_domain: 'lvh.me',
    frp_token: 'tok', frps_api_auth: 'p9m:pw', registry_host: 'registry.lvh.me', ui_host: 'console.lvh.me',
    user_host: 'console.lvh.me', idle_timeout: '30m', deep_sleep_after: '7d', owner: '"admin"', cpus: '2', memory: '4g',
    subnet: '10.213.0.0/28', ip_range: '10.213.0.8/29', dns_ip: '10.213.0.2', sleep_prune: 'on',
  }
  const doc = (yaml.load(fs.readFileSync(path.join(RUNTIMES, `${runtime}.yaml`), 'utf8')) as { docker_compose: { services: { sandbox: { image: string } } } }).docker_compose
  if (image) doc.services.sandbox.image = image
  let text = yaml.dump(doc, { lineWidth: -1 })
  for (const [k, v] of Object.entries(vars)) text = text.split(`\${${k}}`).join(v.replace(/\$/g, '$$$$'))
  return text
}
const dirOf = (name: string) => path.join(sandboxes, 'admin', name)
const composeOf = (name: string) => path.join(dirOf(name), 'docker-compose.yml')
function put(name: string, text: string, files: Record<string, string> = {}): void {
  fs.mkdirSync(dirOf(name), { recursive: true })
  fs.writeFileSync(composeOf(name), text)
  // The files it mounts are there, as in any sandbox; Envoy's is written by who makes the gateway
  type Mounting = { services?: Record<string, { volumes?: unknown[] }> } | null
  let doc = null as Mounting
  try { doc = yaml.load(text) as Mounting } catch { /* a test's broken file */ }
  for (const s of Object.values(doc?.services ?? {})) for (const v of s.volumes ?? []) {
    const f = mountedFile(v)
    if (!f || f.file === 'envoy.yaml') continue
    fs.mkdirSync(path.dirname(path.join(dirOf(name), f.file)), { recursive: true })
    fs.writeFileSync(path.join(dirOf(name), f.file), '')
  }
  for (const [f, t] of Object.entries(files)) fs.writeFileSync(path.join(dirOf(name), f), t)
  forgetSandboxDir()
}
const docOf = (name: string) => yaml.load(fileOf(composeOf(name))) as { services: Record<string, { image?: string; networks?: Record<string, { ipv4_address?: string }> }>; networks: Record<string, { ipam?: { config: Array<{ subnet: string }> } }> }
const has = (name: string) => hasGateway(docOf(name))
const there = (name: string, f: string) => fs.existsSync(path.join(dirOf(name), f))
const BLOCK_STATE = { mode: 'block' as const, baseList: false, gateway: true, entries: [{ host: 'example.org', by: 'alice@example.com', role: 'user' as const, at: '2026-12-01T00:00:00.000Z' }] }
const ADMIN = { sub: 'boss@example.com', role: 'admin' as const, via: 'session' as const }

let log: ReturnType<typeof vi.spyOn>, err: ReturnType<typeof vi.spyOn>, warn: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  fs.rmSync(sandboxes, { recursive: true, force: true })
  fs.mkdirSync(sandboxes, { recursive: true })
  forgetSandboxDir()
  forgetGateways()
  steps.length = 0
  restarted.length = 0
  states.clear()
  projects.clear()
  sysbox = [0, 7, 1]
  vi.stubEnv('EGRESS_FIREWALL', '')
  setEgressAddress('10.214.0.2')
  vi.mocked(composeUp).mockImplementation(async (p: string) => { steps.push(`up:${nameOf(p)}:${gated(p)}`) })
  log = vi.spyOn(console, 'log').mockImplementation(() => {})
  err = vi.spyOn(console, 'error').mockImplementation(() => {})
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => { log.mockRestore(); err.mockRestore(); warn.mockRestore() })

const ON = { firewall: true, active: true }

describe('planOf', () => {
  it('EGRESS_FIREWALL=off: the gateway out where there is one, nothing else', async () => {
    put('p9m-a', rendered('sysbox', 'p9m-a', NEW))
    await m.migrateEgress()
    const gatedText = fileOf(composeOf('p9m-a'))
    expect(m.planOf(gatedText, stateOf('p9m-a'), { firewall: false, active: true })).toMatchObject({ kind: 'remove' })
    expect(m.planOf(rendered('sysbox', 'p9m-b', NEW), null, { firewall: false, active: true })).toEqual({ kind: 'none' })
  })
  it('on, but Purgatorium not on egress-net: nothing', () => {
    expect(m.planOf(rendered('sysbox', 'p9m-a', NEW), null, { firewall: true, active: false })).toEqual({ kind: 'none' })
  })
  it('a custom runtime, dind, an image that is not foxglove or cannot move: skipped, saying why', () => {
    const custom = rendered('sysbox', 'p9m-a', NEW).replace('p9m.runtime: sysbox', 'p9m.runtime: mine')
    expect(m.planOf(custom, null, ON)).toMatchObject({ kind: 'skip', why: expect.stringMatching(/custom runtime/) })
    const dind = rendered('sysbox', 'p9m-a', 'ghcr.io/csakaszamok/foxglove:0.11.0-dind').replace('p9m.runtime: sysbox', 'p9m.runtime: dind')
    expect(m.planOf(dind, null, ON)).toMatchObject({ kind: 'skip', why: expect.stringMatching(/dind/) })
    expect(m.planOf(rendered('sysbox', 'p9m-a', 'example.com/mine:1.0'), null, ON)).toMatchObject({ kind: 'skip' })
    expect(m.planOf(rendered('sysbox', 'p9m-a', OLD), null, ON, {})).toMatchObject({ kind: 'skip', why: expect.stringMatching(/cannot move to foxglove 0\.15\.0/) })
    expect(m.planOf(rendered('sysbox', 'p9m-a', OLD), null, ON, { sysbox: 'ghcr.io/csakaszamok/foxglove:0.14.9-sysbox' })).toMatchObject({ kind: 'skip' })
  })
  it('an older image moves in the same plan, with what its runtime now has for stopping', () => {
    const plan = m.planOf(rendered('sysbox', 'p9m-a', OLD), null, ON, { sysbox: NEW })
    expect(plan).toMatchObject({ kind: 'add', network: 'macvlan' })
    const moved = yaml.load((plan as { text: string }).text) as { services: { sandbox: { image: string; environment: Record<string, string> } } }
    expect(moved.services.sandbox.image).toBe(NEW)
    expect(moved.services.sandbox.environment.SLEEP_PRUNE).toBe('on')
    expect(m.needsNewImage(rendered('sysbox', 'p9m-a', OLD))).toBe(true)
    expect(m.needsNewImage(rendered('sysbox', 'p9m-a', NEW))).toBe(false)
  })
  it('No gateway in its rules: none, or the gateway out', () => {
    expect(m.planOf(rendered('sysbox', 'p9m-a', NEW), { ...BLOCK_STATE, gateway: false }, ON)).toEqual({ kind: 'none' })
  })
})

describe('migrateEgress', () => {
  it('a running sandbox without egress.json: monitor, private open, its gateway, its image moved in the same step; down with what it had, then up with the new file', async () => {
    put('p9m-a', rendered('sysbox', 'p9m-a', OLD), { 'daemon.json': '{}' })
    states.set('p9m-a', state('running'))
    expect(await m.migrateEgress()).toEqual(['p9m-a'])
    expect(stateOf('p9m-a')).toEqual({ mode: 'monitor', privateOpen: true, baseList: true, gateway: true, entries: [] })
    expect(has('p9m-a')).toBe(true)
    expect(docOf('p9m-a').services.sandbox.image).toBe(NEW)
    expect(docOf('p9m-a').services.egress.image).toBe(EGRESS_IMAGE)
    // Envoy's file is there before the gateway's container, and the image's log rotation
    expect(there('p9m-a', 'envoy.yaml')).toBe(true)
    expect(JSON.parse(fileOf(path.join(dirOf('p9m-a'), 'daemon.json')))['log-driver']).toBeDefined()
    // Down takes every container of it (the file's and those it no longer names), then up with the new one
    expect(steps).toEqual(['down:p9m-a:orphans', 'up:p9m-a:gateway'])
    expect(markWoken).toHaveBeenCalledWith('p9m-a')
    expect(there('p9m-a', MOVE_FILE)).toBe(false)
  })

  it('one that is not made anew for 0.26 yet is left: its containers could not be made from its file', async () => {
    const old = withBinds(rendered('sysbox', 'p9m-a', NEW), '/opt/p9m/opt/sandboxes/admin/p9m-a')
    put('p9m-a', old)
    expect(await m.migrateEgress()).toEqual([])
    expect(fileOf(composeOf('p9m-a'))).toBe(old)
    expect(steps).toEqual([])
  })

  it('no compose project to name the volume after: left as it is', async () => {
    put('p9m-a', rendered('sysbox', 'p9m-a', NEW))
    const before = fileOf(composeOf('p9m-a'))
    vi.mocked(stackOfFiles).mockRejectedValueOnce(new Error('no compose project'))
    expect(await m.migrateEgress()).toEqual([])
    expect(fileOf(composeOf('p9m-a'))).toBe(before)
    expect(steps).toEqual([])
  })

  it('an egress.json that exists is kept', async () => {
    put('p9m-a', rendered('sysbox', 'p9m-a', NEW))
    writeState('p9m-a', BLOCK_STATE)
    const before = fileOf(path.join(dirOf('p9m-a'), EGRESS_FILE))
    await m.migrateEgress()
    expect(has('p9m-a')).toBe(true)
    expect(fileOf(path.join(dirOf('p9m-a'), EGRESS_FILE))).toBe(before)
  })

  it('a stopped one: down, then made again stopped; a deep-sleeping one: only its files', async () => {
    put('p9m-a', rendered('sysbox', 'p9m-a', NEW))
    put('p9m-b', rendered('sysbox', 'p9m-b', NEW))
    states.set('p9m-a', state('exited'))
    expect(await m.migrateEgress()).toEqual(['p9m-a', 'p9m-b'])
    expect(steps).toEqual(['keep-prune:p9m-a', 'down:p9m-a:orphans', 'create:p9m-a:gateway'])
    expect(has('p9m-b')).toBe(true)
    expect(stateOf('p9m-b')).toMatchObject({ mode: 'monitor', privateOpen: true })
  })

  it.each(['exited', 'running'])('held between its take-down and its new containers (%s): not put back, made at the second pass', async was => {
    put('p9m-a', rendered('sysbox', 'p9m-a', NEW)); states.set('p9m-a', state(was))
    const hold = path.join(dirOf('p9m-a'), 'hold.json'), make = was === 'running' ? 'up' : 'create'
    const up = vi.mocked(was === 'running' ? composeUp : composeCreate)
    up.mockImplementationOnce(async p => { fs.writeFileSync(hold, JSON.stringify({ reason: 'backup', since: 'x', wasRunning: was === 'running', wakeAfter: false })); assertNotHeld(p) })
    takeLeft()
    expect(await m.migrateEgress()).toEqual([])
    expect(has('p9m-a')).toBe(true)
    expect(there('p9m-a', MOVE_FILE)).toBe(true)
    expect(err).not.toHaveBeenCalled()
    expect(JSON.parse(fileOf(hold)).wakeAfter).toBe(was === 'running')
    expect([...takeLeft()]).toEqual(['p9m-a'])
    fs.rmSync(hold); states.clear(); steps.length = 0
    await m.migrateEgress()
    expect(steps.at(-1)).toBe(`${make}:p9m-a:gateway`)
    expect(there('p9m-a', MOVE_FILE)).toBe(false)
  })

  it('one that slept when it was noted, and that a visitor woke since: runs on after it is finished', async () => {
    put('p9m-a', rendered('sysbox', 'p9m-a', NEW)); states.set('p9m-a', state('exited'))
    vi.mocked(composeCreate).mockRejectedValueOnce(new HeldError('p9m-a', { reason: 'backup', since: 'x', wasRunning: false, wakeAfter: false }))
    await m.migrateEgress(); takeLeft()
    expect(JSON.parse(fileOf(path.join(dirOf('p9m-a'), MOVE_FILE))).was).toBe('stopped')
    states.set('p9m-a', state('running')); steps.length = 0
    await m.migrateEgress()
    expect(steps).toEqual(['down:p9m-a:orphans', 'up:p9m-a:gateway'])
    expect(there('p9m-a', MOVE_FILE)).toBe(false)
  })

  it('a move that fails while a hold comes: its way back waits for the second pass too', async () => {
    put('p9m-a', rendered('sysbox', 'p9m-a', NEW)); states.set('p9m-a', state('running'))
    const hold = path.join(dirOf('p9m-a'), 'hold.json')
    vi.mocked(composeUp).mockImplementationOnce(async () => { fs.writeFileSync(hold, JSON.stringify({ reason: 'backup', since: 'x', wasRunning: true })); throw new Error('no space left') })
      .mockImplementationOnce(async p => { assertNotHeld(p) })
    takeLeft()
    await m.migrateEgress()
    expect([...takeLeft()]).toEqual(['p9m-a'])
    fs.rmSync(hold); states.clear()
    expect(await m.migrateEgress()).toEqual(['p9m-a'])
  })

  it('a stopped one whose last start failed is started, as the other migrations do', async () => {
    put('p9m-a', rendered('sysbox', 'p9m-a', NEW))
    states.set('p9m-a', state('exited', 'oops'))
    await m.migrateEgress()
    expect(steps).toEqual(['down:p9m-a:orphans', 'up:p9m-a:gateway'])
  })

  describe('skipped, the file untouched', () => {
    const cases: Array<[string, () => void]> = [
      ['No gateway (gateway: false)', () => { put('p9m-a', rendered('sysbox', 'p9m-a', NEW)); writeState('p9m-a', { ...BLOCK_STATE, gateway: false }) }],
      ['a custom runtime', () => put('p9m-a', rendered('sysbox', 'p9m-a', NEW).replace('p9m.runtime: sysbox', 'p9m.runtime: mine'))],
      ['dind', () => put('p9m-a', rendered('sysbox', 'p9m-a', 'ghcr.io/csakaszamok/foxglove:0.11.0-dind').replace('p9m.runtime: sysbox', 'p9m.runtime: dind'))],
      ['held', () => put('p9m-a', rendered('sysbox', 'p9m-a', NEW), { 'hold.json': JSON.stringify({ reason: 'backup', since: '2026-12-17T00:00:00Z', wasRunning: true, wakeAfter: false }) })],
      ['locked', () => put('p9m-a', rendered('sysbox', 'p9m-a', NEW), { 'lock.json': JSON.stringify({ by: 'alice@example.com', role: 'user', at: '2026-12-17T00:00:00Z' }) })],
      ['locked and asleep', () => put('p9m-a', rendered('sysbox', 'p9m-a', NEW), { 'lock.json': JSON.stringify({ by: 'alice@example.com', role: 'user', at: '2026-12-17T00:00:00Z', asleep: true }) })],
      ['an image that cannot move to 0.15.0 (the host\'s sysbox is too old for it)', () => { sysbox = [0, 6, 0]; put('p9m-a', rendered('sysbox', 'p9m-a', OLD)) }],
    ]
    for (const [what, make] of cases) {
      it(what, async () => {
        make()
        states.set('p9m-a', state('running'))
        const files = () => fs.readdirSync(dirOf('p9m-a')).sort().filter(f => fs.statSync(path.join(dirOf('p9m-a'), f)).isFile()).map(f => [f, fileOf(path.join(dirOf('p9m-a'), f))])
        const before = files()
        expect(await m.migrateEgress()).toEqual([])
        expect(files()).toEqual(before)
        expect(steps).toEqual([])
      })
    }
  })

  describe('with a file it mounts missing', () => {
    const said = () => err.mock.calls.flat().join(' ')
    const LACKS = /p9m-a.*frps\.toml is missing/
    it('it is not taken down, since it could not come back: left as it is, at each start', async () => {
      put('p9m-a', rendered('sysbox', 'p9m-a', NEW))
      fs.rmSync(path.join(dirOf('p9m-a'), 'frps.toml'))
      states.set('p9m-a', state('running'))
      const before = fileOf(composeOf('p9m-a'))
      for (let i = 0; i < 2; i++) {
        expect(await m.migrateEgress()).toEqual([])
        expect(steps).toEqual([])
        expect(fileOf(composeOf('p9m-a'))).toBe(before)
        expect(there('p9m-a', MOVE_FILE)).toBe(false)
      }
      expect(said()).toMatch(LACKS)
    })
    it('nor when its containers are not made from its file', async () => {
      put('p9m-a', rendered('sysbox', 'p9m-a', NEW))
      await m.migrateEgress() // deep sleep: the file only
      fs.rmSync(path.join(dirOf('p9m-a'), 'frps.toml'))
      projects.set('p9m-a', [{ service: 'sandbox', state: 'running', error: '' }])
      await m.migrateEgress()
      expect(steps).toEqual([])
      expect(said()).toMatch(LACKS)
    })
    it("the gateway's own file is no reason: the move writes it", async () => {
      put('p9m-a', rendered('sysbox', 'p9m-a', NEW))
      await m.migrateEgress()
      fs.rmSync(path.join(dirOf('p9m-a'), 'envoy.yaml'))
      fs.writeFileSync(composeOf('p9m-a'), fileOf(composeOf('p9m-a')).replace(EGRESS_IMAGE, 'ghcr.io/csakaszamok/p9m-egress:0.0.1'))
      states.set('p9m-a', state('running'))
      expect(await m.migrateEgress()).toEqual(['p9m-a'])
      expect(there('p9m-a', 'envoy.yaml')).toBe(true)
    })
  })

  describe('with a host folder that is refused now', () => {
    const mounted = (name: string, host = '/srv') => withMounts(rendered('sysbox', name, NEW), [{ host, target: '/mnt/x', readonly: true }], { stack: 'p9m', roots: ['/srv', '/srv/media'] })
    const said = () => err.mock.calls.flat().join(' ')
    beforeEach(() => { vi.stubEnv('HOST_MOUNT_ROOTS', '/srv/media') })
    afterEach(() => { gone.clear(); vi.stubEnv('HOST_MOUNT_ROOTS', '') })
    it('the round looks at a folder once for all its sandboxes; one by itself takes a fresh look', async () => {
      for (const n of ['p9m-a', 'p9m-b']) { put(n, mounted(n, '/srv/media')); states.set(n, state('running')) }
      looks.length = 0
      expect(await m.migrateEgress()).toEqual(['p9m-a', 'p9m-b'])
      expect(looks[0]).toBeTypeOf('function')
      expect(new Set(looks).size).toBe(1)
      looks.length = 0
      put('p9m-a', mounted('p9m-a', '/srv/media'))
      await m.migrateEgressOf('p9m-a')
      expect(looks.length).toBeGreaterThan(0)
      expect(new Set(looks)).toEqual(new Set([undefined]))
    })
    it('a folder that is gone, or whose root left the list: not taken down either; a new gateway image alone waits too', async () => {
      put('p9m-a', mounted('p9m-a', '/srv/media')); states.set('p9m-a', state('running'))
      gone.add('/srv/media')
      expect(await m.migrateEgress()).toEqual([])
      expect(said()).toMatch(/\/srv\/media does not exist/)
      gone.clear(); vi.stubEnv('HOST_MOUNT_ROOTS', '')
      expect(await m.migrateEgress()).toEqual([])
      expect(said()).toMatch(/not at or under a folder of HOST_MOUNT_ROOTS/)
      expect(steps).toEqual([])
      vi.stubEnv('HOST_MOUNT_ROOTS', '/srv/media')
      expect(await m.migrateEgress()).toEqual(['p9m-a'])
      steps.length = 0; gone.add('/srv/media')
      const before = fileOf(composeOf('p9m-a')).replace(EGRESS_IMAGE, `${EGRESS_IMAGE.split(':')[0]}:0.0.1`)
      fs.writeFileSync(composeOf('p9m-a'), before)
      expect(await m.migrateEgress()).toEqual([])
      expect(steps).toEqual([])
      expect(fileOf(composeOf('p9m-a'))).toBe(before)
    })
    it('it is not taken down, since it could not come back: left as it is, the log says to unmount it; the others are moved', async () => {
      put('p9m-a', mounted('p9m-a'))
      put('p9m-b', mounted('p9m-b', '/srv/media'))
      for (const n of ['p9m-a', 'p9m-b']) states.set(n, state('running'))
      const before = fileOf(composeOf('p9m-a'))
      expect(await m.migrateEgress()).toEqual(['p9m-b'])
      expect(steps).toEqual(['down:p9m-b:orphans', 'up:p9m-b:gateway'])
      expect(fileOf(composeOf('p9m-a'))).toBe(before)
      expect(stateOf('p9m-a')).toBeNull()
      expect(there('p9m-a', MOVE_FILE)).toBe(false)
      expect(said()).toMatch(/p9m-a.*\/mnt\/x.*unmount it/)
    })
    it('in deep sleep it has nothing to take down: its file is moved', async () => {
      put('p9m-a', mounted('p9m-a'))
      expect(await m.migrateEgress()).toEqual(['p9m-a'])
      expect(steps).toEqual([])
    })
    it('containers not made from its file: not taken down to be healed either', async () => {
      put('p9m-a', mounted('p9m-a', '/srv/media'))
      await m.migrateEgress() // deep sleep: the file only
      fs.writeFileSync(composeOf('p9m-a'), withMounts(fileOf(composeOf('p9m-a')), [{ host: '/srv', target: '/mnt/x', readonly: true }], { stack: 'p9m', roots: ['/srv', '/srv/media'] }))
      projects.set('p9m-a', [{ service: 'sandbox', state: 'running', error: '' }])
      await m.migrateEgress()
      expect(steps).toEqual([])
      expect(there('p9m-a', MOVE_FILE)).toBe(false)
      expect(said()).toMatch(/unmount it/)
    })
    it('a move left half done: its containers are left as they are, and its note stays', async () => {
      put('p9m-a', mounted('p9m-a', '/srv/media'))
      await m.migrateEgress()
      const text = withMounts(fileOf(composeOf('p9m-a')), [{ host: '/srv', target: '/mnt/x', readonly: true }], { stack: 'p9m', roots: ['/srv', '/srv/media'] })
      put('p9m-a', text, { [MOVE_FILE]: JSON.stringify({ was: 'running', compose: text, daemon: null, egress: null }) })
      await m.migrateEgress()
      expect(steps).toEqual([])
      expect(there('p9m-a', MOVE_FILE)).toBe(true)
    })
    describe('a move left half done, its folder unmounted since', () => {
      const keep = { host: '/srv/media', target: '/mnt/m', readonly: true }
      /** Its note has the folder, its file does not (but one mounted since) */
      const left = () => {
        put('p9m-a', withMounts(rendered('sysbox', 'p9m-a', NEW), [keep], { stack: 'p9m', roots: ['/srv', '/srv/media'] }), { [MOVE_FILE]: JSON.stringify({ was: 'running', compose: mounted('p9m-a'), daemon: '', egress: null }) })
      }
      it('is finished: behind its gateway, up again', async () => {
        left()
        expect(await m.migrateEgress()).toEqual(['p9m-a'])
        expect(steps).toEqual(['down:p9m-a:orphans', 'up:p9m-a:gateway'])
        expect(readMounts(fileOf(composeOf('p9m-a')))).toEqual([keep])
        expect(there('p9m-a', MOVE_FILE)).toBe(false)
      })
      it('put back after a failure: without that folder, with what was mounted since', async () => {
        left()
        vi.mocked(composeUp).mockRejectedValueOnce(new Error('no'))
        expect(await m.migrateEgress()).toEqual([])
        expect(has('p9m-a')).toBe(false)
        expect(readMounts(fileOf(composeOf('p9m-a')))).toEqual([keep])
        expect(fileOf(composeOf('p9m-a'))).not.toContain('/mnt/x')
        expect(steps.at(-1)).toBe('up:p9m-a:plain')
      })
    })
    it('No gateway by an admin: refused, saying what to do', async () => {
      put('p9m-a', mounted('p9m-a', '/srv/media'))
      await m.migrateEgress()
      fs.writeFileSync(composeOf('p9m-a'), withMounts(fileOf(composeOf('p9m-a')), [{ host: '/srv', target: '/mnt/x', readonly: true }], { stack: 'p9m', roots: ['/srv', '/srv/media'] }))
      states.set('p9m-a', state('running'))
      await expect(m.setGateway('p9m-a', false)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('unmount it') })
      expect(steps).toEqual([])
      expect(stateOf('p9m-a')?.gateway).toBe(true)
    })
  })

  it('a locked one is moved once it is unlocked (migrateEgressOf)', async () => {
    put('p9m-a', rendered('sysbox', 'p9m-a', NEW), { 'lock.json': JSON.stringify({ by: 'alice@example.com', role: 'user', at: '2026-12-17T00:00:00Z' }) })
    await m.migrateEgress()
    expect(has('p9m-a')).toBe(false)
    fs.rmSync(path.join(dirOf('p9m-a'), 'lock.json'))
    expect(await m.migrateEgressOf('p9m-a')).toBe(true)
    expect(has('p9m-a')).toBe(true)
  })

  it('a failure: its old files back (egress.json gone again), started again as it ran, tried at the next start', async () => {
    const old = rendered('sysbox', 'p9m-a', OLD)
    put('p9m-a', old, { 'daemon.json': '{}' })
    states.set('p9m-a', state('running'))
    vi.mocked(composeUp).mockImplementationOnce(async (p: string) => { steps.push(`up:${nameOf(p)}:${gated(p)}`); throw new Error('docker says no') })
    expect(await m.migrateEgress()).toEqual([])
    expect(fileOf(composeOf('p9m-a'))).toBe(old)
    expect(fileOf(path.join(dirOf('p9m-a'), 'daemon.json'))).toBe('{}')
    expect(there('p9m-a', EGRESS_FILE)).toBe(false)
    expect(there('p9m-a', MOVE_FILE)).toBe(false)
    expect(steps).toEqual(['down:p9m-a:orphans', 'up:p9m-a:gateway', 'down:p9m-a:orphans', 'up:p9m-a:plain'])
    expect(err).toHaveBeenCalledWith(expect.stringMatching(/p9m-a: left as it is, tried again at the next start \(docker says no\. It is as it was\)/))
    steps.length = 0
    expect(await m.migrateEgress()).toEqual(['p9m-a'])
    expect(has('p9m-a')).toBe(true)
  })

  it('an existing egress.json is put back as it was after a failure', async () => {
    put('p9m-a', rendered('sysbox', 'p9m-a', NEW))
    writeState('p9m-a', BLOCK_STATE)
    const before = fileOf(path.join(dirOf('p9m-a'), EGRESS_FILE))
    vi.mocked(composeUp).mockRejectedValueOnce(new Error('no'))
    states.set('p9m-a', state('running'))
    await m.migrateEgress()
    expect(fileOf(path.join(dirOf('p9m-a'), EGRESS_FILE))).toBe(before)
  })

  it('a failure that cannot even bring it back: the note stays, so the next start does it', async () => {
    const old = rendered('sysbox', 'p9m-a', NEW)
    put('p9m-a', old)
    states.set('p9m-a', state('running'))
    vi.mocked(composeUp).mockRejectedValue(new Error('docker is gone'))
    await m.migrateEgress()
    expect(fileOf(composeOf('p9m-a'))).toBe(old)
    expect(JSON.parse(fileOf(path.join(dirOf('p9m-a'), MOVE_FILE)))).toMatchObject({ was: 'running', compose: old })
    // The next start: its containers are gone (it was taken down); the note says it ran
    states.clear()
    vi.mocked(composeUp).mockImplementation(async (p: string) => { steps.push(`up:${nameOf(p)}:${gated(p)}`) })
    steps.length = 0
    expect(await m.migrateEgress()).toEqual(['p9m-a'])
    expect(steps).toEqual(['down:p9m-a:orphans', 'up:p9m-a:gateway'])
    expect(there('p9m-a', MOVE_FILE)).toBe(false)
  })

  describe('Purgatorium stopped half way', () => {
    it('after the new file was written (its containers down): the next start brings it up as it was, with the new file', async () => {
      const old = rendered('sysbox', 'p9m-a', NEW)
      put('p9m-a', old)
      await m.migrateEgress() // deep asleep: only the files, as a move does them before its containers
      fs.writeFileSync(path.join(dirOf('p9m-a'), MOVE_FILE), JSON.stringify({ was: 'running', compose: old, daemon: null, egress: null }))
      const now = fileOf(composeOf('p9m-a'))
      steps.length = 0
      expect(await m.migrateEgress()).toEqual([])
      expect(steps).toEqual(['down:p9m-a:orphans', 'up:p9m-a:gateway'])
      expect(fileOf(composeOf('p9m-a'))).toBe(now)
      expect(there('p9m-a', MOVE_FILE)).toBe(false)
    })
    it('after the note, before the new file: moved, as the note says it was (running), though it has no containers now', async () => {
      const old = rendered('sysbox', 'p9m-a', NEW)
      put('p9m-a', old, { [MOVE_FILE]: JSON.stringify({ was: 'running', compose: old, daemon: null, egress: null }) })
      expect(await m.migrateEgress()).toEqual(['p9m-a'])
      expect(steps).toEqual(['down:p9m-a:orphans', 'up:p9m-a:gateway'])
      expect(there('p9m-a', MOVE_FILE)).toBe(false)
    })
    it('a note that cannot be read: left as it is, said why', async () => {
      put('p9m-a', rendered('sysbox', 'p9m-a', NEW), { [MOVE_FILE]: '{"was":' })
      expect(await m.migrateEgress()).toEqual([])
      expect(has('p9m-a')).toBe(false)
      expect(err).toHaveBeenCalledWith(expect.stringMatching(/p9m-a: left as it is/))
    })
  })

  it('EGRESS_FIREWALL=off: the gateway taken out the same way, egress.json kept', async () => {
    put('p9m-a', rendered('sysbox', 'p9m-a', NEW))
    await m.migrateEgress()
    writeState('p9m-a', BLOCK_STATE)
    const rules = fileOf(path.join(dirOf('p9m-a'), EGRESS_FILE))
    vi.stubEnv('EGRESS_FIREWALL', 'off')
    states.set('p9m-a', state('running'))
    steps.length = 0
    expect(await m.migrateEgress()).toEqual(['p9m-a'])
    expect(has('p9m-a')).toBe(false)
    expect(docOf('p9m-a').services.sandbox).not.toHaveProperty('dns')
    expect(fileOf(path.join(dirOf('p9m-a'), EGRESS_FILE))).toBe(rules)
    expect(steps).toEqual(['down:p9m-a:orphans', 'up:p9m-a:plain'])
    // and on again: back behind it, the rules as they were, its own /28 kept
    const subnet = docOf('p9m-a').networks.default.ipam!.config[0].subnet
    vi.stubEnv('EGRESS_FIREWALL', '')
    expect(await m.migrateEgress()).toEqual(['p9m-a'])
    expect(has('p9m-a')).toBe(true)
    expect(docOf('p9m-a').networks.default.ipam!.config[0].subnet).toBe(subnet)
    expect(fileOf(path.join(dirOf('p9m-a'), EGRESS_FILE))).toBe(rules)
  })

  it('on, but Purgatorium not on egress-net: nothing moves, said once', async () => {
    setEgressAddress(null)
    put('p9m-a', rendered('sysbox', 'p9m-a', NEW))
    expect(await m.migrateEgress()).toEqual([])
    expect(has('p9m-a')).toBe(false)
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/not on egress-net/))
  })

  it('an older EGRESS_IMAGE: the new one', async () => {
    put('p9m-a', rendered('sysbox', 'p9m-a', NEW))
    await m.migrateEgress()
    fs.writeFileSync(composeOf('p9m-a'), fileOf(composeOf('p9m-a')).split(EGRESS_IMAGE).join('ghcr.io/csakaszamok/p9m-egress:0.9.0'))
    states.set('p9m-a', state('running'))
    steps.length = 0
    expect(await m.migrateEgress()).toEqual(['p9m-a'])
    expect(docOf('p9m-a').services.egress.image).toBe(EGRESS_IMAGE)
    // Only the gateway's container is made anew: the sandbox runs on
    expect(steps).toEqual(['up-service:p9m-a:egress:start'])
    // Asleep: made anew stopped; in deep sleep (no containers): only the file
    fs.writeFileSync(composeOf('p9m-a'), fileOf(composeOf('p9m-a')).split(EGRESS_IMAGE).join('ghcr.io/csakaszamok/p9m-egress:0.9.0'))
    states.set('p9m-a', state('exited'))
    steps.length = 0
    await m.migrateEgress()
    expect(steps).toEqual(['up-service:p9m-a:egress:no-start'])
    fs.writeFileSync(composeOf('p9m-a'), fileOf(composeOf('p9m-a')).split(EGRESS_IMAGE).join('ghcr.io/csakaszamok/p9m-egress:0.9.0'))
    states.clear()
    steps.length = 0
    await m.migrateEgress()
    expect(steps).toEqual([])
    expect(docOf('p9m-a').services.egress.image).toBe(EGRESS_IMAGE)
  })

  // Were its new gateway refused, putting it back would take all its containers down, for good
  it('a newer gateway image, but its containers could not be made again: nothing is touched', async () => {
    put('p9m-a', rendered('sysbox', 'p9m-a', NEW))
    await m.migrateEgress()
    const older = fileOf(composeOf('p9m-a')).split(EGRESS_IMAGE).join('ghcr.io/csakaszamok/p9m-egress:0.9.0')
    fs.writeFileSync(composeOf('p9m-a'), older)
    states.set('p9m-a', state('running'))
    steps.length = 0
    const before = process.env.UI_HOST
    vi.stubEnv('UI_HOST', 'a-x.lvh.me')
    try { expect(await m.migrateEgress()).toEqual([]) } finally { vi.stubEnv('UI_HOST', before) }
    expect(steps).toEqual([])
    expect(fileOf(composeOf('p9m-a'))).toBe(older)
    expect(err).toHaveBeenCalledWith(expect.stringMatching(/could not be made again/))
  })

  describe('the gateway on the image of 0.23.0/0.23.1 (p9m-egress:1.0.0)', () => {
    const PREVIOUS = 'ghcr.io/csakaszamok/p9m-egress:1.0.0'
    /** A sandbox behind its gateway as 0.23.1 made it: the same file, its gateway on PREVIOUS */
    async function onPrevious(name: string, files: Record<string, string> = {}): Promise<string> {
      put(name, rendered('sysbox', name, NEW))
      await m.migrateEgress()
      const text = fileOf(composeOf(name)).split(EGRESS_IMAGE).join(PREVIOUS)
      put(name, text, files)
      steps.length = 0
      return text
    }
    /** The file as it was, but for the gateway's image */
    const withImage = (text: string, image: string) => {
      const doc = yaml.load(text) as { services: Record<string, { image?: string }> }
      doc.services.egress.image = image
      return doc
    }

    it('planOf: the image plan, from the file as it is; on EGRESS_IMAGE nothing', async () => {
      const text = await onPrevious('p9m-a')
      expect(m.planOf(text, stateOf('p9m-a'), ON)).toEqual({ kind: 'image', text })
      expect(m.planOf(text.split(PREVIOUS).join(EGRESS_IMAGE), stateOf('p9m-a'), ON)).toEqual({ kind: 'none' })
      // Off, or No gateway in its rules: taken off, whatever its image
      expect(m.planOf(text, stateOf('p9m-a'), { firewall: false, active: true })).toMatchObject({ kind: 'remove' })
      expect(m.planOf(text, { ...stateOf('p9m-a')!, gateway: false }, ON)).toMatchObject({ kind: 'remove' })
      // Pending (not on egress-net): left as it is
      expect(m.planOf(text, stateOf('p9m-a'), { firewall: true, active: false })).toEqual({ kind: 'none' })
    })

    it('running: only the gateway service\'s image changes in the file, only its container is made anew', async () => {
      const text = await onPrevious('p9m-a')
      const rules = fileOf(path.join(dirOf('p9m-a'), EGRESS_FILE))
      states.set('p9m-a', state('running'))
      vi.mocked(markWoken).mockClear()
      expect(await m.migrateEgress()).toEqual(['p9m-a'])
      expect(yaml.load(fileOf(composeOf('p9m-a')))).toEqual(withImage(text, EGRESS_IMAGE))
      // Not down, not up: the sandbox's container runs on
      expect(steps).toEqual(['up-service:p9m-a:egress:start'])
      expect(markWoken).not.toHaveBeenCalled()
      expect(fileOf(path.join(dirOf('p9m-a'), EGRESS_FILE))).toBe(rules)
      expect(there('p9m-a', MOVE_FILE)).toBe(false)
      expect(log).toHaveBeenCalledWith(`[egress] p9m-a: its gateway on ${EGRESS_IMAGE}`)
      // Done once: the next start finds nothing to do
      steps.length = 0
      expect(await m.migrateEgress()).toEqual([])
      expect(steps).toEqual([])
    })

    it('stopped: the file rewritten, its gateway made anew without being started; the sandbox stays as it is', async () => {
      const text = await onPrevious('p9m-a')
      states.set('p9m-a', state('exited'))
      expect(await m.migrateEgress()).toEqual(['p9m-a'])
      expect(yaml.load(fileOf(composeOf('p9m-a')))).toEqual(withImage(text, EGRESS_IMAGE))
      // Not up, not create: nothing of it is started
      expect(steps).toEqual(['up-service:p9m-a:egress:no-start'])
    })

    it('in deep sleep: only the file, its next wake makes the gateway on EGRESS_IMAGE', async () => {
      const text = await onPrevious('p9m-a')
      expect(await m.migrateEgress()).toEqual(['p9m-a'])
      expect(yaml.load(fileOf(composeOf('p9m-a')))).toEqual(withImage(text, EGRESS_IMAGE))
      expect(steps).toEqual([])
    })

    it('held for a restore, or locked: left on its image at the start; moved once unlocked', async () => {
      const held = await onPrevious('p9m-a', { 'hold.json': JSON.stringify({ reason: 'restore', since: 'x', wasRunning: false, wakeAfter: false, failed: 'Purgatorium was stopped meanwhile' }) })
      const locked = await onPrevious('p9m-b', { 'lock.json': JSON.stringify({ by: 'alice@example.com', role: 'user', at: '2026-12-17T00:00:00Z' }) })
      expect(await m.migrateEgress()).toEqual([])
      expect(fileOf(composeOf('p9m-a'))).toBe(held)
      expect(fileOf(composeOf('p9m-b'))).toBe(locked)
      fs.rmSync(path.join(dirOf('p9m-b'), 'lock.json'))
      expect(await m.migrateEgressOf('p9m-b')).toBe(true)
      expect(docOf('p9m-b').services.egress.image).toBe(EGRESS_IMAGE)
    })
  })

  it("a sandbox already behind its gateway: its Envoy file written again as the rules make it, nothing else", async () => {
    put('p9m-a', rendered('sysbox', 'p9m-a', NEW))
    await m.migrateEgress()
    fs.rmSync(path.join(dirOf('p9m-a'), 'envoy.yaml'))
    states.set('p9m-a', state('running'))
    steps.length = 0
    expect(await m.migrateEgress()).toEqual([])
    expect(there('p9m-a', 'envoy.yaml')).toBe(true)
    expect(restarted).toContain('p9m-a-egress')
    expect(steps).toEqual([])
  })

  it("envoy.yaml changed: another file in its place, which a running gateway never sees, so the gateway is restarted; unchanged: not", async () => {
    put('p9m-a', rendered('sysbox', 'p9m-a', NEW))
    await m.migrateEgress()
    const file = path.join(dirOf('p9m-a'), 'envoy.yaml'), before = fs.statSync(file).ino
    restarted.length = 0
    await applyMode('p9m-a')
    expect([restarted, fs.statSync(file).ino]).toEqual([[], before])
    writeState('p9m-a', BLOCK_STATE)
    await applyMode('p9m-a')
    expect(fs.statSync(file).ino).not.toBe(before)
    expect(restarted).toEqual(['p9m-a-egress'])
  })

  it('a Kata sandbox keeps its own /28 (its dns service holds .2)', async () => {
    put('p9m-k', rendered('kata', 'p9m-k', 'ghcr.io/csakaszamok/foxglove:0.16.0-kata'))
    await m.migrateEgress()
    const doc = docOf('p9m-k')
    expect(doc.networks.default.ipam!.config[0].subnet).toBe('10.213.0.0/28')
    expect(doc.services.egress.networks!.default.ipv4_address).toBe('10.213.0.3')
  })

  describe('two sandboxes never get one address', () => {
    const addresses = (names: string[]) => names.map(n => [docOf(n).networks.default.ipam!.config[0].subnet, docOf(n).services.egress.networks!['egress-net'].ipv4_address])
    it('many moved at once', async () => {
      const names = ['p9m-a', 'p9m-b', 'p9m-c', 'p9m-d']
      for (const n of names) put(n, rendered('sysbox', n, NEW))
      expect(await m.migrateEgress()).toEqual(names)
      const got = addresses(names)
      expect(new Set(got.map(a => a[0])).size).toBe(names.length)
      expect(new Set(got.map(a => a[1])).size).toBe(names.length)
    })
    it('a sandbox created meanwhile (the same lock as a create: sandbox.ts)', async () => {
      const names = ['p9m-a', 'p9m-b', 'p9m-c']
      for (const n of names) put(n, rendered('sysbox', n, NEW))
      for (const n of names) states.set(n, state('running'))
      const { freeEgressIp } = await import('../../../services/egress/gateways')
      // A create takes its /28 and its egress-net address under subnetLock, as services/sandbox.ts does
      const create = () => subnetLock(async () => {
        const block = await freeSubnet()
        put('p9m-new', `services:\n  egress:\n    networks:\n      egress-net: { ipv4_address: ${freeEgressIp()} }\nnetworks:\n  default:\n    ipam:\n      config:\n        - subnet: ${block.subnet}\n`)
        forgetGateways()
      })
      // The create comes while the first move looks for a free /28 (Docker's networks are slow to list)
      let created: Promise<void> = Promise.resolve()
      vi.mocked(dockerSubnets).mockImplementationOnce(async () => { created = create(); await new Promise(r => setTimeout(r, 20)); return [] })
      await m.migrateEgress()
      await created
      const all = [...names, 'p9m-new']
      const subnets = all.flatMap(n => subnetsInCompose(fileOf(composeOf(n))))
      expect(new Set(subnets).size).toBe(all.length)
      const ips = all.map(n => docOf(n).services.egress.networks!['egress-net'].ipv4_address)
      expect(new Set(ips).size).toBe(all.length)
    })
  })
})

describe('what Docker says it runs (C1)', () => {
  it('Docker cannot be asked: nothing written, logged, moved at the next start', async () => {
    const old = rendered('sysbox', 'p9m-a', NEW)
    put('p9m-a', old)
    states.set('p9m-a', state('running'))
    vi.mocked(projectContainers).mockRejectedValueOnce(new Error('connect ENOENT /var/run/docker.sock'))
    expect(await m.migrateEgress()).toEqual([])
    expect(fileOf(composeOf('p9m-a'))).toBe(old)
    expect(there('p9m-a', EGRESS_FILE)).toBe(false)
    expect(there('p9m-a', MOVE_FILE)).toBe(false)
    expect(steps).toEqual([])
    expect(err).toHaveBeenCalledWith(expect.stringMatching(/p9m-a: left as it is, tried again at the next start \(connect ENOENT/))
    expect(await m.migrateEgress()).toEqual(['p9m-a'])
    expect(steps).toEqual(['down:p9m-a:orphans', 'up:p9m-a:gateway'])
  })
  it('a project running without its sandbox container (socat only): running, taken down and brought up', async () => {
    put('p9m-a', rendered('sysbox', 'p9m-a', NEW))
    projects.set('p9m-a', [{ service: 'socat', state: 'running', error: '' }])
    expect(await m.migrateEgress()).toEqual(['p9m-a'])
    expect(steps).toEqual(['down:p9m-a:orphans', 'up:p9m-a:gateway'])
  })
  it("left by the earlier code with a gateway in its file but none among its running containers: made anew at the next start", async () => {
    // Its move went as for one in deep sleep: the file and the rules, no containers made
    put('p9m-a', rendered('sysbox', 'p9m-a', NEW))
    await m.migrateEgress()
    expect(has('p9m-a')).toBe(true)
    expect(steps).toEqual([])
    projects.set('p9m-a', [{ service: 'sandbox', state: 'running', error: '' }, { service: 'socat', state: 'running', error: '' }])
    expect(await m.migrateEgress()).toEqual([])
    expect(steps).toEqual(['down:p9m-a:orphans', 'up:p9m-a:gateway'])
    expect(there('p9m-a', MOVE_FILE)).toBe(false)
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/p9m-a: its containers were not made from its file \(no gateway among them\): made anew from it/))
    // In step now: nothing more
    projects.delete('p9m-a'); states.set('p9m-a', state('running')); steps.length = 0
    await m.migrateEgress()
    expect(steps).toEqual([])
  })
  it('asleep in that state: made anew stopped', async () => {
    put('p9m-a', rendered('sysbox', 'p9m-a', NEW))
    await m.migrateEgress()
    projects.set('p9m-a', [{ service: 'sandbox', state: 'exited', error: '' }])
    await m.migrateEgress()
    expect(steps).toEqual(['keep-prune:p9m-a', 'down:p9m-a:orphans', 'create:p9m-a:gateway'])
  })
  it('a gateway container its file no longer names (the way back cut short): taken away', async () => {
    put('p9m-a', rendered('sysbox', 'p9m-a', NEW))
    states.set('p9m-a', state('running'))
    await m.migrateEgress()
    vi.stubEnv('EGRESS_FIREWALL', 'off')
    states.clear()
    await m.migrateEgress() // as in deep sleep: only the file
    expect(has('p9m-a')).toBe(false)
    projects.set('p9m-a', [{ service: 'sandbox', state: 'running', error: '' }, { service: 'egress', state: 'running', error: '' }])
    steps.length = 0
    await m.migrateEgress()
    expect(steps).toEqual(['down:p9m-a:orphans', 'up:p9m-a:plain'])
  })
  it('a heal that fails keeps its note: the next start finishes it', async () => {
    put('p9m-a', rendered('sysbox', 'p9m-a', NEW))
    await m.migrateEgress()
    projects.set('p9m-a', [{ service: 'sandbox', state: 'running', error: '' }])
    vi.mocked(composeUp).mockRejectedValueOnce(new Error('no'))
    await m.migrateEgress()
    expect(there('p9m-a', MOVE_FILE)).toBe(true)
    steps.length = 0
    await m.migrateEgress()
    expect(steps).toEqual(['down:p9m-a:orphans', 'up:p9m-a:gateway'])
    expect(there('p9m-a', MOVE_FILE)).toBe(false)
  })
})

describe('created or deleted meanwhile: left alone', () => {
  /** A sandbox behind its gateway whose containers look out of step (a create's or a delete's compose half way) */
  async function halfWay() {
    put('p9m-a', rendered('sysbox', 'p9m-a', NEW))
    await m.migrateEgress()
    projects.set('p9m-a', [{ service: 'sandbox', state: 'running', error: '' }, { service: 'socat', state: 'running', error: '' }])
    steps.length = 0
  }
  it('being created: no heal (socat may be there a moment before the gateway)', async () => {
    await halfWay()
    vi.mocked(isCreating).mockReturnValue(true)
    try { await m.migrateEgress() } finally { vi.mocked(isCreating).mockReturnValue(false) }
    expect(steps).toEqual([])
    expect(there('p9m-a', MOVE_FILE)).toBe(false)
  })
  it('being deleted: no heal (nothing of it brought back)', async () => {
    await halfWay()
    await removeOnce('p9m-a', async () => { await m.migrateEgress(); return '' })
    expect(steps).toEqual([])
    expect(there('p9m-a', MOVE_FILE)).toBe(false)
  })
  it('a create that begins between the first look and the claim: no heal either', async () => {
    await halfWay()
    // The create begins while Docker is asked what it runs (before the heal's claim)
    vi.mocked(projectContainers).mockImplementationOnce(async () => { vi.mocked(isCreating).mockReturnValue(true); return projects.get('p9m-a')! })
    try { await m.migrateEgress() } finally { vi.mocked(isCreating).mockReturnValue(false) }
    expect(steps).toEqual([])
    expect(there('p9m-a', MOVE_FILE)).toBe(false)
    expect(err).toHaveBeenCalledWith(expect.stringMatching(/p9m-a: left as it is.*being created or deleted/))
  })
  it("Envoy's file cannot be written and is not there: no heal, nothing taken down, no directory made", async () => {
    await halfWay()
    fs.rmSync(path.join(dirOf('p9m-a'), 'envoy.yaml'))
    vi.mocked(applyMode).mockRejectedValueOnce(new Error('EIO'))
    await m.migrateEgress()
    expect(steps).toEqual([])
    expect(there('p9m-a', 'envoy.yaml')).toBe(false)
    expect(there('p9m-a', MOVE_FILE)).toBe(false)
    expect(err).toHaveBeenCalledWith(expect.stringMatching(/p9m-a: its gateway's configuration could not be written/))
    expect(err).toHaveBeenCalledWith(expect.stringMatching(/p9m-a: left as it is.*envoy\.yaml is not there/))
  })
  it("a directory at Envoy's file (a start without it): an empty one is replaced and the heal runs", async () => {
    await halfWay()
    fs.rmSync(path.join(dirOf('p9m-a'), 'envoy.yaml'))
    fs.mkdirSync(path.join(dirOf('p9m-a'), 'envoy.yaml'))
    await m.migrateEgress()
    expect(fs.lstatSync(path.join(dirOf('p9m-a'), 'envoy.yaml')).isFile()).toBe(true)
    expect(steps).toEqual(['down:p9m-a:orphans', 'up:p9m-a:gateway'])
  })
  it("a directory with something in it: left, its path named; no heal", async () => {
    await halfWay()
    fs.rmSync(path.join(dirOf('p9m-a'), 'envoy.yaml'))
    fs.mkdirSync(path.join(dirOf('p9m-a'), 'envoy.yaml'))
    fs.writeFileSync(path.join(dirOf('p9m-a'), 'envoy.yaml', 'x'), 'x')
    await m.migrateEgress()
    expect(steps).toEqual([])
    expect(fs.existsSync(path.join(dirOf('p9m-a'), 'envoy.yaml', 'x'))).toBe(true)
    expect(err).toHaveBeenCalledWith(expect.stringMatching(/envoy\.yaml is a directory.*remove it by hand/))
  })
  it('a delete that begins between the take-down and the bringing up: nothing brought back, the note gone', async () => {
    await halfWay()
    let done: Promise<string> | undefined
    let release!: () => void
    vi.mocked(composeDown).mockImplementationOnce(async (p: string) => {
      steps.push(`down:${nameOf(p)}:orphans`)
      done = removeOnce('p9m-a', () => new Promise<string>(r => { release = () => r('') }))
    })
    await m.migrateEgress()
    release(); await done
    expect(steps).toEqual(['down:p9m-a:orphans'])
    expect(there('p9m-a', MOVE_FILE)).toBe(false)
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/p9m-a: .*being deleted.*not brought back/))
  })
  it('a delete that begins during a move: nothing brought back, nothing put back', async () => {
    put('p9m-a', rendered('sysbox', 'p9m-a', NEW))
    states.set('p9m-a', state('running'))
    let done: Promise<string> | undefined
    let release!: () => void
    vi.mocked(composeDown).mockImplementationOnce(async (p: string) => {
      steps.push(`down:${nameOf(p)}:orphans`)
      done = removeOnce('p9m-a', () => new Promise<string>(r => { release = () => r('') }))
    })
    expect(await m.migrateEgress()).toEqual([])
    release(); await done
    expect(steps).toEqual(['down:p9m-a:orphans'])
    expect(there('p9m-a', MOVE_FILE)).toBe(false)
  })
})

describe('one sandbox never stops the others (I1)', () => {
  it('a compose file that is not YAML: logged and left; the next one is moved; half-done moves after it finished', async () => {
    put('p9m-a', 'services: [unclosed\n  sandbox: {')
    put('p9m-b', rendered('sysbox', 'p9m-b', NEW))
    put('p9m-c', rendered('sysbox', 'p9m-c', NEW))
    states.set('p9m-b', state('running'))
    // c: a move cut short: its file already right, its note says it ran
    await m.migrateEgress()
    fs.writeFileSync(path.join(dirOf('p9m-c'), MOVE_FILE), JSON.stringify({ was: 'running', compose: fileOf(composeOf('p9m-c')), daemon: null, egress: null }))
    steps.length = 0
    put('p9m-b', rendered('sysbox', 'p9m-b', NEW))
    fs.rmSync(path.join(dirOf('p9m-b'), EGRESS_FILE))
    expect(await m.migrateEgress()).toEqual(['p9m-b'])
    expect(err).toHaveBeenCalledWith(expect.stringMatching(/p9m-a: left as it is, tried again at the next start/))
    expect(steps).toContain('up:p9m-c:gateway')
    expect(there('p9m-c', MOVE_FILE)).toBe(false)
  })
})

describe('a move is the sandbox\'s start', () => {
  it('claimed while its containers are made anew: a wake meanwhile waits for it', async () => {
    put('p9m-a', rendered('sysbox', 'p9m-a', NEW))
    states.set('p9m-a', state('running'))
    let during: boolean | undefined
    vi.mocked(composeDown).mockImplementationOnce(async (p: string) => { during = startInProgress('p9m-a'); steps.push(`down:${nameOf(p)}:orphans`) })
    await m.migrateEgress()
    expect(during).toBe(true)
    expect(startInProgress('p9m-a')).toBe(false)
  })
  it('a start under way: not moved now, nothing written, tried again', async () => {
    const old = rendered('sysbox', 'p9m-a', NEW)
    put('p9m-a', old)
    states.set('p9m-a', state('running'))
    const claim = claimStart('p9m-a')!
    try { expect(await m.migrateEgress()).toEqual([]) } finally { claim.release() }
    expect(fileOf(composeOf('p9m-a'))).toBe(old)
    expect(steps).toEqual([])
    expect(await m.migrateEgress()).toEqual(['p9m-a'])
  })
  it('locked between the first look and the claim: left for when it is unlocked, nothing written', async () => {
    const old = rendered('sysbox', 'p9m-a', OLD)
    put('p9m-a', old)
    states.set('p9m-a', state('running'))
    // The lock comes while the runtimes' images are asked for (its image is too old), after the first look
    const { sysboxVersion } = await import('../../../services/sysboxVersion')
    vi.mocked(sysboxVersion).mockImplementationOnce(async () => { setLock('p9m-a', 'admin', 'admin'); return [0, 7, 1] })
    expect(await m.migrateEgress()).toEqual([])
    expect(fileOf(composeOf('p9m-a'))).toBe(old)
    expect(steps).toEqual([])
    expect(err).toHaveBeenCalledWith(expect.stringMatching(/p9m-a: left as it is.*is locked: unlock it first/))
  })
})

describe('setGateway (No gateway, by an admin)', () => {
  const view = () => egressView('p9m-a', 'sysbox', ADMIN)
  beforeEach(async () => {
    put('p9m-a', rendered('sysbox', 'p9m-a', NEW))
    writeState('p9m-a', BLOCK_STATE)
    await m.migrateEgress()
    states.set('p9m-a', state('running'))
    steps.length = 0
  })
  it('off: its containers made anew without it, filtered no-gateway, its rules kept; and back', async () => {
    await m.setGateway('p9m-a', false)
    expect(has('p9m-a')).toBe(false)
    expect(stateOf('p9m-a')).toEqual({ ...BLOCK_STATE, gateway: false })
    expect(steps).toEqual(['down:p9m-a:orphans', 'up:p9m-a:plain'])
    expect(view().filtered).toBe('no-gateway')
    // The start after it leaves it so
    steps.length = 0
    const text = fileOf(composeOf('p9m-a'))
    await m.migrateEgress()
    expect(fileOf(composeOf('p9m-a'))).toBe(text)
    expect(steps).toEqual([])
    await m.setGateway('p9m-a', true)
    expect(has('p9m-a')).toBe(true)
    expect(stateOf('p9m-a')).toEqual(BLOCK_STATE)
    expect(steps).toEqual(['down:p9m-a:orphans', 'up:p9m-a:gateway'])
    expect(view().filtered).toBe('yes')
  })
  it('the same again: nothing to do', async () => {
    await m.setGateway('p9m-a', true)
    expect(steps).toEqual([])
  })
  it('Docker refuses: the file and the rules as they were, the sandbox up again, an error', async () => {
    const before = fileOf(composeOf('p9m-a'))
    vi.mocked(composeUp).mockRejectedValueOnce(new Error('docker says no'))
    await expect(m.setGateway('p9m-a', false)).rejects.toThrow(/docker says no\. It is as it was/)
    expect(fileOf(composeOf('p9m-a'))).toBe(before)
    expect(stateOf('p9m-a')).toEqual(BLOCK_STATE)
  })
  it('not now: 409 for a held, locked or unfiltered one, or with the firewall off here', async () => {
    const refused = async () => { const e = await m.setGateway('p9m-a', false).catch(x => x); expect(e).toBeInstanceOf(EgressError); expect(e.status).toBe(409); return e.message as string }
    fs.writeFileSync(path.join(dirOf('p9m-a'), 'lock.json'), JSON.stringify({ by: 'a', role: 'user', at: 'x' }))
    expect(await refused()).toMatch(/locked/)
    fs.rmSync(path.join(dirOf('p9m-a'), 'lock.json'))
    fs.writeFileSync(path.join(dirOf('p9m-a'), 'hold.json'), JSON.stringify({ reason: 'backup', since: 'x', wasRunning: false, wakeAfter: false }))
    expect(await refused()).toMatch(/backed up/)
    fs.rmSync(path.join(dirOf('p9m-a'), 'hold.json'))
    vi.stubEnv('EGRESS_FIREWALL', 'off')
    expect(await refused()).toMatch(/not filtered on this server/)
    vi.stubEnv('EGRESS_FIREWALL', '')
    fs.rmSync(path.join(dirOf('p9m-a'), EGRESS_FILE))
    expect(await refused()).toMatch(/not filtered/)
    expect(has('p9m-a')).toBe(true)
    expect(steps).toEqual([])
  })
})
