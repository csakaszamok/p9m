import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest'
import { sandboxMeta } from '../helpers/sandboxMeta'

const ADMIN = { sub: 'admin', role: 'admin', via: 'admin-token' } as const
/** A create with its parameters in a row, as many as a test needs */
const createSandbox = (rawName: string, innerStack = true, idleTimeout?: string, deepSleepAfter?: string, owner = 'admin', template?: string, runtime?: string, sshKeys?: string[], limits?: { cpus: number; memory: number }) =>
  sandboxService.createSandbox(ADMIN, { rawName, innerStack, idleTimeout, deepSleepAfter, owner, template, runtime, sshKeys, limits })

// Real certificates, made once for the whole file: an RSA key takes a second or more, and what is in them is tls.test.ts's
vi.mock('../../services/tls', async orig => {
  const real = await orig<typeof import('../../services/tls')>()
  let made: ReturnType<typeof real.generateCertBundle> | undefined
  return { ...real, generateCertBundle: (...args: Parameters<typeof real.generateCertBundle>) => made ??= real.generateCertBundle(...args) }
})
vi.mock('../../services/docker', () => ({
  listManagedContainers: vi.fn().mockResolvedValue([]),
  resolveHostSandboxesDir: vi.fn().mockResolvedValue('/host/opt/sandboxes'),
  getContainerIdByName: vi.fn().mockResolvedValue('cnt-abc'),
  getContainerStatus: vi.fn().mockResolvedValue('running'),
  containerRunState: vi.fn(async () => null),
  engineApiVersion: vi.fn().mockResolvedValue('1.48'),
  execRun: vi.fn(),
  listedSandboxState: vi.fn(async () => null),
  dockerSubnets: vi.fn(async () => []),
  dockerHostInfo: vi.fn(async () => ({ OperatingSystem: 'Ubuntu 24.04' }))
}))

vi.mock('../../services/compose', () => ({
  composeUp: vi.fn().mockResolvedValue(undefined),
  startUnderWay: vi.fn(() => false),
  composeUpInner: vi.fn().mockResolvedValue(undefined),
  composeStop: vi.fn().mockResolvedValue(undefined),
  composeStart: vi.fn().mockResolvedValue(undefined),
  composeDown: vi.fn().mockResolvedValue(undefined),
}))

// Opening the Sablier session needs Traefik; here only that it is asked for
vi.mock('../../services/wake', () => ({
  primeSablierSession: vi.fn(async () => {}), cancelSablierPrime: vi.fn(async () => {}), sablierStopDone: vi.fn(),
  quietForHold: vi.fn(async () => {}), holdQuietEnded: vi.fn(), quietHolds: vi.fn(() => []),
  findSandboxDirByHost: vi.fn(() => null),
}))
// As the real ones, told when they are called
vi.mock('../../services/executor/busy', async orig => {
  const real = await orig<typeof import('../../services/executor/busy')>()
  return { ...real, markWoken: vi.fn(), markCreating: vi.fn(real.markCreating), creatingDone: vi.fn(real.creatingDone) }
})
let slot: unknown = { ok: true, release: () => {} }
vi.mock('../../services/quota', () => ({ reserveWake: vi.fn(async () => slot) }))
// The 127.0.0.1 filter is tested in appLinks.test; here frps' answer passes through
vi.mock('../../services/appLinks', async orig => {
  const real = await orig<typeof import('../../services/appLinks')>()
  return { ...real, appLinks: vi.fn(async (n: string, _d?: unknown, seen?: string[]) => (seen ?? await real.frpsDomains(n)).map(url => ({ url, port: 0 }))) }
})
vi.mock('../../services/appNames', async orig => ({ ...(await orig<typeof import('../../services/appNames')>()), allGrants: vi.fn(() => []) }))
vi.mock('../../services/executor/sshKeys', () => ({ writeAuthorizedKeys: vi.fn(() => 0), createGeneratedKey: vi.fn(() => '-----BEGIN OPENSSH PRIVATE KEY-----\nx\n') }))
// volumeExcludes and holdsDiskFile as they are: what an archive leaves out is part of what these tests check
vi.mock('../../services/project', async (orig) => ({
  volumeExcludes: (await orig<typeof import('../../services/project')>()).volumeExcludes,
  holdsDiskFile: (await orig<typeof import('../../services/project')>()).holdsDiskFile,
  stopProjectContainers: vi.fn().mockResolvedValue(undefined),
  removeProjectContainers: vi.fn().mockResolvedValue(undefined),
  listProjectVolumes: vi.fn().mockResolvedValue([]),
  exportVolume: vi.fn().mockResolvedValue(undefined),
  removeVolume: vi.fn().mockResolvedValue(undefined)
}))

// The archive's config copy: steps are recorded in place of copying
// sysbox-vm's system folders: the base of its image (a helper container) and its upper folders (owned by Sysbox's root)
const BASE = vi.hoisted(() => ({ ref: 'ghcr.io/csakaszamok/foxglove@sha256:' + 'c'.repeat(64), key: `sha256.${'c'.repeat(64)}.165536.165536`, shift: { uid: 165536, gid: 165536 }, mountpoint: '/data/base/_data' }))
vi.mock('../../services/executor/systemBase', async orig => ({ ...(await orig<typeof import('../../services/executor/systemBase')>()), ensureBase: vi.fn(async () => BASE), makeSystem: vi.fn(async () => ({ system_base: '/data/base/_data', system_dir: '/data/own/_data' })), removeHolder: vi.fn(async () => {}), removeSystemVolume: vi.fn(async () => {}), hasSystemVolume: vi.fn(async () => false), cleanUnusedBases: vi.fn(async () => []) }))
vi.mock('../../services/atomicWrite', async orig => ({ ...(await orig<object>()), syncTree: vi.fn(async () => {}) }))
vi.mock('../../services/sandboxFs', async orig => ({ ...(await orig<typeof import('../../services/sandboxFs')>()), copySandboxDir: vi.fn(), copySandboxFiles: vi.fn() }))
// Sandbox directories on the mocked fs: /opt/sandboxes/admin; new sandboxes are written to /opt/sandboxes/<owner>/<name>
vi.mock('../../services/sandboxPaths', async orig => {
  const flat = await (await import('../helpers/flatSandboxPaths')).flatSandboxPaths(orig) as typeof import('../../services/sandboxPaths')
  return { ...flat, ownerOfSandbox: vi.fn(flat.ownerOfSandbox) }
})

vi.mock('../../services/executor/ownFolders', () => ({ ownStack: async () => null, stackOfFiles: vi.fn(async () => 'mystack') }))
// Whose a name is (tests/services/executor/nameOwners.test.ts): anybody's here, unless a test says otherwise
const undoClaim = vi.hoisted(() => vi.fn())
vi.mock('../../services/executor/nameOwners', () => ({ refuseOthersName: vi.fn(), claimName: vi.fn(() => undoClaim), nameRemoved: vi.fn() }))
// Its removals file in memory: readFileSync is faked here. The web's event worker runs (a delete waits for its forget)
vi.mock('../../services/executor/removals', async orig => (await import('../helpers/memoryRemovals')).memoryRemovals(orig))
vi.mock('fs', async (orig) => {
  const actual = await orig<typeof import('fs')>()
  const mocked = {
    ...actual,
    existsSync: vi.fn().mockImplementation((p: unknown) =>
      /^\/opt\/(users|sandboxes)/.test(String(p)) ? false : actual.existsSync(p as string)
    ),
    mkdirSync: vi.fn(),
    writeFileSync: vi.fn(),
    renameSync: vi.fn(),
    cpSync: vi.fn(),
    rmSync: vi.fn(),
    readFileSync: vi.fn().mockImplementation((p: unknown, opts?: unknown) =>
      /templates|runtimes/.test(String(p)) ? actual.readFileSync(p as string, opts as BufferEncoding) : 'fake-cert'
    ),
  }
  return { ...mocked, default: mocked }
})

const mockFetch = vi.fn()
vi.stubGlobal('fetch', mockFetch)

vi.stubEnv('DEFAULT_TEMPLATE', 'starter')
vi.stubEnv('DEFAULT_RUNTIME', 'sysbox')
vi.stubEnv('HOST_ADDRESS', '127.0.0.1')
vi.stubEnv('TEMPLATES_DIR', './templates')
/** With templates that generate values (before_script), which none of the shipped ones does: as an administrator's own */
async function withOwnTemplates<T>(run: () => Promise<T>): Promise<T> {
  vi.stubEnv('TEMPLATES_DIR', './tests/fixtures/templates')
  try { return await run() } finally { vi.stubEnv('TEMPLATES_DIR', './templates') }
}
vi.stubEnv('RUNTIMES_DIR', './runtimes')
vi.stubEnv('SANDBOXES_DIR', '/opt/sandboxes')
vi.stubEnv('ARCHIVE_DIR', '/opt/archive')

// The egress gateway: whether Purgatorium is on egress-net (it is not here unless a test says so), the address it
// gives, and the files it writes (tests/services/egress)
vi.mock('../../services/egress/gateways', async orig => ({
  ...(await orig<typeof import('../../services/egress/gateways')>()),
  egressActive: vi.fn(() => false),
  // As egressActive says, unless a test says pending (wanted, not ready)
  egressStatusSettled: vi.fn(async () => (await import('../../services/egress/gateways')).egressActive() ? 'active' : 'off'),
  egressNet: vi.fn(() => ({ subnet: '10.214.0.0/16', via: '10.214.0.1', purgatorium: '10.214.0.2', warnings: [] })),
  freeEgressIp: vi.fn(() => '10.214.1.0'),
  forgetGateways: vi.fn(),
}))
vi.mock('../../services/executor/egressFiles', () => ({ writeState: vi.fn(), applyMode: vi.fn(async () => {}) }))
vi.mock('../../services/egress/settings', async orig => ({ ...(await orig<typeof import('../../services/egress/settings')>()), settings: vi.fn(() => ({ base: [], never: [], newMode: 'block', ownersMayMonitor: true })) }))
vi.mock('../../services/egress/seen', () => ({ forget: vi.fn() }))
vi.mock('../../services/executor/innerLink', async orig => ({ ...(await orig<typeof import('../../services/executor/innerLink')>()), dropInner: vi.fn() }))
vi.mock('../../services/egress/beforeStart', () => ({ envoyBeforeStart: vi.fn(async () => {}), imageBeforeStop: vi.fn(async () => null) }))

vi.mock('../../services/sleptByHand', () => ({ markSleptByHand: vi.fn() }))
// Its backups: whether one runs, and what there is (tests/services/backup)
vi.mock('../../services/backup/run', () => ({ cancelBackup: vi.fn(async () => {}) }))
vi.mock('../../services/backup/state', () => ({ backupState: vi.fn(() => null), STATE_FILE: 'backup.json', MANIFEST_FILE: 'backup-manifest.json' }))
vi.mock('../../services/backup/stateWrite', () => ({ recordDeleted: vi.fn() }))

import { cancelBackup } from '../../services/backup/run'
import { backupState } from '../../services/backup/state'
import { recordDeleted } from '../../services/backup/stateWrite'
import { sandboxService } from '../../services/sandbox'
import { freeRawName } from '../../services/sandboxNames'
import { sandboxOps, daemonJson, COREFILE, GATEWAY_COREFILE } from '../../services/executor/sandboxOps'
import { diskDefault } from '../../services/diskUsage'
import { fileMount, fileOf } from '../../services/composeFiles'
import { volumeTarget } from '../../services/dataVolumes'
import { measureOnce } from '../../services/diskSampler'
import { isRemoving } from '../../services/removing'
const realFs = await vi.importActual<typeof import('fs')>('fs')
import { listManagedContainers, dockerSubnets, dockerHostInfo } from '../../services/docker'
import { _resetQemuHost } from '../../services/qemuHost'
import { primeSablierSession, cancelSablierPrime, sablierStopDone } from '../../services/wake'
import { ownerOfSandbox } from '../../services/sandboxPaths'
import { writeAuthorizedKeys } from '../../services/executor/sshKeys'
import { allGrants } from '../../services/appNames'
import { composeUp, composeUpInner, composeDown, composeStart, composeStop } from '../../services/compose'
import { listProjectVolumes, exportVolume, removeVolume, stopProjectContainers, removeProjectContainers } from '../../services/project'
import fs from 'fs'
import yaml from 'js-yaml'
import { ownerDirName, sandboxDir, forgetSandboxDir } from '../../services/sandboxPaths'
import { copySandboxDir, copySandboxFiles } from '../../services/sandboxFs'
import { runAuditCall } from '../../services/audit/context'
import { egressActive, egressStatusSettled, freeEgressIp, forgetGateways } from '../../services/egress/gateways'
import { applyMode, writeState } from '../../services/executor/egressFiles'
import { settings as egressSettings } from '../../services/egress/settings'
import { forget as forgetSeen } from '../../services/egress/seen'
import { withoutGateway, type ComposeDoc } from '../../services/egress/compose'
import { announced } from '../helpers/executorEvents'
import { newKeyPair, signKeys } from '../../services/login/seal'
import { proofCheck, useProofs } from '../../services/executor/proof'
import { setLoginForTests } from '../../services/login/index'
import { claimName, nameRemoved, refuseOthersName } from '../../services/executor/nameOwners'
import { startExecutorEvents, type EventWorker } from '../../services/executorEvents'

// The web's event worker, as in the server: what it does after the executor's work happens here too
let worker: EventWorker
beforeAll(() => { worker = startExecutorEvents(undefined, { retryMs: 10 }) })
afterAll(async () => { await worker.stop() })

// The login service: the files it reads are faked here. ownerLines: the owner's SSH keys
const ownerLines = vi.fn((): string[] => [])
const forgetSandbox = vi.fn((_name: string) => {})
const { privateKey, publicPem } = newKeyPair()
beforeEach(() => {
  useProofs(proofCheck({ keyFile: '(this test)', stat: () => 'one', read: () => publicPem }))
  setLoginForTests({
    proveNow: () => ({ signedIn: false }),
    call: (async (op: string, a: { owner?: string; sandbox?: string }) => op === 'tokens.forget' ? forgetSandbox(a.sandbox!) : op === 'sshKeys.signed' ? signKeys(a.owner!, ownerLines(), privateKey) : op === 'prove' ? { signedIn: false } : null) as never,
  })
})

describe('sandbox service', () => {
  beforeEach(() => {
    mockFetch.mockReset()
    vi.mocked(listManagedContainers).mockResolvedValue([])
    vi.mocked(composeUpInner).mockClear()
    // getTunnelUrls: frps API. createSandbox polls until two reads agree, so
    // answer every poll the same way a healthy frps would.
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ proxies: [{ conf: { customDomains: ['p9m-u1-inner-http-echo-port5678.my.local'] } }] })
    })
  })

  it('creates a sandbox and returns certs + extras', async () => {
    const { counterFamilies } = await import('../../services/metrics/counters')
    const counted = () => counterFamilies().find(f => f.name === 'p9m_sandbox_create_duration_seconds')!.samples.find(s => s.suffix === '_count')!.value
    const before = counted()
    const result = await createSandbox('u1', true, undefined, undefined, 'admin', 'starter')
    expect(counted()).toBe(before + 1)
    expect(result.name).toBe('p9m-u1')
    expect(result.docker_host).toBe('')
    expect(result.ca_cert).toMatch(/BEGIN CERTIFICATE/)
    expect(result.client_cert).toMatch(/BEGIN CERTIFICATE/)
    expect(result.client_key).toMatch(/BEGIN.*PRIVATE KEY/)
    // The starter has no Portainer
    expect(result.extras).toEqual({})
    expect(result.tunnel_urls).toEqual(['p9m-u1-inner-http-echo-port5678.my.local'])
    // Its starter stack runs on its Docker already
    expect(result).not.toHaveProperty('docker_starting')
  }, 60000)

  it('without a starter stack the answer says that its Docker is still starting', async () => {
    expect(await createSandbox('u1e', false, undefined, undefined, 'admin', 'starter')).toMatchObject({ name: 'p9m-u1e', docker_starting: true })
  }, 60000)

  it("a runtime of one's own without frps: its Docker is ready when its starter stack runs on it", async () => {
    const real = await vi.importActual<typeof import('fs')>('fs')
    const dir = real.mkdtempSync(require('path').join(require('os').tmpdir(), 'p9m-runtimes-'))
    const runtime = yaml.load(real.readFileSync('./runtimes/sysbox.yaml', 'utf8')) as { docker_compose: { services: Record<string, unknown> } }
    delete runtime.docker_compose.services.frps; delete runtime.docker_compose.services.socat
    real.writeFileSync(`${dir}/direct.yaml`, yaml.dump(runtime))
    vi.stubEnv('RUNTIMES_DIR', dir)
    try {
      const made = await createSandbox('u1d', true, undefined, undefined, 'admin', 'starter', 'direct')
      expect(composeUpInner).toHaveBeenCalled()
      expect(made).not.toHaveProperty('docker_starting')
    } finally { vi.stubEnv('RUNTIMES_DIR', './runtimes') }
  }, 60000)

  it("a name that was another user's: refused before anything is made", async () => {
    vi.mocked(refuseOthersName).mockImplementationOnce(() => { throw Object.assign(new Error('another user'), { code: 'NAME_OWNED' }) })
    vi.mocked(fs.mkdirSync).mockClear(); vi.mocked(fs.writeFileSync).mockClear(); vi.mocked(claimName).mockClear()
    await expect(createSandbox('u1n', true, undefined, undefined, 'bob@x.io')).rejects.toMatchObject({ code: 'NAME_OWNED' })
    expect(refuseOthersName).toHaveBeenLastCalledWith('u1n', 'bob@x.io')
    expect([fs.mkdirSync, fs.writeFileSync, claimName].map(f => vi.mocked(f as () => unknown).mock.calls.length)).toEqual([0, 0, 0])
  })
  it('the name is written down as its owner\'s before its folder is made; not written down, nothing is made', async () => {
    const steps: string[] = []
    vi.mocked(claimName).mockImplementationOnce((raw, owner) => { steps.push(`claim ${raw} ${owner}`); return undoClaim })
    vi.mocked(fs.mkdirSync).mockImplementation(((p: string) => { if (/p9m-u1w$/.test(String(p))) steps.push('folder') }) as never)
    await createSandbox('u1w', true, undefined, undefined, 'bob@x.io', 'starter')
    expect(steps.slice(0, 2)).toEqual(['claim u1w bob@x.io', 'folder'])
    vi.mocked(fs.mkdirSync).mockReset()
    vi.mocked(claimName).mockImplementationOnce(() => { throw new Error('disk full') })
    await expect(createSandbox('u1x', true, undefined, undefined, 'bob@x.io', 'starter')).rejects.toThrow('disk full')
    expect(fs.mkdirSync).not.toHaveBeenCalled()
    // Its folder cannot be made: the name is given back
    undoClaim.mockClear()
    vi.mocked(fs.mkdirSync).mockImplementation(((p: string) => { if (/p9m-u1y$/.test(String(p))) throw new Error('no space') }) as never)
    try { await expect(createSandbox('u1y', true, undefined, undefined, 'bob@x.io', 'starter')).rejects.toThrow('no space') } finally { vi.mocked(fs.mkdirSync).mockReset() }
    expect(undoClaim).toHaveBeenCalledTimes(1)
  }, 60000)

  // The executor checks a creator token's list on every call: what it made is on it for the rest of the request
  it("a creator token's caller reaches the sandbox it made at once", async () => {
    const creator = { sub: 'admin', role: 'admin' as const, via: 'token' as const, tokenId: 't1', creator: ['p9m-old'] }
    await sandboxService.createSandbox(creator, { rawName: 'u1c', innerStack: true, owner: 'admin', template: 'starter' })
    expect(creator.creator).toEqual(['p9m-old', 'p9m-u1c'])
  }, 60000)

  // How long it took, for its Details (Created in): the time the log's "[create] … ready in" line gives
  it('keeps how long the create took in the sandbox directory', async () => {
    const noted = vi.spyOn(sandboxOps, 'noteCreatedIn')
    await createSandbox('u1t', true, undefined, undefined, 'admin', 'starter')
    expect(noted).toHaveBeenCalledExactlyOnceWith('p9m-u1t', expect.any(Number))
    noted.mockRestore()
    vi.mocked(fs.writeFileSync).mockClear()
    vi.mocked(sandboxDir).mockReturnValueOnce('/opt/sandboxes/admin/p9m-u1t')
    await sandboxOps.noteCreatedIn('p9m-u1t', 42400.4)
    expect(fs.writeFileSync).toHaveBeenCalledExactlyOnceWith('/opt/sandboxes/admin/p9m-u1t/created-in', '42400\n')
  }, 60000)

  it('the portainer template returns its address and password', async () => {
    const result = await withOwnTemplates(() => createSandbox('u1p', true, undefined, undefined, 'admin', 'portainer'))
    expect(result.extras.portainer_password).toBeTruthy()
    expect(result.extras.portainer_url).toBeTruthy()
  }, 60000)

  it('keeps tunnel URLs already seen when a later frps poll fails', async () => {
    mockFetch.mockReset()
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ proxies: [{ conf: { customDomains: ['p9m-u3-inner-http-echo-port5678.my.local'] } }] })
    })
    mockFetch.mockResolvedValue({ ok: false, json: async () => ({}) })
    // Every later poll fails, so the loop runs all 10 × 3s waits: fast-forward them.
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    try {
      let done = false
      const pending = createSandbox('u3', true, undefined, undefined, 'admin', 'starter').finally(() => { done = true })
      while (!done) await vi.advanceTimersByTimeAsync(3000)
      const result = await pending
      expect(result.tunnel_urls).toEqual(['p9m-u3-inner-http-echo-port5678.my.local'])
    } finally {
      vi.useRealTimers()
    }
  }, 60000)

  // Two users at once with one name: both passed "does it exist" before either made its directory, and both went on
  it('the same name twice at once: one is created, the other refused', async () => {
    const both = await Promise.allSettled([
      createSandbox('twin', true, undefined, undefined, 'ann@example.com'),
      createSandbox('twin', true, undefined, undefined, 'bob@example.com'),
    ])
    expect(both.map(r => r.status).sort()).toEqual(['fulfilled', 'rejected'])
    const refused = both.find(r => r.status === 'rejected') as PromiseRejectedResult
    expect(String(refused.reason)).toMatch(/already exists/)
  }, 60000)

  it('throws if name already exists', async () => {
    vi.mocked(listManagedContainers).mockResolvedValueOnce([
      sandboxMeta({ name: 'p9m-dup', template: 't', status: 'running', container_id: 'abc', created_at: '' })
    ])
    await expect(createSandbox('dup')).rejects.toThrow('already exists')
  }, 60000)

  it('rejects a new name that is an existing name plus "-something" (would steal its Traefik routes)', async () => {
    vi.mocked(listManagedContainers).mockResolvedValueOnce([
      sandboxMeta({ name: 'p9m-alice', template: 't', status: 'running', container_id: 'abc', created_at: '' })
    ])
    await expect(createSandbox('alice-inner')).rejects.toThrow('conflicts with an existing sandbox')
    // Its frps would answer for the cache the sandboxes pull images through
    await expect(createSandbox('registry-cache')).rejects.toThrow("p9m-registry-cache is one of Purgatorium's own services")
  }, 60000)

  it('rejects a new name that an existing longer name would shadow (reverse direction)', async () => {
    vi.mocked(listManagedContainers).mockResolvedValueOnce([
      sandboxMeta({ name: 'p9m-alice-inner', template: 't', status: 'running', container_id: 'abc', created_at: '' })
    ])
    await expect(createSandbox('alice')).rejects.toThrow('conflicts with an existing sandbox')
  }, 60000)

  it('rejects a name an app name granted to another sandbox holds', async () => {
    vi.mocked(listManagedContainers).mockResolvedValueOnce([])
    vi.mocked(allGrants).mockReturnValueOnce([{ sandbox: 'p9m-other', grant: 'aaa-*' }])
    await expect(createSandbox('aaa-x')).rejects.toThrow('aaa-*')
  }, 60000)

  it('never draws a name a grant holds', async () => {
    vi.mocked(allGrants).mockReturnValue([{ sandbox: 'p9m-other', grant: 'aaa-*' }])
    const { nameTakenByGrant } = await import('../../services/appNames')
    for (let i = 0; i < 20; i++) { const n = freeRawName(); if (n) expect(nameTakenByGrant(n, ['aaa-*'])).toBeNull() }
    vi.mocked(allGrants).mockReturnValue([])
  }, 60000)

  it("rejects a name whose router would answer for Purgatorium's own address (UI_HOST)", async () => {
    vi.stubEnv('UI_HOST', 'console-admin.lvh.me')
    try {
      vi.mocked(listManagedContainers).mockResolvedValueOnce([])
      await expect(createSandbox('console')).rejects.toThrow("would take Purgatorium's own address console-admin.lvh.me")
    } finally { vi.stubEnv('UI_HOST', '') }
  }, 60000)

  it('allows a name that merely starts with an existing name but is not prefix+dash', async () => {
    vi.mocked(listManagedContainers).mockResolvedValueOnce([
      sandboxMeta({ name: 'p9m-alice', template: 't', status: 'running', container_id: 'abc', created_at: '' })
    ])
    const result = await createSandbox('alicex', false)
    expect(result.name).toBe('p9m-alicex')
  }, 60000)

  it('rejects a name-prefix conflict against a deep-sleeping sandbox dir, not just live containers', async () => {
    const realExists = vi.mocked(fs.existsSync).getMockImplementation()!
    vi.mocked(fs.existsSync).mockImplementation(p => p === '/opt/sandboxes/admin' || realExists(p))
    vi.spyOn(fs, 'readdirSync').mockReturnValue(['p9m-bob'] as unknown as ReturnType<typeof fs.readdirSync>)
    try {
      await expect(createSandbox('bob-inner')).rejects.toThrow('conflicts with an existing sandbox')
    } finally {
      vi.mocked(fs.existsSync).mockImplementation(realExists)
      vi.mocked(fs.readdirSync).mockRestore()
    }
  }, 60000)

  it('throws on stop for unknown sandbox', async () => {
    await expect(sandboxService.stopSandbox(ADMIN, 'nobody')).rejects.toThrow('not found')
  })

  it('fills the Sablier idle timeout with a 30m default', async () => {
    vi.mocked(fs.writeFileSync).mockClear()
    await createSandbox('idle1', false)
    const compose = vi.mocked(fs.writeFileSync).mock.calls
      .find(c => c[0] === '/opt/sandboxes/admin/p9m-idle1/docker-compose.yml')?.[1] as string
    expect(compose).toMatch(/plugin\.sablier\.sessionDuration: 30m/)
    expect(compose).not.toContain('${idle_timeout}')
  }, 60000)

  it('lets the caller override the Sablier idle timeout', async () => {
    vi.mocked(fs.writeFileSync).mockClear()
    await createSandbox('idle2', false, '2m')
    const compose = vi.mocked(fs.writeFileSync).mock.calls
      .find(c => c[0] === '/opt/sandboxes/admin/p9m-idle2/docker-compose.yml')?.[1] as string
    expect(compose).toMatch(/plugin[.]sablier[.]sessionDuration: 2m/)
  }, 60000)

  it('writes an idle timeout of off (never sleep) as a 10-year Sablier session', async () => {
    vi.mocked(fs.writeFileSync).mockClear()
    await createSandbox('idle3', false, 'off')
    const compose = vi.mocked(fs.writeFileSync).mock.calls
      .find(c => c[0] === '/opt/sandboxes/admin/p9m-idle3/docker-compose.yml')?.[1] as string
    expect(compose).toMatch(/plugin[.]sablier[.]sessionDuration: 87600h/)
  }, 60000)

  it('labels the sandbox with deep_sleep_after, 7d by default', async () => {
    vi.mocked(fs.writeFileSync).mockClear()
    await createSandbox('ds1', false)
    await createSandbox('ds2', false, undefined, '12h')
    const compose = (n: string) => vi.mocked(fs.writeFileSync).mock.calls
      .find(c => c[0] === `/opt/sandboxes/admin/p9m-${n}/docker-compose.yml`)?.[1] as string
    expect(compose('ds1')).toMatch(/p9m\.deep_sleep_after: 7d/)
    expect(compose('ds2')).toMatch(/p9m\.deep_sleep_after: 12h/)
  }, 60000)

  it('labels the sandbox with its owner', async () => {
    vi.mocked(fs.writeFileSync).mockClear()
    await createSandbox('own1', false, undefined, undefined, 'alice@example.com')
    const compose = vi.mocked(fs.writeFileSync).mock.calls
      .find(c => c[0] === '/opt/sandboxes/alice@example.com/p9m-own1/docker-compose.yml')?.[1] as string
    expect(compose).toMatch(/p9m\.owner: "alice@example\.com"/)
  }, 60000)

  it("writes a new sandbox into its owner's directory, and mounts its files from there", async () => {
    vi.mocked(fs.writeFileSync).mockClear()
    await createSandbox('dir1', false, undefined, undefined, 'Bob@Example.com')
    const compose = vi.mocked(fs.writeFileSync).mock.calls
      .find(c => c[0] === '/opt/sandboxes/bob@example.com/p9m-dir1/docker-compose.yml')?.[1] as string
    const doc = yaml.load(compose) as { services: { sandbox: { volumes: unknown[] } }; volumes: Record<string, unknown> }
    const files = doc.services.sandbox.volumes.map(fileOf).filter(f => f !== null)
    expect(files.length).toBeGreaterThan(3)
    for (const f of files) expect(f.own).toBe('bob@example.com/p9m-dir1')
    expect(doc.volumes.p9m_files).toEqual({ external: true, name: 'mystack_sandboxes' })
    expect(compose).not.toContain('/host/')
  }, 60000)

  it('refuses to create a sandbox when opt/sandboxes is not mounted from the host', async () => {
    vi.stubEnv('SANDBOXES_DIR', '')
    try {
      await expect(createSandbox('nomount')).rejects.toThrow('opt/sandboxes is not mounted')
    } finally { vi.stubEnv('SANDBOXES_DIR', '/opt/sandboxes') }
  }, 60000)

  // The host path of opt/sandboxes unknown (p9m could not inspect its own container): a sandbox mounted under a guess
  // restarts for ever ("Instance name file not found"); refused before anything is written, saying what to set
  it('refuses to create a sandbox when the host path of opt/sandboxes cannot be told', async () => {
    const { resolveHostSandboxesDir } = await import('../../services/docker')
    vi.mocked(resolveHostSandboxesDir).mockResolvedValueOnce('/opt/sandboxes')
    vi.stubEnv('HOST_SANDBOXES_DIR', '')
    vi.mocked(composeUp).mockClear(); vi.mocked(fs.writeFileSync).mockClear()
    try {
      await expect(createSandbox('guess1')).rejects.toThrow('HOST_SANDBOXES_DIR')
      expect(composeUp).not.toHaveBeenCalled()
      expect(vi.mocked(fs.writeFileSync).mock.calls.filter(c => String(c[0]).includes('p9m-guess1'))).toEqual([])
    } finally { vi.stubEnv('HOST_SANDBOXES_DIR', '') }
  }, 60000)

  it('creates under /opt/sandboxes when HOST_SANDBOXES_DIR says that is the host path', async () => {
    const { resolveHostSandboxesDir } = await import('../../services/docker')
    vi.mocked(resolveHostSandboxesDir).mockResolvedValueOnce('/opt/sandboxes')
    vi.stubEnv('HOST_SANDBOXES_DIR', '/opt/sandboxes')
    try {
      await expect(createSandbox('real1', false)).resolves.toBeTruthy()
    } finally { vi.stubEnv('HOST_SANDBOXES_DIR', '') }
  }, 60000)

  it('refuses a name that exists only in the legacy layout (not moved yet)', async () => {
    const realExists = vi.mocked(fs.existsSync).getMockImplementation()!
    vi.mocked(fs.existsSync).mockImplementation(p => p === '/opt/sandboxes/admin/p9m-old1' || realExists(p))
    try {
      await expect(createSandbox('old1')).rejects.toThrow('Sandbox already exists')
    } finally { vi.mocked(fs.existsSync).mockImplementation(realExists) }
  }, 60000)

  it('safely quotes owners containing YAML-special characters', async () => {
    const cases: Array<[string, string]> = [
      ['&a@x.com', '&a@x.com'],
      ['!bob@x.com', '!bob@x.com'],
      ['*a@x.com', '*a@x.com'],
      ['{a}@x.com', '{a}@x.com'],
      ['a$b@x.com', 'a$$b@x.com']
    ]
    for (const [i, [owner, expected]] of cases.entries()) {
      vi.mocked(fs.writeFileSync).mockClear()
      const rawName = `own-special-${i}`
      await createSandbox(rawName, false, undefined, undefined, owner)
      const compose = vi.mocked(fs.writeFileSync).mock.calls
        
        .find(c => c[0] === `/opt/sandboxes/${ownerDirName(owner)}/p9m-${rawName}/docker-compose.yml`)?.[1] as string
      const parsed = yaml.load(compose) as { services: { sandbox: { labels: Record<string, string> } } }
      expect(parsed.services.sandbox.labels['p9m.owner']).toBe(expected)
    }
  }, 60000)

  const written = (name: string, file: string) => vi.mocked(fs.writeFileSync).mock.calls
    .find(c => /^\/opt\/sandboxes\/[^/]+\//.test(String(c[0])) && String(c[0]).endsWith(`/${name}/${file}`))?.[1] as string | undefined
  // ${…} that Purgatorium itself fills in; anything else is left for docker compose
  const OURS = /\$\{(name|raw_name|template_name|runtime_name|compose_source|created_at|files_volume|sandbox_path|system_dir|system_base|host_domain|frp_token|frps_api_auth|idle_timeout|deep_sleep_after|owner|demo_password|cpus|memory|disk_mb|sleep_prune|subnet|ip_range|dns_ip|portainer_[a-z_]+)\}/

  // What its runtime provides, kept with the sandbox: an edited or removed runtime file does not change it
  it("stamps a new sandbox with its runtime's capabilities", async () => {
    vi.mocked(fs.writeFileSync).mockClear()
    await createSandbox('cap1', false)
    const labels = (yaml.load(written('p9m-cap1', 'docker-compose.yml')!) as { services: { sandbox: { labels: Record<string, string> } } }).services.sandbox.labels
    expect(labels['p9m.docker']).toBe('true')
    expect(labels['p9m.apps']).toBe('labels')
  }, 60000)

  // A runtime that runs no Docker: no Docker certificates, daemon.json, inner folder or inner stack
  it('a Docker-free sandbox gets no Docker certificates, daemon.json or inner stack', async () => {
    const real = await vi.importActual<typeof import('fs')>('fs')
    const dir = real.mkdtempSync(require('path').join(require('os').tmpdir(), 'p9m-runtimes-'))
    const sysbox = real.readFileSync('./runtimes/sysbox.yaml', 'utf8').replace(/^daemon_json:[\s\S]*?(?=^docker_compose:)/m, '')
    real.writeFileSync(`${dir}/vm.yaml`, `capabilities: { docker: false, apps: declared }\n${sysbox}`)
    vi.stubEnv('RUNTIMES_DIR', dir)
    try {
      vi.mocked(fs.writeFileSync).mockClear(); vi.mocked(fs.mkdirSync).mockClear(); vi.mocked(composeUpInner).mockClear()
      await createSandbox('nd1', true, undefined, undefined, 'admin', 'starter', 'vm')
      const writes = vi.mocked(fs.writeFileSync).mock.calls.map(c => String(c[0]).replace(/\\/g, '/')).filter(p => p.includes('/p9m-nd1/'))
      expect(writes.some(p => p.includes('/certs/'))).toBe(false)
      expect(writes.some(p => p.endsWith('/daemon.json'))).toBe(false)
      expect(writes.some(p => p.includes('/inner/'))).toBe(false)
      expect(vi.mocked(fs.mkdirSync).mock.calls.some(c => String(c[0]).endsWith('/p9m-nd1/inner'))).toBe(false)
      expect(composeUpInner).not.toHaveBeenCalled()
      const labels = (yaml.load(written('p9m-nd1', 'docker-compose.yml')!) as { services: { sandbox: { labels: Record<string, string> } } }).services.sandbox.labels
      expect(labels['p9m.docker']).toBe('false')
    } finally { vi.stubEnv('RUNTIMES_DIR', './runtimes') }
  }, 60000)

  // VM (no Docker): starts with no declared ports, and frpc's include file for them
  it('a VM sandbox gets an empty ports list and its frpc include file', async () => {
    vi.mocked(fs.writeFileSync).mockClear()
    await createSandbox('vm1', false, undefined, undefined, 'admin', 'empty', 'sysbox-vm')
    const writes = vi.mocked(fs.writeFileSync).mock.calls.filter(c => String(c[0]).replace(/\\/g, '/').includes('/p9m-vm1/'))
    const ports = writes.find(c => /\/ports\.json(\.\d+\.tmp)?$/.test(String(c[0]).replace(/\\/g, '/')))
    expect(ports?.[1]).toBe('[]\n')
    expect(writes.some(c => /\/ports\/p9m\.toml(\.\d+\.tmp)?$/.test(String(c[0]).replace(/\\/g, '/')))).toBe(true)
    expect(writes.some(c => String(c[0]).includes('/certs/'))).toBe(false)
    const labels = (yaml.load(written('p9m-vm1', 'docker-compose.yml')!) as { services: { sandbox: { labels: Record<string, string> } } }).services.sandbox.labels
    expect(labels['p9m.docker']).toBe('false')
  }, 60000)

  it('a VM sandbox\'s system folders are overlays of its image\'s base, pinned, with its own upper folders; /root, /home, /srv stay volumes', async () => {
    const { ensureBase, makeSystem } = await import('../../services/executor/systemBase')
    vi.mocked(ensureBase).mockClear()
    vi.mocked(makeSystem).mockClear()
    await createSandbox('vm2', false, undefined, undefined, 'admin', 'empty', 'sysbox-vm')
    expect(vi.mocked(ensureBase).mock.calls[0]).toEqual([expect.stringMatching(/\/foxglove:[\d.]+-sysbox-vm$/), ['etc', 'usr', 'var', 'opt']])
    expect(vi.mocked(makeSystem).mock.calls[0]).toEqual(['p9m-vm2', expect.stringMatching(/\/admin\/p9m-vm2$/), ['etc', 'usr', 'var', 'opt'], BASE])
    const doc = yaml.load(written('p9m-vm2', 'docker-compose.yml')!) as { services: { sandbox: { volumes: unknown[] } }; volumes: Record<string, { driver_opts?: Record<string, string>; labels?: object } | null> }
    expect(doc.volumes.system).toEqual({ labels: { 'p9m.system': 'mystack' } })
    expect(doc.services.sandbox.volumes).toContainEqual({ type: 'volume', source: 'system_usr', target: '/usr', volume: { nocopy: true } })
    expect(doc.services.sandbox.volumes).toContain('sandbox_home:/home')
    expect(doc.volumes.system_usr!.driver_opts).toEqual({ type: 'overlay', device: 'overlay',
      o: 'lowerdir=/data/base/_data/usr,upperdir=/data/own/_data/usr/upper,workdir=/data/own/_data/usr/work' })
    expect(doc.volumes.sandbox_root).toBeNull()
    expect(Object.keys(doc.volumes).filter(v => v.startsWith('sandbox_') || v.startsWith('system_')).sort()).toEqual(['sandbox_home', 'sandbox_root', 'sandbox_srv', 'system_etc', 'system_opt', 'system_usr', 'system_var'])
  }, 60000)

  it('a Docker sandbox still gets them', async () => {
    vi.mocked(fs.writeFileSync).mockClear()
    await createSandbox('nd2', false, undefined, undefined, 'admin', 'empty', 'sysbox')
    const writes = vi.mocked(fs.writeFileSync).mock.calls.map(c => String(c[0]).replace(/\\/g, '/')).filter(p => p.includes('/p9m-nd2/'))
    expect(writes.some(p => p.endsWith('/certs/server/cert.pem'))).toBe(true)
    expect(writes.some(p => p.endsWith('/daemon.json'))).toBe(true)
  }, 60000)

  it("gives a new sandbox's frps API a password, which socat's health check uses", async () => {
    vi.mocked(fs.writeFileSync).mockClear()
    await createSandbox('fa1', false)
    const auth = /\[webServer\][\s\S]*user = "(\w+)"\npassword = "([0-9a-f]{32})"/.exec(written('p9m-fa1', 'frps.toml')!)
    expect(auth).not.toBeNull()
    const socat = (yaml.load(written('p9m-fa1', 'docker-compose.yml')!) as { services: { socat: { environment: Record<string, string>; healthcheck: { test: string[] } } } }).services.socat
    expect(socat.environment.FRPS_API_AUTH).toBe(`${auth![1]}:${auth![2]}`)
    expect(socat.healthcheck.test[1]).toContain('http://$$FRPS_API_AUTH@127.0.0.1:7500/')
  }, 60000)

  // Docker keeps a container's log without end unless told otherwise: every start of a sandbox adds its dockerd's lines
  it("rotates the logs of every container of a new sandbox on the host", async () => {
    vi.mocked(fs.writeFileSync).mockClear()
    await createSandbox('lg1', false)
    const services = (yaml.load(written('p9m-lg1', 'docker-compose.yml')!) as { services: Record<string, { logging?: unknown }> }).services
    expect(Object.keys(services).length).toBeGreaterThan(1)
    for (const s of Object.values(services)) expect(s.logging).toEqual({ driver: 'json-file', options: { 'max-size': '10m', 'max-file': '3' } })
  }, 60000)

  // Docker Engine 25+: socat is checked every 0.5 s while it starts, so the router shows up sooner
  it("keeps socat's start_interval on an engine that takes it", async () => {
    vi.mocked(fs.writeFileSync).mockClear()
    await createSandbox('si1', false)
    const socat = (yaml.load(written('p9m-si1', 'docker-compose.yml')!) as { services: { socat: { healthcheck: Record<string, unknown> } } }).services.socat
    expect(socat.healthcheck.start_interval).toBe('500ms')
  }, 60000)

  // A request to its address while it is being created must not start it a second time (see wake.ts)
  it('marks a sandbox as being created for the whole create, also when it fails', async () => {
    const { markCreating, creatingDone } = await import('../../services/executor/busy')
    vi.mocked(markCreating).mockClear(); vi.mocked(creatingDone).mockClear()
    await createSandbox('mc1', false)
    expect(markCreating).toHaveBeenCalledWith('p9m-mc1')
    expect(creatingDone).toHaveBeenCalledWith('p9m-mc1')
    vi.mocked(markCreating).mockClear(); vi.mocked(creatingDone).mockClear()
    await expect(createSandbox('mc2', false, undefined, undefined, 'admin', 'no-such-template')).rejects.toThrow()
    expect(creatingDone).toHaveBeenCalledWith('p9m-mc2')
  }, 60000)

  // Its app links must work when the create answers: the request that opens the Sablier session goes through the
  // sandbox's router, so once it passes the address answers too (and nobody lands on the waiting page)
  it('waits for the router (opening the Sablier session) before it answers, on short tries', async () => {
    vi.mocked(primeSablierSession).mockClear()
    vi.mocked(primeSablierSession).mockResolvedValueOnce(true as never)
    await createSandbox('ps1', true, undefined, undefined, 'admin', 'starter')
    expect(primeSablierSession).toHaveBeenCalledTimes(1)
    expect(primeSablierSession).toHaveBeenCalledWith('p9m-ps1', 40, 250)
  }, 60000)

  it('a router not there within those tries: the session keeps being opened in the background', async () => {
    vi.mocked(primeSablierSession).mockClear()
    vi.mocked(primeSablierSession).mockResolvedValueOnce(false as never)
    await createSandbox('ps2', true, undefined, undefined, 'admin', 'starter')
    expect(primeSablierSession).toHaveBeenCalledWith('p9m-ps2', 40, 250)
    // The same prime of its run goes on with slower tries (primeRun)
    await vi.waitFor(() => expect(primeSablierSession).toHaveBeenCalledWith('p9m-ps2', 140, 1000))
  }, 60000)

  // No app, no link to wait for; its router would come only after frpc's readiness marker's 15 s
  it.each([['ps3', true, 'empty'], ['ps4', false, 'starter']])('no app to answer (%s): answers without waiting for the router', async (raw, stack, template) => {
    vi.mocked(primeSablierSession).mockClear()
    await announced()
    // A router that never comes: the create answers all the same
    vi.mocked(primeSablierSession).mockImplementation(() => new Promise(() => {}))
    try { await createSandbox(raw, stack, undefined, undefined, 'admin', template) } finally { vi.mocked(primeSablierSession).mockReset().mockResolvedValue(true as never) }
    // Its session: the event worker's, from its start's event
    expect(await announced()).toContainEqual(expect.objectContaining({ kind: 'sandbox.started', name: `p9m-${raw}` }))
  }, 60000)

  it('skips the inner stack and the before_script when createInnerStack is false', async () => {
    vi.mocked(fs.writeFileSync).mockClear()
    const result = await createSandbox('u2', false)
    expect(result.name).toBe('p9m-u2')
    expect(vi.mocked(composeUpInner)).not.toHaveBeenCalled()
    expect(result.tunnel_urls).toEqual([])
    expect(result.extras).toEqual({})
    expect(written('p9m-u2', 'inner/docker-compose.yml')).toBeUndefined()
  }, 60000)

  for (const runtime of ['kata', 'sysbox']) {
    for (const template of ['starter', 'claude-code']) {
      it(`${runtime} + ${template}: the outer compose from the runtime, labelled with both names`, async () => {
        vi.mocked(fs.writeFileSync).mockClear()
        const raw = `m-${runtime}-${template}`
        await createSandbox(raw, false, undefined, undefined, 'admin', template, runtime)
        const outer = written(`p9m-${raw}`, 'docker-compose.yml')!
        const labels = (yaml.load(outer) as { services: { sandbox: { labels: Record<string, string> } } }).services.sandbox.labels
        expect(labels['p9m.runtime']).toBe(runtime)
        expect(labels['p9m.template']).toBe(template)
        expect(outer).not.toMatch(OURS)
        expect(outer).not.toContain('privileged')
        if (runtime === 'sysbox') expect(outer).toContain('runtime: sysbox-runc')
        else {
          // The first /28 of the default pool: the dns service at its first address after the gateway
          expect(outer).toContain('runtime: kata')
          expect(outer).toContain('subnet: 10.213.0.0/28')
          expect(outer).toContain('ipv4_address: 10.213.0.2')
          const sb = (yaml.load(outer) as { services: { sandbox: { environment: Record<string, string> } } }).services.sandbox
          expect(sb.environment.DNS_SERVER).toBe('10.213.0.2')
        }
      }, 60000)
    }
  }

  it('qemu + starter: an unprivileged container with /dev/kvm, the guest root under /vm/rootfs, the inner Docker disk sized, no DNS service or subnet', async () => {
    vi.mocked(fs.writeFileSync).mockClear()
    await createSandbox('qm1', false, undefined, undefined, 'admin', 'starter', 'qemu')
    const outer = written('p9m-qm1', 'docker-compose.yml')!
    expect(outer).not.toMatch(OURS)
    expect(outer).not.toContain('${subnet}')
    const doc = yaml.load(outer) as { services: Record<string, Record<string, unknown> & { labels: Record<string, string>; environment: Record<string, string>; volumes: unknown[] }>; networks: Record<string, unknown> }
    const sb = doc.services.sandbox
    for (const key of ['privileged', 'runtime', 'cap_add', 'security_opt', 'device_cgroup_rules']) expect(sb[key], key).toBeUndefined()
    expect(sb.devices).toEqual(['/dev/kvm'])
    expect(sb.stop_grace_period).toBe('4m')
    expect(doc.services.dns).toBeUndefined()
    expect(sb.environment.DNS_SERVER).toBeUndefined()
    expect(Object.keys(doc.networks)).toEqual(['traefik-net'])
    expect(sb.labels['p9m.runtime']).toBe('qemu')
    expect(sb.labels['p9m.exec']).toBe('p9m-vm-exec')
    expect(sb.labels['p9m.guest-root']).toBe('/vm/rootfs')
    expect(String(sb.environment.VM_DOCKER_DISK_MB)).toBe(String(diskDefault().bytes / 1024 ** 2))
    for (const v of sb.volumes) expect(volumeTarget(v), JSON.stringify(v)).toMatch(/^\/vm\/rootfs\//)
    expect(sb.volumes).toEqual(expect.arrayContaining([
      'docker_data:/vm/rootfs/var/lib/docker',
      { ...fileMount('admin/p9m-qm1', 'certs/server', '/vm/rootfs/certs/server', 'ro') },
    ]))
  }, 60000)

  // The per-name lock lets two different names through together: each must still get its own /28
  it('two concurrent kata creates get different subnets', async () => {
    vi.mocked(fs.writeFileSync).mockClear()
    const realExists = vi.mocked(fs.existsSync).getMockImplementation()!
    const realRead = vi.mocked(fs.readFileSync).getMockImplementation()!
    // The sandbox directories are the ones whose compose file is written, and that file reads back as written
    const composed = () => vi.mocked(fs.writeFileSync).mock.calls.map(c => /^\/opt\/sandboxes\/admin\/([^/]+)\/docker-compose\.yml$/.exec(String(c[0]))?.[1]).filter((n): n is string => !!n)
    vi.mocked(fs.existsSync).mockImplementation(p => p === '/opt/sandboxes/admin' || realExists(p))
    const readdir = vi.spyOn(fs, 'readdirSync').mockImplementation(((p: fs.PathLike) => p === '/opt/sandboxes/admin' ? composed() : realFs.readdirSync(p)) as typeof fs.readdirSync)
    vi.mocked(fs.readFileSync).mockImplementation(((p: fs.PathOrFileDescriptor, o?: unknown) => {
      const n = /^\/opt\/sandboxes\/admin\/([^/]+)\/docker-compose\.yml$/.exec(String(p))?.[1]
      return (n && written(n, 'docker-compose.yml')) ?? realRead(p, o as never)
    }) as typeof fs.readFileSync)
    // Docker answers two overlapping asks together, a lone one after 2 s: without the lock both creates would read
    // the sandbox directories before either wrote its compose file
    const pending = new Map<() => void, ReturnType<typeof setTimeout>>()
    vi.mocked(dockerSubnets).mockImplementation(() => new Promise<string[]>(resolve => {
      const done = () => { clearTimeout(pending.get(done)); pending.delete(done); resolve([]) }
      pending.set(done, setTimeout(done, 2000))
      if (pending.size >= 2) [...pending.keys()].forEach(d => d())
    }))
    try {
      await Promise.all(['kc1', 'kc2'].map(raw => createSandbox(raw, false, undefined, undefined, 'admin', 'starter', 'kata')))
      const subnetOf = (n: string) => /subnet: (\S+)/.exec(written(n, 'docker-compose.yml')!)?.[1]
      expect(subnetOf('p9m-kc1')).toMatch(/^10\.213\.0\.\d+\/28$/)
      expect(subnetOf('p9m-kc2')).toMatch(/^10\.213\.0\.\d+\/28$/)
      expect(subnetOf('p9m-kc1')).not.toBe(subnetOf('p9m-kc2'))
    } finally {
      vi.mocked(fs.existsSync).mockImplementation(realExists)
      vi.mocked(fs.readFileSync).mockImplementation(realRead)
      readdir.mockRestore()
      vi.mocked(dockerSubnets).mockImplementation(async () => [])
    }
  }, 60000)

  it('writes the Corefile for a runtime with a dns service', async () => {
    vi.mocked(fs.writeFileSync).mockClear()
    await createSandbox('cf1', false, undefined, undefined, 'admin', 'starter', 'kata')
    expect(written('p9m-cf1', 'Corefile')).toBe(COREFILE)
    expect(COREFILE).toBe('.:53 {\n  forward . 127.0.0.11\n  cache 5\n  errors\n}\n')
    await createSandbox('cf2', false, undefined, undefined, 'admin', 'starter', 'sysbox')
    expect(written('p9m-cf2', 'Corefile')).toBeUndefined()
  }, 60000)

  it.each([['off', 'off'], [undefined, 'on'], ['on', 'on'], ['whatever', 'on']])('SLEEP_PRUNE=%s: the sandbox gets SLEEP_PRUNE "%s"', async (setting, want) => {
    const saved = process.env.SLEEP_PRUNE
    if (setting === undefined) delete process.env.SLEEP_PRUNE; else process.env.SLEEP_PRUNE = setting
    vi.mocked(fs.writeFileSync).mockClear()
    try {
      await createSandbox('sp1', false, undefined, undefined, 'admin', 'starter', 'sysbox')
      const outer = written('p9m-sp1', 'docker-compose.yml')!
      const sb = (yaml.load(outer) as { services: { sandbox: { environment: Record<string, string> } } }).services.sandbox
      expect(sb.environment.SLEEP_PRUNE).toBe(want)
    } finally {
      if (saved === undefined) delete process.env.SLEEP_PRUNE; else process.env.SLEEP_PRUNE = saved
    }
  }, 60000)

  describe('the egress gateway', () => {
    type Doc = { services: Record<string, { environment?: Record<string, string>; labels?: Record<string, string>; volumes?: string[]; networks?: unknown }>; networks: Record<string, unknown> }
    const TEMPLATE: Record<string, string> = { sysbox: 'starter', kata: 'starter', qemu: 'starter', 'sysbox-vm': 'empty' }
    /** The compose file as written, without what is new at every create (its tokens, its time) */
    const outerOf = (name: string): Doc => {
      const doc = yaml.load(written(name, 'docker-compose.yml')!) as Doc
      doc.services.sandbox.environment!.FRP_TOKEN = 'x'
      doc.services.sandbox.labels!['p9m.created_at'] = 'x'
      doc.services.socat.environment!.FRPS_API_AUTH = 'x'
      return doc
    }
    const writes = (name: string) => vi.mocked(fs.writeFileSync).mock.calls.map(c => String(c[0]).replace(/\\/g, '/')).filter(p => p.includes(`/${name}/`))
    beforeEach(() => {
      vi.mocked(egressActive).mockReturnValue(false)
      for (const f of [writeState, applyMode, freeEgressIp, forgetGateways]) vi.mocked(f).mockClear()
    })
    afterEach(() => { vi.mocked(egressActive).mockReturnValue(false) })

    // The same name twice (the mocked directories hold none): once without the firewall, once with it
    it.each(Object.keys(TEMPLATE))("%s without the firewall: no gateway, no egress.json or envoy.yaml; the file is the one with the gateway taken out, but for the subnet", async rt => {
      vi.mocked(fs.writeFileSync).mockClear()
      await createSandbox(`eg-${rt}`, false, undefined, undefined, 'admin', TEMPLATE[rt], rt)
      const without = outerOf(`p9m-eg-${rt}`)
      expect(writeState).not.toHaveBeenCalled()
      expect(applyMode).not.toHaveBeenCalled()
      expect(freeEgressIp).not.toHaveBeenCalled()
      expect(written(`p9m-eg-${rt}`, 'docker-compose.yml')).not.toMatch(/egress|EGRESS_GATEWAY|ip_forward|mac_address/)
      expect(without.services.sandbox).not.toHaveProperty('dns')

      vi.mocked(egressActive).mockReturnValue(true)
      vi.mocked(fs.writeFileSync).mockClear()
      await createSandbox(`eg-${rt}`, false, undefined, undefined, 'admin', TEMPLATE[rt], rt)
      const gated = outerOf(`p9m-eg-${rt}`)
      expect(Object.keys(gated.services)).toContain('egress')
      withoutGateway(gated as unknown as ComposeDoc, `p9m-eg-${rt}`)
      if (without.networks.default === undefined) delete gated.networks.default
      expect(gated).toEqual(without)
    }, 60000)

    it('with the firewall: egress.json in the mode for new sandboxes with the base list, envoy.yaml, then the gateway in the compose file', async () => {
      vi.mocked(egressActive).mockReturnValue(true)
      vi.mocked(fs.writeFileSync).mockClear()
      vi.mocked(egressSettings).mockReturnValueOnce({ base: [], never: [], newMode: 'monitor', ownersMayMonitor: true })
      await createSandbox('egw1', false, undefined, undefined, 'admin', 'starter', 'sysbox')
      expect(writeState).toHaveBeenCalledExactlyOnceWith('p9m-egw1', { mode: 'monitor', baseList: true, gateway: true, entries: [] })
      expect(applyMode).toHaveBeenCalledExactlyOnceWith('p9m-egw1')
      expect(vi.mocked(writeState).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(applyMode).mock.invocationCallOrder[0])
      expect(vi.mocked(applyMode).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(composeUp).mock.invocationCallOrder.at(-1)!)
      // The compose file names its address: the index of gateway addresses is read again
      expect(forgetGateways).toHaveBeenCalled()
      const doc = yaml.load(written('p9m-egw1', 'docker-compose.yml')!) as Doc
      expect(doc.services.egress.environment).toEqual({ SB_IP: '10.213.0.3', VIP: '10.213.0.1', OUT_IP: '10.214.1.0', OUT_VIA: '10.214.0.1' })
      // The host's path: the host's Docker resolves the bind
      expect(doc.services.egress.volumes).toEqual([fileMount('admin/p9m-egw1', 'envoy.yaml', '/etc/p9m/envoy.yaml', 'ro')])
      expect(doc.services.sandbox.environment!.EGRESS_GATEWAY).toBe('10.213.0.1')
      expect(doc.networks.default).toMatchObject({ driver: 'macvlan', internal: true })
      vi.mocked(egressSettings).mockClear()
    }, 60000)

    // I2: the firewall wanted but not ready (the start's window, or a start Docker did not answer): refused, never made
    // without its gateway, nothing of it written
    it('the firewall wanted but not ready: refused with why, nothing written, no gateway-less sandbox', async () => {
      vi.mocked(egressStatusSettled).mockResolvedValueOnce('pending')
      vi.mocked(fs.writeFileSync).mockClear()
      vi.mocked(fs.mkdirSync).mockClear()
      await expect(createSandbox('egp1', false, undefined, undefined, 'admin', 'starter', 'sysbox')).rejects.toThrow(/^Purgatorium's egress firewall is /)
      expect(writes('p9m-egp1')).toEqual([])
      expect(vi.mocked(fs.mkdirSync).mock.calls.filter(c => String(c[0]).replace(/\\/g, '/').includes('/p9m-egp1'))).toEqual([])
      expect(writeState).not.toHaveBeenCalled()
      expect(vi.mocked(composeUp).mock.calls.filter(c => JSON.stringify(c).includes('p9m-egp1'))).toEqual([])
    }, 60000)

    it('qemu: a bridge without the host address; its route comes from Docker', async () => {
      vi.mocked(egressActive).mockReturnValue(true)
      vi.mocked(fs.writeFileSync).mockClear()
      await createSandbox('egq1', false, undefined, undefined, 'admin', 'starter', 'qemu')
      const doc = yaml.load(written('p9m-egq1', 'docker-compose.yml')!) as Doc
      expect(doc.networks.default).toMatchObject({ driver_opts: { 'com.docker.network.bridge.inhibit_ipv4': 'true' } })
      expect(doc.services.sandbox.environment!.EGRESS_GATEWAY).toBeUndefined()
    }, 60000)

    it('gvisor: an internal macvlan network, its route from EGRESS_GATEWAY, on Docker Desktop too', async () => {
      _resetQemuHost()
      vi.mocked(dockerHostInfo).mockResolvedValueOnce({ OperatingSystem: 'Docker Desktop' })
      vi.mocked(egressActive).mockReturnValue(true)
      vi.mocked(fs.writeFileSync).mockClear()
      await createSandbox('egvd', false, undefined, undefined, 'admin', 'starter', 'gvisor')
      const doc = yaml.load(written('p9m-egvd', 'docker-compose.yml')!) as Doc
      expect(doc.networks.default).toMatchObject({ driver: 'macvlan', internal: true })
      expect(doc.services.sandbox.environment!.EGRESS_GATEWAY).toBe('10.213.0.1')
      vi.mocked(dockerHostInfo).mockReset().mockResolvedValue({ OperatingSystem: 'Ubuntu 24.04' })
      _resetQemuHost()
    }, 60000)

    // Without the gateway a server that asks for larger pieces than the way takes (1500) would make an upload begin 3 s late
    it('gvisor: big packets on its inner networks behind the gateway only, which ends every connection', async () => {
      const big = { mtu: 65000, 'default-network-opts': { bridge: { 'com.docker.network.driver.mtu': '65000' } } }
      const its = { features: { 'containerd-snapshotter': false }, ip6tables: false }
      vi.mocked(fs.writeFileSync).mockClear()
      await createSandbox('egvm', false, undefined, undefined, 'admin', 'starter', 'gvisor')
      const without = JSON.parse(written('p9m-egvm', 'daemon.json')!)
      expect(without).toMatchObject(its)
      expect(Object.keys(without)).not.toContain('mtu')
      expect(Object.keys(without)).not.toContain('default-network-opts')

      vi.mocked(egressActive).mockReturnValue(true)
      vi.mocked(fs.writeFileSync).mockClear()
      await createSandbox('egvm', false, undefined, undefined, 'admin', 'starter', 'gvisor')
      expect(JSON.parse(written('p9m-egvm', 'daemon.json')!)).toEqual({ ...without, ...big })
    }, 60000)

    it('kata with the firewall: its DNS forwarder caches no refusal (a name allowed a moment later resolves at once)', async () => {
      vi.mocked(egressActive).mockReturnValue(true)
      vi.mocked(fs.writeFileSync).mockClear()
      await createSandbox('egk1', false, undefined, undefined, 'admin', 'starter', 'kata')
      expect(written('p9m-egk1', 'Corefile')).toBe(GATEWAY_COREFILE)
      expect(GATEWAY_COREFILE).toBe('.:53 {\n  forward . 127.0.0.11\n  cache 5 {\n    disable denial\n  }\n  errors\n}\n')
    }, 60000)

    it("a runtime of one's own that mounts none of the sandbox's files: its gateway's file has its volume all the same", async () => {
      const real = await vi.importActual<typeof import('fs')>('fs')
      const dir = real.mkdtempSync(require('path').join(require('os').tmpdir(), 'p9m-runtimes-'))
      real.writeFileSync(`${dir}/bare.yaml`, real.readFileSync('./runtimes/sysbox.yaml', 'utf8').replace(/^.*p9m_files.*$/gm, ''))
      vi.stubEnv('RUNTIMES_DIR', dir)
      vi.mocked(egressActive).mockReturnValue(true)
      try {
        vi.mocked(fs.writeFileSync).mockClear()
        await createSandbox('egb1', false, undefined, undefined, 'admin', 'starter', 'bare')
        const doc = yaml.load(written('p9m-egb1', 'docker-compose.yml')!) as Doc & { volumes: Record<string, unknown> }
        expect(fileOf(doc.services.egress.volumes![0])).toEqual({ own: 'admin/p9m-egb1', file: 'envoy.yaml' })
        expect(doc.volumes.p9m_files).toEqual({ external: true, name: 'mystack_sandboxes' })
      } finally { vi.stubEnv('RUNTIMES_DIR', './runtimes') }
    }, 60000)

    it('a runtime without an egress block gets no gateway, the firewall on or not', async () => {
      const real = await vi.importActual<typeof import('fs')>('fs')
      const dir = real.mkdtempSync(require('path').join(require('os').tmpdir(), 'p9m-runtimes-'))
      real.writeFileSync(`${dir}/custom.yaml`, real.readFileSync('./runtimes/sysbox.yaml', 'utf8').replace(/^egress:.*$/m, ''))
      vi.stubEnv('RUNTIMES_DIR', dir)
      vi.mocked(egressActive).mockReturnValue(true)
      try {
        vi.mocked(fs.writeFileSync).mockClear()
        await createSandbox('egc1', false, undefined, undefined, 'admin', 'starter', 'custom')
        expect(writeState).not.toHaveBeenCalled()
        expect(written('p9m-egc1', 'docker-compose.yml')).not.toMatch(/egress/)
      } finally { vi.stubEnv('RUNTIMES_DIR', './runtimes') }
    }, 60000)

    it('egress.json and envoy.yaml are not written for a create refused before anything is written', async () => {
      vi.mocked(egressActive).mockReturnValue(true)
      const saved = process.env.SANDBOX_SUBNET_POOL
      process.env.SANDBOX_SUBNET_POOL = '10.213.0.0/28'
      vi.mocked(dockerSubnets).mockResolvedValue(['10.213.0.0/28'])
      vi.mocked(fs.writeFileSync).mockClear()
      try {
        await expect(createSandbox('egf1', false, undefined, undefined, 'admin', 'starter', 'sysbox')).rejects.toThrow('No free subnet in SANDBOX_SUBNET_POOL')
        expect(writes('p9m-egf1')).toEqual([])
        expect(writeState).not.toHaveBeenCalled()
      } finally {
        if (saved === undefined) delete process.env.SANDBOX_SUBNET_POOL; else process.env.SANDBOX_SUBNET_POOL = saved
        vi.mocked(dockerSubnets).mockResolvedValue([])
      }
    }, 60000)

    it('a full egress-net: refused before anything is written', async () => {
      vi.mocked(egressActive).mockReturnValue(true)
      vi.mocked(freeEgressIp).mockImplementationOnce(() => { throw new Error('No free gateway address on egress-net') })
      vi.mocked(fs.writeFileSync).mockClear(); vi.mocked(fs.mkdirSync).mockClear()
      await expect(createSandbox('egn1', false, undefined, undefined, 'admin', 'starter', 'sysbox')).rejects.toThrow('No free gateway address on egress-net')
      expect(writes('p9m-egn1')).toEqual([])
      expect(vi.mocked(fs.mkdirSync).mock.calls.filter(c => String(c[0]).includes('p9m-egn1'))).toEqual([])
      expect(writeState).not.toHaveBeenCalled()
    }, 60000)

    it("a custom runtime whose file the gateway cannot make safe: refused before anything is written", async () => {
      const real = await vi.importActual<typeof import('fs')>('fs')
      const dir = real.mkdtempSync(require('path').join(require('os').tmpdir(), 'p9m-runtimes-'))
      const custom = yaml.load(real.readFileSync('./runtimes/sysbox.yaml', 'utf8')) as { docker_compose: { services: Record<string, Record<string, unknown>> } }
      custom.docker_compose.services.sandbox.networks = ['default', 'traefik-net']
      real.writeFileSync(`${dir}/custom.yaml`, yaml.dump(custom))
      vi.stubEnv('RUNTIMES_DIR', dir)
      vi.mocked(egressActive).mockReturnValue(true)
      try {
        vi.mocked(fs.writeFileSync).mockClear(); vi.mocked(fs.mkdirSync).mockClear()
        await expect(createSandbox('egs1', false, undefined, undefined, 'admin', 'starter', 'custom')).rejects.toThrow(/sandbox service is also on another network/)
        expect(writes('p9m-egs1')).toEqual([])
        expect(vi.mocked(fs.mkdirSync).mock.calls.filter(c => String(c[0]).includes('p9m-egs1'))).toEqual([])
        expect(writeState).not.toHaveBeenCalled()
      } finally { vi.stubEnv('RUNTIMES_DIR', './runtimes') }
    }, 60000)

    it('a failure while its gateway is being set up takes the half-made directory away, so the name is free again', async () => {
      vi.mocked(egressActive).mockReturnValue(true)
      vi.mocked(applyMode).mockRejectedValueOnce(new Error('envoy.yaml not written'))
      vi.mocked(fs.rmSync).mockClear(); vi.mocked(forgetSandboxDir).mockClear(); undoClaim.mockClear()
      await expect(createSandbox('egr1', false, undefined, undefined, 'admin', 'starter', 'sysbox')).rejects.toThrow('envoy.yaml not written')
      expect(vi.mocked(fs.rmSync).mock.calls.map(c => String(c[0]).replace(/\\/g, '/'))).toContain('/opt/sandboxes/admin/p9m-egr1')
      expect(forgetSandboxDir).toHaveBeenCalledWith('p9m-egr1')
      expect(undoClaim).toHaveBeenCalledTimes(1)
      expect(forgetGateways).toHaveBeenCalled()
      expect(composeUp).not.toHaveBeenCalledWith(expect.stringContaining('p9m-egr1'))
    }, 60000)

    it('a failure under the subnet lock (its egress-net address taken meanwhile) also takes the half-made directory away', async () => {
      vi.mocked(egressActive).mockReturnValue(true)
      // Free when asked before anything is written, gone when taken under the lock
      vi.mocked(freeEgressIp).mockImplementationOnce(() => '10.214.1.0').mockImplementationOnce(() => { throw new Error('No free gateway address on egress-net') })
      vi.mocked(fs.rmSync).mockClear(); vi.mocked(forgetSandboxDir).mockClear(); vi.mocked(fs.writeFileSync).mockClear()
      await expect(createSandbox('egr2', false, undefined, undefined, 'admin', 'starter', 'sysbox')).rejects.toThrow('No free gateway address on egress-net')
      expect(freeEgressIp).toHaveBeenCalledTimes(2)
      expect(writeState).toHaveBeenCalled()
      expect(written('p9m-egr2', 'docker-compose.yml')).toBeUndefined()
      expect(vi.mocked(fs.rmSync).mock.calls.map(c => String(c[0]).replace(/\\/g, '/'))).toContain('/opt/sandboxes/admin/p9m-egr2')
      expect(forgetSandboxDir).toHaveBeenCalledWith('p9m-egr2')
      expect(forgetGateways).toHaveBeenCalled()
      expect(composeUp).not.toHaveBeenCalledWith(expect.stringContaining('p9m-egr2'))
    }, 60000)

    it("its egress-net address is taken under the subnet lock: two creates at once get two addresses", async () => {
      vi.mocked(egressActive).mockReturnValue(true)
      vi.mocked(fs.writeFileSync).mockClear()
      // As the real one does: the first address no compose file written so far names
      vi.mocked(freeEgressIp).mockImplementation(() => {
        const used = vi.mocked(fs.writeFileSync).mock.calls.filter(c => String(c[0]).endsWith('/docker-compose.yml')).map(c => /OUT_IP: (\S+)/.exec(String(c[1]))?.[1])
        for (let d = 0; ; d++) if (!used.includes(`10.214.1.${d}`)) return `10.214.1.${d}`
      })
      try {
        await Promise.all(['egl1', 'egl2'].map(n => createSandbox(n, false, undefined, undefined, 'admin', 'starter', 'sysbox')))
        const out = ['egl1', 'egl2'].map(n => (yaml.load(written(`p9m-${n}`, 'docker-compose.yml')!) as Doc).services.egress.environment!.OUT_IP)
        expect(new Set(out).size).toBe(2)
      } finally { vi.mocked(freeEgressIp).mockImplementation(() => '10.214.1.0') }
    }, 60000)

    it('the index of gateway addresses is read again after the compose file names its address, not before', async () => {
      vi.mocked(egressActive).mockReturnValue(true)
      vi.mocked(fs.writeFileSync).mockClear()
      await createSandbox('egi1', false, undefined, undefined, 'admin', 'starter', 'sysbox')
      const calls = vi.mocked(fs.writeFileSync).mock
      const at = calls.calls.findIndex(c => String(c[0]).replace(/\\/g, '/').endsWith('/p9m-egi1/docker-compose.yml'))
      expect(at).toBeGreaterThanOrEqual(0)
      expect(vi.mocked(forgetGateways).mock.invocationCallOrder.some(o => o > calls.invocationCallOrder[at])).toBe(true)
    }, 60000)
  })

  it('subnet pool exhausted: a kata create is refused before anything is written', async () => {
    const saved = process.env.SANDBOX_SUBNET_POOL
    process.env.SANDBOX_SUBNET_POOL = '10.213.0.0/28'
    vi.mocked(dockerSubnets).mockResolvedValue(['10.213.0.0/28'])
    vi.mocked(fs.writeFileSync).mockClear()
    try {
      await expect(createSandbox('full1', false, undefined, undefined, 'admin', 'starter', 'kata')).rejects.toThrow('No free subnet in SANDBOX_SUBNET_POOL')
      expect(written('p9m-full1', 'certs/server/ca.pem')).toBeUndefined()
    } finally {
      if (saved === undefined) delete process.env.SANDBOX_SUBNET_POOL; else process.env.SANDBOX_SUBNET_POOL = saved
      vi.mocked(dockerSubnets).mockResolvedValue([])
    }
  }, 60000)

  it('sysbox + tcp-demo: the inner compose from the template, with the generated demo password', async () => {
    vi.mocked(fs.writeFileSync).mockClear()
    const result = await withOwnTemplates(() => createSandbox('demo9', true, undefined, undefined, 'admin', 'tcp-demo', 'sysbox'))
    expect(result.extras.demo_password).toMatch(/^[0-9a-f]{24}$/)
    const inner = written('p9m-demo9', 'inner/docker-compose.yml')!
    expect(Object.keys((yaml.load(inner) as { services: Record<string, unknown> }).services)).toEqual(['db', 'redis', 'ssh', 'pgweb'])
    expect(inner).toContain(`POSTGRES_PASSWORD: ${result.extras.demo_password}`)
    expect(inner).not.toMatch(OURS)
    expect(vi.mocked(composeUpInner)).toHaveBeenCalledWith('p9m-demo9', 'inner', { exec: expect.any(Function) })
  }, 60000)

  it('labels a sandbox built from its template text as compose: template', async () => {
    vi.mocked(fs.writeFileSync).mockClear()
    await createSandbox('ed2', false)
    const labels = (yaml.load(written('p9m-ed2', 'docker-compose.yml')!) as { services: { sandbox: { labels: Record<string, string> } } }).services.sandbox.labels
    expect(labels['p9m.compose']).toBe('template')
  }, 60000)

  it('prepares SSH before the sandbox starts: host-key dir, extra keys file, authorized_keys', async () => {
    vi.mocked(fs.writeFileSync).mockClear(); vi.mocked(fs.mkdirSync).mockClear(); vi.mocked(writeAuthorizedKeys).mockClear()
    const order: string[] = []
    vi.mocked(writeAuthorizedKeys).mockImplementationOnce(() => { order.push('keys'); return 1 })
    vi.mocked(composeUp).mockImplementationOnce(async () => { order.push('up') })
    const extra = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILQbLq+klAOn7bvdZ+bf7t83dWYc3AfKM/YVFsjF6tLa'
    await createSandbox('ssh1', false, undefined, undefined, 'alice@example.com', undefined, undefined, [extra])
    expect(vi.mocked(fs.mkdirSync).mock.calls.map(c => c[0])).toContain('/opt/sandboxes/alice@example.com/p9m-ssh1/ssh-host-keys')
    expect(written('p9m-ssh1', 'ssh-extra-keys')).toBe(`${extra}\n`)
    expect(writeAuthorizedKeys).toHaveBeenCalledWith('p9m-ssh1', [])
    expect(order).toEqual(['keys', 'up'])
  }, 60000)

  it('makes the sandbox directory 0700 before anything is written into it', async () => {
    // Kata: the guest can chmod the bound ssh-host-keys dir but not its parent, so a setuid file planted there stays
    // out of reach of unprivileged host users
    vi.mocked(fs.mkdirSync).mockClear()
    await createSandbox('mode1', false)
    const calls = vi.mocked(fs.mkdirSync).mock.calls
    const own = calls.findIndex(c => c[0] === '/opt/sandboxes/admin/p9m-mode1')
    expect(own).toBeGreaterThanOrEqual(0)
    expect(calls[own][1]).toEqual(expect.objectContaining({ mode: 0o700 }))
    const firstInside = calls.findIndex(c => String(c[0]).startsWith('/opt/sandboxes/admin/p9m-mode1/'))
    expect(own).toBeLessThan(firstInside)
  }, 60000)

  it('refuses to create with an unreadable SSH key store before writing anything for the sandbox', async () => {
    ownerLines.mockImplementationOnce(() => { throw new SyntaxError('Unexpected token n in JSON') })
    vi.mocked(fs.writeFileSync).mockClear(); vi.mocked(fs.mkdirSync).mockClear()
    // Where the login service keeps it is not the web's to say
    await expect(createSandbox('ssh3', false)).rejects.toThrow(/^SSH key store unreadable: /)
    const touched = [...vi.mocked(fs.writeFileSync).mock.calls, ...vi.mocked(fs.mkdirSync).mock.calls].map(c => String(c[0]))
    expect(touched.filter(p => p.includes('p9m-ssh3'))).toEqual([])
  }, 60000)

  it('a key of the owner added or taken away while it is being made: its keys are written again', async () => {
    vi.mocked(writeAuthorizedKeys).mockClear()
    ownerLines.mockReturnValueOnce(['ssh-ed25519 AAAA stolen'])
    // Whose keys may go in is read from its compose file, which this file's fs does not keep
    vi.mocked(ownerOfSandbox).mockReturnValueOnce('admin')
    await createSandbox('ssh4', false)
    expect(vi.mocked(writeAuthorizedKeys).mock.calls).toEqual([['p9m-ssh4', ['ssh-ed25519 AAAA stolen']], ['p9m-ssh4', []]])
  }, 60000)

  it('generates the SSH key of an SSH sandbox and returns it once', async () => {
    const { createGeneratedKey } = await import('../../services/executor/sshKeys')
    vi.mocked(createGeneratedKey).mockClear()
    // Whether it has SSH is read from its compose file, which this file's fs does not keep
    const realRead = vi.mocked(fs.readFileSync).getMockImplementation()!
    vi.mocked(fs.readFileSync).mockImplementation(((p: unknown, o?: unknown) =>
      String(p).endsWith('/p9m-gk1/docker-compose.yml') ? written('p9m-gk1', 'docker-compose.yml')! : realRead(p as string, o as BufferEncoding)) as typeof fs.readFileSync)
    const r = await createSandbox('gk1', false).finally(() => vi.mocked(fs.readFileSync).mockImplementation(realRead))
    expect(createGeneratedKey).toHaveBeenCalledWith('p9m-gk1')
    expect(r.ssh_private_key).toMatch(/^-----BEGIN OPENSSH PRIVATE KEY-----/)
  }, 60000)

  it('limits the sandbox container: the given limits, else the defaults', async () => {
    vi.mocked(fs.writeFileSync).mockClear()
    await createSandbox('lim1', false)
    const d = yaml.load(written('p9m-lim1', 'docker-compose.yml')!) as { services: { sandbox: Record<string, unknown>; frps: Record<string, unknown> } }
    expect(d.services.sandbox).toMatchObject({ cpus: 2, mem_limit: '4096m', memswap_limit: '4096m' })
    expect(d.services.frps.mem_limit).toBeUndefined()
    vi.mocked(fs.writeFileSync).mockClear()
    await createSandbox('lim2', false, undefined, undefined, 'admin', undefined, undefined, undefined, { cpus: 0.5, memory: 512 * 1024 * 1024 })
    expect((yaml.load(written('p9m-lim2', 'docker-compose.yml')!) as { services: { sandbox: Record<string, unknown> } }).services.sandbox).toMatchObject({ cpus: 0.5, mem_limit: '512m' })
  }, 60000)

  it('writes no extra keys file without extra keys', async () => {
    vi.mocked(fs.writeFileSync).mockClear()
    await createSandbox('ssh2', false)
    expect(written('p9m-ssh2', 'ssh-extra-keys')).toBeUndefined()
  }, 60000)

  it('refuses an unknown template or runtime before writing anything for the sandbox', async () => {
    vi.mocked(fs.writeFileSync).mockClear()
    vi.mocked(fs.mkdirSync).mockClear()
    await expect(createSandbox('x9', true, undefined, undefined, 'admin', 'dind-standard')).rejects.toThrow('Template not found: dind-standard')
    await expect(createSandbox('x9', true, undefined, undefined, 'admin', 'starter', 'nope')).rejects.toThrow('Runtime not found: nope')
    const touched = [...vi.mocked(fs.writeFileSync).mock.calls, ...vi.mocked(fs.mkdirSync).mock.calls].map(c => String(c[0]))
    expect(touched.filter(p => p.includes('p9m-x9'))).toEqual([])
  })
})

describe('archiveSandbox', () => {
  const name = 'p9m-arc1'
  const dir = `/opt/sandboxes/admin/${name}`
  const vol = `${name}_docker_data`
  let steps: string[]
  let realExists: (p: fs.PathLike) => boolean

  beforeEach(() => {
    steps = []
    realExists = vi.mocked(fs.existsSync).getMockImplementation()! as (p: fs.PathLike) => boolean
    vi.mocked(fs.existsSync).mockImplementation(p => String(p).startsWith(dir) || realExists(p))
    vi.mocked(listManagedContainers).mockResolvedValue([
      sandboxMeta({ name, template: 'dind-standard', status: 'exited', container_id: 'abc', created_at: '1700000000' })
    ])
    vi.mocked(listProjectVolumes).mockImplementation(async n => n === name ? [vol] : [])
    vi.mocked(stopProjectContainers).mockImplementation(async () => { steps.push('stop') })
    vi.mocked(removeProjectContainers).mockImplementation(async () => { steps.push('rmcontainers') })
    vi.mocked(exportVolume).mockImplementation(async v => { steps.push(`export:${v}`) })
    vi.mocked(copySandboxDir).mockImplementation(() => { steps.push('copy') })
    vi.mocked(fs.writeFileSync).mockImplementation(p => { if (String(p).endsWith('manifest.json')) steps.push('manifest') })
    vi.mocked(composeDown).mockImplementation(async () => { steps.push('down') })
    vi.mocked(removeVolume).mockImplementation(async v => { steps.push(`rmvol:${v}`) })
    vi.mocked(fs.rmSync).mockImplementation(p => { if (p === dir) steps.push('rmdir') })
  })

  afterEach(() => {
    vi.mocked(fs.existsSync).mockImplementation(realExists)
    vi.mocked(fs.writeFileSync).mockReset()
  })

  it("nothing is removed before the archive is on the disk, a leftover's neither: a sync that fails is an archive that failed", async () => {
    const { syncTree } = await import('../../services/atomicWrite')
    vi.mocked(syncTree).mockImplementation(async at => { steps.push(`sync:${at.startsWith(`/opt/archive/admin/${name}-`)}`) })
    try {
      for (const gone of [false, true]) {
        if (gone) vi.mocked(fs.existsSync).mockImplementation(realExists)
        steps.length = 0; await sandboxService.archiveSandbox(ADMIN, name)
        expect(steps.slice(steps.indexOf('manifest'), steps.indexOf('manifest') + 2)).toEqual(['manifest', 'sync:true'])
        steps.length = 0; vi.mocked(syncTree).mockRejectedValueOnce(new Error('EIO'))
        await expect(sandboxService.archiveSandbox(ADMIN, name)).rejects.toThrow('EIO')
        expect(steps.at(-1)).toBe('manifest')
      }
    } finally { vi.mocked(syncTree).mockImplementation(async () => {}) }
  })

  it('forgets the sandbox for creator tokens once archived, not when the archive fails', async () => {
    vi.mocked(forgetSandbox).mockClear()
    vi.mocked(exportVolume).mockRejectedValueOnce(new Error('disk full'))
    vi.mocked(nameRemoved).mockClear()
    await expect(sandboxService.archiveSandbox(ADMIN, name)).rejects.toThrow('disk full')
    expect(forgetSandbox).not.toHaveBeenCalled()
    expect(nameRemoved).not.toHaveBeenCalled()
    await sandboxService.archiveSandbox(ADMIN, name)
    // From when on nobody gets a new push token for it
    expect(nameRemoved).toHaveBeenCalledExactlyOnceWith(name.replace(/^p9m-/, ''), 'admin')
    expect(forgetSandbox).toHaveBeenCalledExactlyOnceWith(name)
  })

  it("a VM's holder goes before its volumes, which it would keep, and their volume after them; a failed archive removes neither, a leftover's too", async () => {
    const systemBase = await import('../../services/executor/systemBase')
    vi.mocked(systemBase.removeHolder).mockImplementation(async () => { steps.push('holder') })
    vi.mocked(systemBase.removeSystemVolume).mockImplementation(async () => { steps.push('system') })
    const there = vi.mocked(fs.existsSync).getMockImplementation()!
    try {
      for (const gone of [false, true]) {
        if (gone) vi.mocked(fs.existsSync).mockImplementation(realExists)
        steps.length = 0
        vi.mocked(exportVolume).mockRejectedValueOnce(new Error('disk full'))
        await expect(sandboxService.archiveSandbox(ADMIN, name)).rejects.toThrow('disk full')
        expect(steps.filter(s => s === 'holder' || s === 'system')).toEqual([])
        await sandboxService.archiveSandbox(ADMIN, name)
        const removed = steps.slice(steps.indexOf('manifest') + 1).filter(s => s !== 'rmdir')
        expect(removed).toEqual(gone ? ['holder', 'rmcontainers', `rmvol:${vol}`, 'system'] : ['holder', 'down', 'rmcontainers', `rmvol:${vol}`, 'system'])
      }
    } finally {
      vi.mocked(fs.existsSync).mockImplementation(there)
      vi.mocked(systemBase.removeHolder).mockImplementation(async () => {}); vi.mocked(systemBase.removeSystemVolume).mockImplementation(async () => {})
    }
  })

  it('clears a start claim of the sandbox once archived: a new sandbox of the name is not held up by it', async () => {
    const { claimStart, startInProgress } = await import('../../services/startClaim')
    claimStart(name)
    await sandboxService.archiveSandbox(ADMIN, name)
    expect(startInProgress(name)).toBe(false)
  })

  // What its gateway saw goes with it, once its directory is gone: a note arriving late would otherwise bring it back
  it('forgets what its gateway saw and its gateway address after its directory is removed, archived or discarded', async () => {
    vi.mocked(forgetSeen).mockImplementation(n => { steps.push(`forget:${n}`) })
    vi.mocked(forgetGateways).mockImplementation(() => { steps.push('gateways') })
    try {
      await sandboxService.archiveSandbox(ADMIN, name)
      expect(steps.slice(steps.indexOf('rmdir'))).toEqual(['rmdir', 'gateways', `forget:${name}`, 'gateways'])
      steps.length = 0
      await sandboxService.discardSandbox(ADMIN, name)
      expect(steps.slice(steps.indexOf('rmdir'))).toEqual(['rmdir', 'gateways', `forget:${name}`, 'gateways'])
    } finally {
      vi.mocked(forgetSeen).mockReset()
      vi.mocked(forgetGateways).mockReset()
    }
  })

  it('drops the kept connections to its Docker, archived or discarded', async () => {
    const { dropInner } = await import('../../services/executor/innerLink')
    for (const what of ['archiveSandbox', 'discardSandbox'] as const) {
      vi.mocked(dropInner).mockClear()
      await sandboxService[what](ADMIN, name)
      // Its logs and shells too: a later sandbox may have the name
      expect(dropInner, what).toHaveBeenCalledWith(name, { streams: true })
    }
  })

  it('still returns the archive when the creator token list cannot be updated', async () => {
    vi.mocked(forgetSandbox).mockImplementationOnce(() => { throw new Error('Token store unreadable') })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const archive = await sandboxService.archiveSandbox(ADMIN, name)
    spy.mockRestore()
    expect(archive).toMatch(new RegExp(`^/opt/archive/admin/${name}-`))
  })

  it("marks the request's sandbox.delete event archived once the archive is written, not when it fails", async () => {
    const failed = { detail: {} }
    vi.mocked(exportVolume).mockRejectedValueOnce(new Error('disk full'))
    await expect(runAuditCall(failed, () => sandboxService.archiveSandbox(ADMIN, name))).rejects.toThrow('disk full')
    expect(failed.detail).toEqual({})
    const done = { detail: {} }
    await runAuditCall(done, () => sandboxService.archiveSandbox(ADMIN, name))
    expect(done.detail).toEqual({ archived: true })
  })

  it('its archive says that not all is removed until all is: a delete that fails leaves that there, a leftover\'s too', async () => {
    const notes: string[] = []
    const NOTE = /^\/opt\/archive\/admin\/[^/]+\/not-all-removed$/
    const write = vi.mocked(fs.writeFileSync).getMockImplementation()!, rm = vi.mocked(fs.rmSync).getMockImplementation()!
    vi.mocked(fs.writeFileSync).mockImplementation((p, ...rest) => { if (NOTE.test(String(p))) notes.push('note'); return write(p, ...rest) })
    vi.mocked(fs.rmSync).mockImplementation((p, o) => { if (NOTE.test(String(p))) notes.push('taken away'); return rm(p, o) })
    vi.mocked(removeVolume).mockImplementation(async () => { notes.push('volume') })
    for (const gone of [false, true]) {
      if (gone) vi.mocked(fs.existsSync).mockImplementation(realExists)
      notes.length = 0; await sandboxService.archiveSandbox(ADMIN, name)
      expect(notes).toEqual(['note', 'volume', 'taken away'])
      notes.length = 0; vi.mocked(removeVolume).mockRejectedValueOnce(new Error('in use'))
      await expect(sandboxService.archiveSandbox(ADMIN, name)).rejects.toThrow('in use')
      expect(notes).toEqual(['note'])
    }
  })

  it('archives volumes and config before removing anything', async () => {
    const archive = await sandboxService.archiveSandbox(ADMIN, name)
    expect(archive).toMatch(new RegExp(`^/opt/archive/admin/${name}-`))
    expect(steps).toEqual(['stop', `export:${vol}`, 'copy', 'manifest', 'down', 'rmcontainers', `rmvol:${vol}`, 'rmdir'])
  })

  it('leaves both secrets folders out of the docker_data archive, whatever the runtime, an unreadable compose file too', async () => {
    const realRead = vi.mocked(fs.readFileSync).getMockImplementation()!
    const composeWith = (runtime: string) => `services:\n  sandbox:\n    labels:\n      p9m.runtime: ${runtime}\n`
    for (const runtime of ['qemu', 'kata', 'sysbox', 'dind', null]) {
      vi.mocked(exportVolume).mockClear()
      vi.mocked(fs.readFileSync).mockImplementation(((p: unknown, o?: unknown) => {
        if (String(p) !== `${dir}/docker-compose.yml`) return (realRead as Function)(p, o)
        if (runtime === null) throw new Error('EACCES')
        return composeWith(runtime)
      }) as never)
      await sandboxService.archiveSandbox(ADMIN, name)
      expect(vi.mocked(exportVolume).mock.calls[0][2]).toEqual(['./claude_secrets', './volumes/claude_secrets'])
    }
    vi.mocked(fs.readFileSync).mockImplementation(realRead)
  })

  it('one that is discarded goes without an archive, and nothing starts it meanwhile', async () => {
    vi.mocked(removeProjectContainers).mockImplementation(async () => { steps.push('rmcontainers'); expect(isRemoving(name)).toBe(true) })
    await sandboxService.discardSandbox(ADMIN, name)
    expect(steps).toEqual(['down', 'rmcontainers', `rmvol:${vol}`, 'rmdir'])
    expect(isRemoving(name)).toBe(false)
  })

  it('cancels its backup first, and waits until that has let it go', async () => {
    let letGo!: () => void
    vi.mocked(cancelBackup).mockImplementationOnce(() => new Promise(r => { letGo = r }))
    const deleted = sandboxService.archiveSandbox(ADMIN, name)
    await vi.waitFor(() => expect(isRemoving(name)).toBe(true))
    await vi.waitFor(() => expect(cancelBackup).toHaveBeenLastCalledWith(name))
    await new Promise(r => setTimeout(r, 20))
    expect(steps).toEqual([])
    letGo()
    await deleted
    expect(steps[0]).toBe('stop')
  })

  describe('its backups', () => {
    const state = { backupId: 'id1', enabled: true, enabledAt: '', schedule: { cron: '0 3 * * *', timeZone: 'UTC' }, backups: [{ id: 'x', at: '', stoppedMs: null }] }
    beforeEach(() => {
      vi.mocked(recordDeleted).mockReset().mockImplementation(() => { steps.push('record') })
      vi.mocked(listManagedContainers).mockResolvedValue([sandboxMeta({ name, runtime: 'sysbox', owner: 'ann@x.io', status: 'exited' })])
    })
    afterEach(() => { vi.mocked(backupState).mockReset().mockReturnValue(null) })

    it('are recorded as a deleted sandbox once it is gone', async () => {
      vi.mocked(backupState).mockReturnValue(state)
      await sandboxService.archiveSandbox(ADMIN, name)
      expect(steps.slice(-2)).toEqual(['rmdir', 'record'])
      expect(recordDeleted).toHaveBeenCalledWith({ backupId: 'id1', name, owner: 'ann@x.io', runtime: 'sysbox', archive: expect.stringMatching(new RegExp(`^${name}-\\d{4}-[^/]*Z$`)), deletedAt: expect.stringMatching(/^\d{4}-.*Z$/), backups: state.backups })
    })
    it("of one brought back from another server's backups are not: that server may still make them", async () => {
      vi.mocked(backupState).mockReturnValue({ ...state, foreign: { enabled: true } })
      await sandboxService.archiveSandbox(ADMIN, name)
      expect(recordDeleted).not.toHaveBeenCalled()
    })
    it('also when there is only an upload ahead: that has to go from the storage too', async () => {
      vi.mocked(backupState).mockReturnValue({ ...state, backups: [], aheadAt: '2026-12-09T01:00:00Z' })
      await sandboxService.archiveSandbox(ADMIN, name)
      expect(recordDeleted).toHaveBeenCalledTimes(1)
    })
    it('none: nothing is recorded', async () => {
      await sandboxService.archiveSandbox(ADMIN, name)
      vi.mocked(backupState).mockReturnValue({ ...state, backups: [] })
      await sandboxService.archiveSandbox(ADMIN, name)
      expect(recordDeleted).not.toHaveBeenCalled()
    })
    it('of a delete that failed are not recorded', async () => {
      vi.mocked(backupState).mockReturnValue(state)
      vi.mocked(removeVolume).mockRejectedValueOnce(new Error('in use'))
      await expect(sandboxService.archiveSandbox(ADMIN, name)).rejects.toThrow('in use')
      expect(recordDeleted).not.toHaveBeenCalled()
    })
    it('that cannot be read or recorded do not stop the delete', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      vi.mocked(backupState).mockImplementation(() => { throw new Error('it is damaged') })
      await sandboxService.archiveSandbox(ADMIN, name)
      vi.mocked(backupState).mockReturnValue(state)
      vi.mocked(recordDeleted).mockImplementation(() => { throw new Error('disk full') })
      await sandboxService.archiveSandbox(ADMIN, name)
      expect(errors.mock.calls.map(c => c.join(' '))).toEqual([expect.stringContaining('it is damaged'), expect.stringMatching(/id1.*disk full/)])
      errors.mockRestore()
      expect(steps.filter(s => s === 'rmdir')).toHaveLength(2)
    })
  })

  it('ends a disk measurement under way, which holds its volumes, and waits until its container is gone', async () => {
    let gone!: () => void
    let signal!: AbortSignal
    const round = measureOnce({ list: async () => [{ name, status: 'running' }], measure: (_, s) => { signal = s; return new Promise((_ok, reject) => { gone = () => reject(s.reason) }) } })
    await vi.waitFor(() => expect(signal).toBeDefined())
    const deleted = sandboxService.archiveSandbox(ADMIN, name)
    await vi.waitFor(() => expect(isRemoving(name)).toBe(true)) // and no other starts
    await new Promise(r => setTimeout(r, 20))
    expect(signal.aborted).toBe(true)
    expect(steps).toEqual([])
    gone()
    await Promise.all([round, deleted])
    expect(steps).toContain(`rmvol:${vol}`)
    expect(isRemoving(name)).toBe(false)
  })

  it('while it is being deleted nothing starts it again, and a second delete is the same one', async () => {
    let finish!: () => void
    vi.mocked(exportVolume).mockImplementation(() => new Promise<void>(r => { finish = r }))
    const first = sandboxService.archiveSandbox(ADMIN, name), second = sandboxService.archiveSandbox(ADMIN, name)
    await vi.waitFor(() => expect(finish).toBeDefined())
    vi.mocked(composeStart).mockClear()
    vi.mocked(composeUp).mockClear()
    await expect(sandboxService.startSandbox(ADMIN, name)).rejects.toThrow('being deleted')
    await expect(sandboxService.restartSandbox(ADMIN, name)).rejects.toThrow('being deleted')
    expect(composeStart).not.toHaveBeenCalled()
    expect(composeUp).not.toHaveBeenCalled()
    finish()
    expect(await second).toBe(await first)
    expect(steps.filter(s => s === 'rmdir')).toEqual(['rmdir'])
  })

  it('a failed delete leaves a sandbox that can be started again', async () => {
    vi.mocked(exportVolume).mockRejectedValueOnce(new Error('disk full'))
    vi.mocked(sablierStopDone).mockClear()
    await expect(sandboxService.archiveSandbox(ADMIN, name)).rejects.toThrow('disk full')
    expect(isRemoving(name)).toBe(false)
    expect(sablierStopDone).toHaveBeenCalledWith(name)
  })

  it('copies the config, and of its SSH host keys only the key files, into an archive only its owner can read', async () => {
    vi.mocked(fs.mkdirSync).mockClear()
    const archive = await sandboxService.archiveSandbox(ADMIN, name)
    // Not the claude-code container's authorized_keys: one put back by hand would let in keys of tokens that no longer
    // reach it, until the next connection made the file again
    // Nor the note of a move behind its egress gateway left half done: one put back by hand would be started by it
    expect(copySandboxDir).toHaveBeenCalledWith(dir, `${archive}/config`, ['ssh-host-keys', 'system', 'system-lost', 'hold.json', 'lock.json', 'backup.json', 'backup-manifest.json', 'egress-move.json', 'inner/claude-code/authorized_keys'])
    // A sandbox put back by hand keeps its host keys: its SSH clients' known_hosts still fit
    expect(copySandboxFiles).toHaveBeenCalledWith(`${dir}/ssh-host-keys`, `${archive}/config/ssh-host-keys`, [
      'ssh_host_ed25519_key', 'ssh_host_ed25519_key.pub', 'ssh_host_ecdsa_key', 'ssh_host_ecdsa_key.pub', 'ssh_host_rsa_key', 'ssh_host_rsa_key.pub'])
    expect(vi.mocked(fs.mkdirSync)).toHaveBeenCalledWith(archive, expect.objectContaining({ mode: 0o700 }))
  })

  it("archives under its owner's directory, the manifest names the owner", async () => {
    vi.mocked(listManagedContainers).mockResolvedValue([
      { name, template: 'dind-standard', status: 'exited', container_id: 'abc', created_at: '1', owner: 'Ann@x.io' } as never
    ])
    const archive = await sandboxService.archiveSandbox(ADMIN, name)
    expect(archive).toMatch(new RegExp(`^/opt/archive/ann@x\.io/${name}-`))
    const manifest = JSON.parse(vi.mocked(fs.writeFileSync).mock.calls.find(c => String(c[0]).endsWith('manifest.json'))![1] as string)
    expect(manifest.owner).toBe('Ann@x.io')
  })

  it("leaves a teleported project's secrets (claude_secrets) out of the inner Docker's data, and says so", async () => {
    vi.mocked(listProjectVolumes).mockImplementation(async n => n === name ? [vol, `${name}_frps`] : [])
    vi.mocked(exportVolume).mockClear()
    await sandboxService.archiveSandbox(ADMIN, name)
    expect(vi.mocked(exportVolume).mock.calls.map(c => [c[0], c[2]])).toEqual([[vol, ['./claude_secrets', './volumes/claude_secrets']], [`${name}_frps`, []]])
    const manifest = JSON.parse(vi.mocked(fs.writeFileSync).mock.calls.find(c => String(c[0]).endsWith('manifest.json'))![1] as string)
    expect(manifest.secrets_excluded).toBe(true)
  })

  it('a failed archive leaves no half of itself, and the sandbox as it was; a leftover\'s too', async () => {
    for (const gone of [false, true]) for (const at of ['export', 'manifest']) {
      if (gone) vi.mocked(fs.existsSync).mockImplementation(p => String(p).startsWith(dir) ? false : realExists(p))
      steps.length = 0
      vi.mocked(fs.rmSync).mockClear(); vi.mocked(fs.mkdirSync).mockClear()
      if (at === 'export') vi.mocked(exportVolume).mockRejectedValueOnce(new Error('disk full'))
      else vi.mocked(fs.writeFileSync).mockImplementation(p => { if (String(p).endsWith('/manifest.json')) throw new Error('disk full') })
      await expect(sandboxService.archiveSandbox(ADMIN, name), `${gone} ${at}`).rejects.toThrow('disk full')
      const made = vi.mocked(fs.mkdirSync).mock.calls.map(c => String(c[0])).filter(p => p.startsWith(`/opt/archive/admin/${name}-`))
      expect(vi.mocked(fs.rmSync).mock.calls, `${gone} ${at}`).toEqual([[made[0], { recursive: true, force: true }]])
      expect(steps.some(s => /^(down|rm)/.test(s)), steps.join()).toBe(false)
    }
  })

  it("only a qemu sandbox's docker_data is archived without its holes, a leftover's too", async () => {
    vi.mocked(listProjectVolumes).mockImplementation(async n => n === name ? [vol, `${name}_frps`] : [])
    for (const [runtime, gone] of [['qemu', false], ['sysbox', false], ['qemu', true]] as const) {
      vi.mocked(listManagedContainers).mockResolvedValue([sandboxMeta({ name, template: 'starter', status: 'exited', container_id: 'abc', created_at: '1', runtime })])
      if (gone) vi.mocked(fs.existsSync).mockImplementation(p => String(p).startsWith(dir) ? false : realExists(p))
      vi.mocked(exportVolume).mockClear()
      await sandboxService.archiveSandbox(ADMIN, name)
      expect(vi.mocked(exportVolume).mock.calls.map(c => [c[0], c[3]]), `${runtime} ${gone}`).toEqual([[vol, runtime === 'qemu'], [`${name}_frps`, false]])
    }
  })

  it('stops and removes containers even when the sandbox has no compose file', async () => {
    vi.mocked(fs.existsSync).mockImplementation(p =>
      String(p) === `${dir}/docker-compose.yml` ? false : String(p).startsWith(dir) || realExists(p))
    await sandboxService.archiveSandbox(ADMIN, name)
    expect(steps).toEqual(['stop', `export:${vol}`, 'copy', 'manifest', 'rmcontainers', `rmvol:${vol}`, 'rmdir'])
  })

  it('records template and creation time from the compose file when the sandbox is in deep sleep (no containers)', async () => {
    vi.mocked(listManagedContainers).mockResolvedValue([])
    const realRead = vi.mocked(fs.readFileSync).getMockImplementation()!
    vi.mocked(fs.readFileSync).mockImplementation(((p: unknown, opts?: unknown) =>
      String(p) === `${dir}/docker-compose.yml`
        ? 'services:\n  sandbox:\n    labels:\n      p9m.template: dind-standard\n      p9m.created_at: 2026-09-28T10:00:00.000Z\n'
        : realRead(p as string, opts as BufferEncoding)) as typeof fs.readFileSync)
    await sandboxService.archiveSandbox(ADMIN, name)
    vi.mocked(fs.readFileSync).mockImplementation(realRead)
    const manifest = JSON.parse(vi.mocked(fs.writeFileSync).mock.calls.find(c => String(c[0]).endsWith('manifest.json'))![1] as string)
    expect(manifest).toMatchObject({ name, template: 'dind-standard', runtime: null, created_at: '2026-09-28T10:00:00.000Z' })
  })

  it('removes nothing when a volume export fails', async () => {
    vi.mocked(exportVolume).mockRejectedValueOnce(new Error('disk full'))
    await expect(sandboxService.archiveSandbox(ADMIN, name)).rejects.toThrow('disk full')
    expect(steps).toEqual(['stop'])
  })

  it('refuses names that could escape the users directory', async () => {
    await expect(sandboxService.archiveSandbox(ADMIN, '..')).rejects.toThrow('Invalid sandbox name')
    expect(steps).toEqual([])
  })

  it('reports not found when there is no sandbox directory', async () => {
    await expect(sandboxService.archiveSandbox(ADMIN, 'p9m-nobody')).rejects.toThrow('not found')
  })

  it('removes nothing for an unknown sandbox even when a path of its name exists (e.g. an owner directory)', async () => {
    const known = vi.mocked(sandboxDir).getMockImplementation()!
    vi.mocked(sandboxDir).mockReturnValue(null)
    vi.mocked(listManagedContainers).mockResolvedValue([])
    vi.mocked(listProjectVolumes).mockResolvedValue([])
    try {
      await expect(sandboxService.archiveSandbox(ADMIN, name)).rejects.toThrow('not found')
    } finally {
      vi.mocked(sandboxDir).mockImplementation(known)
    }
    expect(steps).toEqual([])
  })

  it("a leftover's panel opens (no certificates to read), so it can be deleted", async () => {
    const known = vi.mocked(sandboxDir).getMockImplementation()!
    vi.mocked(sandboxDir).mockReturnValue(null)
    vi.mocked(fs.existsSync).mockImplementation(() => false)
    const realRead = vi.mocked(fs.readFileSync).getMockImplementation()!
    vi.mocked(fs.readFileSync).mockImplementation(((p: unknown, opts?: unknown) => {
      if (String(p).includes('/certs/')) throw Object.assign(new Error(`ENOENT: no such file or directory, open '${p}'`), { code: 'ENOENT' })
      return realRead(p as string, opts as BufferEncoding)
    }) as typeof fs.readFileSync)
    try {
      expect(await sandboxService.getSandbox(ADMIN, name)).toMatchObject({ name, status: 'exited' })
    } finally {
      vi.mocked(sandboxDir).mockImplementation(known)
      vi.mocked(fs.readFileSync).mockImplementation(realRead)
    }
  })

  it('a leftover (its directory gone, its container and volumes not): volumes archived without config, the rest removed', async () => {
    const known = vi.mocked(sandboxDir).getMockImplementation()!
    vi.mocked(sandboxDir).mockReturnValue(null)
    vi.mocked(listManagedContainers).mockResolvedValue([{ name, template: 't', status: 'exited', container_id: 'abc', created_at: '1', owner: 'ann@x.io' } as never])
    vi.mocked(forgetSeen).mockClear(); vi.mocked(exportVolume).mockClear()
    try {
      const archive = await sandboxService.archiveSandbox(ADMIN, name)
      // What its gateway saw, kept outside its directory, goes too
      expect(forgetSeen).toHaveBeenCalledWith(name)
      expect(archive).toMatch(new RegExp(`^/opt/archive/ann@x\.io/${name}-`))
    } finally {
      vi.mocked(sandboxDir).mockImplementation(known)
    }
    // A teleported project's secrets stay out of this archive too
    expect(vi.mocked(exportVolume).mock.calls.map(c => c[2])).toEqual([['./claude_secrets', './volumes/claude_secrets']])
    // no config to copy, no directory to remove
    expect(steps).toEqual(['stop', `export:${vol}`, 'manifest', 'rmcontainers', `rmvol:${vol}`])
    const manifest = JSON.parse(vi.mocked(fs.writeFileSync).mock.calls.find(c => String(c[0]).endsWith('manifest.json'))![1] as string)
    expect(manifest).toMatchObject({ name, owner: 'ann@x.io', leftover: true, secrets_excluded: true, volumes: [vol] })
  })

  it("a leftover whose system folders no volume shows: not removed, for its archive would lack them", async () => {
    const known = vi.mocked(sandboxDir).getMockImplementation()!, { hasSystemVolume, removeSystemVolume } = await import('../../services/executor/systemBase')
    vi.mocked(sandboxDir).mockReturnValue(null); vi.mocked(hasSystemVolume).mockResolvedValue(true); vi.mocked(removeSystemVolume).mockClear()
    vi.mocked(listManagedContainers).mockResolvedValue([{ name, template: 't', status: 'exited', container_id: 'abc', created_at: '1', owner: 'ann@x.io' } as never])
    try {
      await expect(sandboxService.archiveSandbox(ADMIN, name)).rejects.toThrow(`docker volume rm ${name}_system`)
      expect(steps).toEqual([]); expect(removeSystemVolume).not.toHaveBeenCalled()
    } finally { vi.mocked(sandboxDir).mockImplementation(known); vi.mocked(hasSystemVolume).mockResolvedValue(false) }
  })
})

describe('sysbox runtime', () => {
  function written(path: string): string {
    return vi.mocked(fs.writeFileSync).mock.calls.find(c => c[0] === path)?.[1] as string
  }

  beforeEach(() => {
    vi.mocked(fs.writeFileSync).mockClear()
    vi.mocked(listManagedContainers).mockResolvedValue([])
  })

  it('keeps the daemon.json of a runtime without daemon_json (kata) free of hosts/tls: its entrypoint passes those as flags', async () => {
    await createSandbox('dj1', false, undefined, undefined, 'admin', 'starter', 'kata')
    const cfg = JSON.parse(written('/opt/sandboxes/admin/p9m-dj1/daemon.json'))
    expect(cfg['registry-mirrors']).toBeDefined()
    expect(cfg.hosts).toBeUndefined()
    expect(cfg.tls).toBeUndefined()
  }, 60000)

  it('merges the runtime daemon_json so plain dockerd serves TLS on 2376', async () => {
    await createSandbox('sb1', false)
    const cfg = JSON.parse(written('/opt/sandboxes/admin/p9m-sb1/daemon.json'))
    expect(cfg['registry-mirrors']).toBeDefined()
    // The p9m registry, reached through Traefik inside: its public certificate is not verifiable there
    expect(cfg['insecure-registries']).toContain(`registry.${process.env.HOST_DOMAIN ?? 'lvh.me'}`)
    expect(cfg.hosts).toContain('tcp://0.0.0.0:2376')
    expect(cfg.tlsverify).toBe(true)
    expect(cfg.tlscert).toBe('/certs/server/cert.pem')
  }, 60000)

  it('renders a sysbox sandbox with its sleep/wake wiring', async () => {
    await createSandbox('sb2', false)
    const compose = yaml.load(written('/opt/sandboxes/admin/p9m-sb2/docker-compose.yml')) as {
      services: Record<string, { runtime?: string; privileged?: boolean; image?: string; labels?: Record<string, string>; volumes?: string[] }>
      volumes: Record<string, unknown>
    }
    const sandbox = compose.services.sandbox
    expect(sandbox.runtime).toBe('sysbox-runc')
    expect(sandbox.privileged).toBeUndefined()
    expect(sandbox.image).toMatch(/-sysbox$/)
    expect(sandbox.volumes).toContain('docker_data:/var/lib/docker')
    expect(sandbox.labels?.['sablier.group']).toBe('p9m-sb2')
    expect(compose.volumes).toHaveProperty('docker_data')
    const socat = compose.services.socat.labels!
    expect(socat['traefik.http.routers.frps-p9m-sb2.middlewares']).toBe('access-p9m-sb2@http,sablier-p9m-sb2')
    expect(socat['traefik.docker.allownonrunning']).toBeUndefined() // its router exists only while it runs
    expect(compose.services.frps.labels?.['sablier.group']).toBe('p9m-sb2')
  }, 60000)
})

describe('deep-sleeping sandboxes in the API', () => {
  const name = 'p9m-ds9'
  const dir = `/opt/sandboxes/admin/${name}`
  let realExists: (p: fs.PathLike) => boolean
  let realRead: typeof fs.readFileSync

  beforeEach(() => {
    realExists = vi.mocked(fs.existsSync).getMockImplementation()! as (p: fs.PathLike) => boolean
    realRead = vi.mocked(fs.readFileSync).getMockImplementation()! as typeof fs.readFileSync
    vi.mocked(listManagedContainers).mockResolvedValue([])
    vi.mocked(fs.existsSync).mockImplementation(p => p === '/opt/sandboxes/admin' || String(p).startsWith(dir) || realExists(p))
    vi.spyOn(fs, 'readdirSync').mockReturnValue([name, 'Bad..Name', 'p9m-nocompose'] as unknown as ReturnType<typeof fs.readdirSync>)
    vi.mocked(fs.readFileSync).mockImplementation(((p: unknown, o?: unknown) =>
      p === `${dir}/docker-compose.yml`
        ? 'services:\n  sandbox:\n    labels:\n      p9m.template: dind-standard\n      p9m.created_at: "2026-09-01T00:00:00Z"\n      p9m.owner: alice@example.com\n'
        : p === `${dir}/extras.json` ? '{}'
        : p === `${dir}/created-in` ? '42400\n'
        : realRead(p as string, o as BufferEncoding)) as typeof fs.readFileSync)
  })

  afterEach(() => {
    vi.mocked(fs.existsSync).mockImplementation(realExists)
    vi.mocked(fs.readFileSync).mockImplementation(realRead)
    vi.mocked(fs.readdirSync).mockRestore()
  })

  it('lists a container-less sandbox dir as deep_sleep', async () => {
    const list = await sandboxService.listSandboxes(ADMIN)
    expect(list).toEqual([expect.objectContaining({ name, status: 'deep_sleep', template: 'dind-standard', owner: 'alice@example.com', tunnel_urls: [], docker: true, app_source: 'labels' })])
    expect(list[0]).not.toHaveProperty('apps')
  })

  // Counting for the quota needs states and owners only: the full list asks every running sandbox's inner Docker
  // for its apps, which took seconds per create on a server with many sandboxes
  it('lists states and owners without asking any sandbox for its apps', async () => {
    const { appLinks } = await import('../../services/appLinks')
    const { listManagedContainers } = await import('../../services/docker')
    vi.mocked(listManagedContainers).mockResolvedValueOnce([{ name: 'p9m-run', status: 'running', owner: 'bob@x', template: 't', runtime: 'dind', compose: 'template', ssh: false, container_id: 'c', created_at: '' }] as never)
    vi.mocked(appLinks).mockClear()
    const states = await sandboxService.listSandboxStates(ADMIN)
    expect(states.map(s => [s.name, s.status, s.owner])).toEqual([['p9m-run', 'running', 'bob@x'], [name, 'deep_sleep', 'alice@example.com']])
    expect(appLinks).not.toHaveBeenCalled()
  })

  it('returns deep_sleep details for such a sandbox', async () => {
    const info = await sandboxService.getSandbox(ADMIN, name)
    expect(info.status).toBe('deep_sleep')
    expect(info.created_in_ms).toBe(42400)
    expect(info.tunnel_urls).toEqual([])
  })

  it('starts a deep-sleeping sandbox with compose up', async () => {
    vi.mocked(composeUp).mockClear()
    await sandboxService.startSandbox(ADMIN, name)
    expect(composeUp).toHaveBeenCalledWith(`${dir}/docker-compose.yml`)
  })

  // Sablier only puts a sandbox to sleep once it has a session, and only an HTTP request opens one:
  // without this a sandbox woken from the panel or the API would run until someone opens it.
  it('announces a start and a restart, each a run of its own: the event worker opens its session, so it sleeps again on its own', async () => {
    await announced()
    await sandboxService.startSandbox(ADMIN, name)
    await sandboxService.restartSandbox(ADMIN, name)
    const runs = (await announced()).filter(e => e.kind === 'sandbox.started' && e.name === name)
    expect(runs).toHaveLength(2)
    expect(runs[0].incarnation).toBe(runs[1].incarnation)
    expect(runs[0].revision).not.toBe(runs[1].revision)
  })
})

describe('tunnel URLs only for running sandboxes', () => {
  // A stopped sandbox's frps/socat hosts do not resolve; asking them stalls the
  // request for seconds (DNS timeout) and can only ever return nothing.
  const name = 'p9m-asleep1'
  let realExists: (p: fs.PathLike) => boolean

  beforeEach(() => {
    mockFetch.mockReset()
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ proxies: [] }) })
    realExists = vi.mocked(fs.existsSync).getMockImplementation()! as (p: fs.PathLike) => boolean
    vi.mocked(fs.existsSync).mockImplementation(p => String(p) === `/opt/sandboxes/admin/${name}/frps.toml` || realExists(p))
    vi.mocked(listManagedContainers).mockResolvedValue([
      sandboxMeta({ name, owner: 'admin', template: 't', status: 'exited', container_id: 'x', created_at: '' })
    ])
  })

  afterEach(() => { vi.mocked(fs.existsSync).mockImplementation(realExists) })

  it('does not query frps for an asleep sandbox in details or the list', async () => {
    expect((await sandboxService.getSandbox(ADMIN, name)).tunnel_urls).toEqual([])
    expect((await sandboxService.listSandboxes(ADMIN)).find(s => s.name === name)?.tunnel_urls).toEqual([])
    expect(mockFetch).not.toHaveBeenCalled()
  })

  // The inner compose file has only the template's stack; apps deployed later (Portainer, ssh) are remembered
  it('an asleep sandbox shows the apps it had when it last ran, in its details and the list', async () => {
    const realRead = vi.mocked(fs.readFileSync).getMockImplementation()!
    const apps = [{ url: 'asleep1-inner-web-port8080.lvh.me', port: 8080, service: 'web' }, { url: 'asleep1-portainer.lvh.me', port: 9000, service: 'portainer' }]
    vi.mocked(fs.readFileSync).mockImplementation(((p: fs.PathOrFileDescriptor, o?: unknown) =>
      String(p) === `/opt/sandboxes/admin/${name}/apps.json` ? JSON.stringify(apps) : realRead(p, o as never)) as typeof fs.readFileSync)
    try {
      const info = await sandboxService.getSandbox(ADMIN, name)
      expect(info.tunnel_urls).toEqual(['asleep1-inner-web-port8080.lvh.me', 'asleep1-portainer.lvh.me'])
      expect(info.app_services).toEqual({ 'asleep1-inner-web-port8080.lvh.me': 'web', 'asleep1-portainer.lvh.me': 'portainer' })
      // The list too (list_sandboxes for an agent): the same apps, not none
      expect((await sandboxService.listSandboxes(ADMIN)).find(s => s.name === name)?.tunnel_urls).toEqual(['asleep1-inner-web-port8080.lvh.me', 'asleep1-portainer.lvh.me'])
      expect(mockFetch).not.toHaveBeenCalled()
    } finally { vi.mocked(fs.readFileSync).mockImplementation(realRead) }
  })
})

describe('HTTPS routing in runtimes', () => {
  for (const runtime of ['kata', 'sysbox']) {
    it(`${runtime}: the sandbox router listens on web and websecure`, () => {
      const t = yaml.load(realFs.readFileSync(`runtimes/${runtime}.yaml`, 'utf8')) as { docker_compose: { services: { socat: { labels: Record<string, string> } } } }
      expect(t.docker_compose.services.socat.labels['traefik.http.routers.frps-${name}.entrypoints']).toBe('web,websecure')
    })
  }

  it('builds the Portainer URL with the PUBLIC_URL scheme', async () => {
    const prev = process.env.PUBLIC_URL
    process.env.PUBLIC_URL = 'https://p9m.example.com'
    try {
      vi.mocked(listManagedContainers).mockResolvedValue([])
      mockFetch.mockResolvedValue({ ok: true, json: async () => ({ proxies: [{ conf: { customDomains: ['sch1-portainer.lvh.me'] } }] }) })
      // the portainer template's before_script makes the URL; it only runs with the template's stack
      const r = await withOwnTemplates(() => createSandbox('sch1', true, undefined, undefined, 'admin', 'portainer'))
      expect(r.extras.portainer_url).toMatch(/^https:\/\/sch1-portainer\./)
    } finally {
      if (prev === undefined) delete process.env.PUBLIC_URL
      else process.env.PUBLIC_URL = prev
    }
  }, 60000)
})

describe('startSandbox and the limits', () => {
  const refusal = { reason: 'running', title: 'Running limit reached', message: 'Running limit reached: 1 running sandbox allowed, running now: shop. Put one to sleep first.', limit: 1, running: ['p9m-shop'] }
  beforeEach(() => { vi.mocked(composeUp).mockClear(); vi.mocked(composeStart).mockClear(); vi.mocked(composeStop).mockClear(); slot = { ok: true, release: vi.fn() } })

  it('asleep or in deep sleep: refused at the limit, nothing started', async () => {
    const { reserveWake } = await import('../../services/quota')
    const spy = vi.spyOn(sandboxOps, 'getSandbox')
    slot = { ok: false, refusal }
    for (const status of ['exited', 'deep_sleep']) {
      spy.mockResolvedValueOnce({ name: 'p9m-x', owner: 'u@x', status } as never)
      await expect(sandboxService.startSandbox(ADMIN, 'p9m-x')).rejects.toMatchObject({ code: 'LIMIT', refusal })
      expect(reserveWake).toHaveBeenLastCalledWith('u@x', 'p9m-x', status)
    }
    expect(composeStart).not.toHaveBeenCalled(); expect(composeUp).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it('starts within the limit and releases the reservation; a running one is not checked', async () => {
    const { reserveWake } = await import('../../services/quota')
    const spy = vi.spyOn(sandboxOps, 'getSandbox')
    spy.mockResolvedValueOnce({ name: 'p9m-x', owner: 'u@x', status: 'exited' } as never)
    await sandboxService.startSandbox(ADMIN, 'p9m-x')
    expect(composeStart).toHaveBeenCalledWith('/opt/sandboxes/admin/p9m-x/docker-compose.yml')
    expect((slot as { release: () => void }).release).toHaveBeenCalled()
    vi.mocked(reserveWake).mockClear()
    spy.mockResolvedValueOnce({ name: 'p9m-x', owner: 'u@x', status: 'running' } as never)
    await sandboxService.startSandbox(ADMIN, 'p9m-x')
    expect(reserveWake).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it("its gateway's Envoy file from its rules before its containers start; refused when that cannot be written", async () => {
    const { envoyBeforeStart } = await import('../../services/egress/beforeStart')
    const spy = vi.spyOn(sandboxOps, 'getSandbox')
    for (const status of ['exited', 'deep_sleep']) {
      vi.mocked(envoyBeforeStart).mockClear(); vi.mocked(composeStart).mockClear(); vi.mocked(composeUp).mockClear()
      spy.mockResolvedValueOnce({ name: 'p9m-x', owner: 'u@x', status } as never)
      await sandboxService.startSandbox(ADMIN, 'p9m-x')
      const started = status === 'deep_sleep' ? composeUp : composeStart
      expect(envoyBeforeStart).toHaveBeenCalledWith('p9m-x')
      expect(vi.mocked(envoyBeforeStart).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(started).mock.invocationCallOrder[0])
    }
    // Running already: a stopped gateway among its containers starts with it too
    vi.mocked(envoyBeforeStart).mockClear(); vi.mocked(composeStart).mockClear()
    spy.mockResolvedValueOnce({ name: 'p9m-x', owner: 'u@x', status: 'running' } as never)
    expect(await sandboxService.startSandbox(ADMIN, 'p9m-x')).toBe('running')
    expect(envoyBeforeStart).toHaveBeenCalledWith('p9m-x')
    expect(vi.mocked(envoyBeforeStart).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(composeStart).mock.invocationCallOrder[0])
    vi.mocked(composeStart).mockClear()
    vi.mocked(envoyBeforeStart).mockRejectedValueOnce(new Error('EROFS'))
    spy.mockResolvedValueOnce({ name: 'p9m-x', owner: 'u@x', status: 'exited' } as never)
    await expect(sandboxService.startSandbox(ADMIN, 'p9m-x')).rejects.toThrow('EROFS')
    expect(composeStart).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  // A first start that pulls images can take long: a second one must not run beside it; a delete frees the name
  it('a start claim holds for up to 60 minutes, and deleting the sandbox clears it', async () => {
    const { startInProgress, claimStart, clearStartClaim, CLAIM_MAX_MS } = await import('../../services/startClaim')
    expect(CLAIM_MAX_MS).toBe(60 * 60_000)
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const c = claimStart('p9m-slow')!
      vi.setSystemTime(Date.now() + 30 * 60_000)
      expect(startInProgress('p9m-slow')).toBe(true)
      vi.setSystemTime(Date.now() + 31 * 60_000)
      expect(startInProgress('p9m-slow')).toBe(false)
      c.release()
      claimStart('p9m-gone')
      clearStartClaim('p9m-gone')
      expect(startInProgress('p9m-gone')).toBe(false)
    } finally { vi.useRealTimers() }
  })

  // One start in progress per sandbox, shared with the web wake, the TCP wake and the session watch: whoever came first
  // is the one the audit log names (sandbox.wake), and the others wait for it
  it('holds the start claim while it starts, released after, also when the start fails; started or running', async () => {
    const { startInProgress, claimStart } = await import('../../services/startClaim')
    const spy = vi.spyOn(sandboxOps, 'getSandbox')
    spy.mockResolvedValue({ name: 'p9m-x', owner: 'u@x', status: 'exited' } as never)
    let done!: () => void
    vi.mocked(composeStart).mockReturnValueOnce(new Promise<void>(r => { done = r }))
    const p = sandboxOps.startSandbox('p9m-x')
    expect(startInProgress('p9m-x')).toBe(true)                 // taken before its first await
    await vi.waitFor(() => expect(composeStart).toHaveBeenCalled())
    done()
    expect(await p).toMatchObject({ result: 'started', from: 'asleep' })
    expect(startInProgress('p9m-x')).toBe(false)
    vi.mocked(composeStart).mockRejectedValueOnce(new Error('start failed'))
    await expect(sandboxService.startSandbox(ADMIN, 'p9m-x')).rejects.toThrow('start failed')
    expect(startInProgress('p9m-x')).toBe(false)
    slot = { ok: false, refusal }
    await expect(sandboxService.startSandbox(ADMIN, 'p9m-x')).rejects.toMatchObject({ code: 'LIMIT' })
    expect(startInProgress('p9m-x')).toBe(false)
    slot = { ok: true, release: vi.fn() }
    // Another path's claim: started all the same (POST start answers as before), that claim left alone
    const other = claimStart('p9m-x')!
    expect(await sandboxService.startSandbox(ADMIN, 'p9m-x')).toBe('started')
    expect(startInProgress('p9m-x')).toBe(true)
    // Its own path's claim, handed in: not taken again, not released
    expect(await sandboxOps.startSandbox('p9m-x', { claim: other })).toMatchObject({ result: 'started' })
    expect(startInProgress('p9m-x')).toBe(true)
    other.release()
    expect(startInProgress('p9m-x')).toBe(false)
    spy.mockResolvedValue({ name: 'p9m-x', owner: 'u@x', status: 'running' } as never)
    expect(await sandboxService.startSandbox(ADMIN, 'p9m-x')).toBe('running')
    spy.mockRestore()
  })

  it('swap: puts the named running sandbox of the same owner to sleep first, then wakes this one', async () => {
    const spy = vi.spyOn(sandboxOps, 'getSandbox')
    spy.mockImplementation(async (n: string) => ({ name: n, owner: 'u@x', status: n === 'p9m-shop' ? 'running' : 'exited' }) as never)
    await sandboxService.startSandbox(ADMIN, 'p9m-x', { sleep: 'p9m-shop' })
    expect(composeStop).toHaveBeenCalledWith('/opt/sandboxes/admin/p9m-shop/docker-compose.yml', undefined) // on purpose: no hold's
    expect(composeStart).toHaveBeenCalledWith('/opt/sandboxes/admin/p9m-x/docker-compose.yml')
    expect(vi.mocked(composeStop).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(composeStart).mock.invocationCallOrder[0])
    spy.mockRestore()
  })

  // The session probe of its last start must not wake it again through Sablier once it is stopped
  it('a stop ends the Sablier session probe before it stops the containers', async () => {
    const spy = vi.spyOn(sandboxOps, 'getSandbox')
    spy.mockResolvedValueOnce({ name: 'p9m-x', owner: 'u@x', status: 'running' } as never)
    vi.mocked(cancelSablierPrime).mockClear()
    await sandboxService.stopSandbox(ADMIN, 'p9m-x')
    expect(cancelSablierPrime).toHaveBeenCalledWith('p9m-x')
    expect(vi.mocked(cancelSablierPrime).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(composeStop).mock.invocationCallOrder[0])
    spy.mockRestore()
  })

  it("a stop and a restart drop the kept connections to its Docker once it is stopped", async () => {
    const { dropInner } = await import('../../services/executor/innerLink')
    const spy = vi.spyOn(sandboxOps, 'getSandbox')
    spy.mockResolvedValue({ name: 'p9m-x', owner: 'u@x', status: 'running' } as never)
    for (const what of ['stopSandbox', 'restartSandbox'] as const) {
      vi.mocked(dropInner).mockClear(); vi.mocked(composeStop).mockClear()
      await sandboxService[what](ADMIN, 'p9m-x')
      expect(dropInner, what).toHaveBeenCalledExactlyOnceWith('p9m-x')
      expect(vi.mocked(composeStop).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(dropInner).mock.invocationCallOrder[0])
    }
    spy.mockRestore()
  })

  it("a restart asks for its gateway's image before it is stopped, and its start is told when that is not to be had", async () => {
    const { envoyBeforeStart, imageBeforeStop } = await import('../../services/egress/beforeStart')
    const spy = vi.spyOn(sandboxOps, 'getSandbox')
    spy.mockResolvedValue({ name: 'p9m-x', owner: 'u@x', status: 'running' } as never)
    vi.mocked(composeStop).mockClear(); vi.mocked(envoyBeforeStart).mockClear()
    const no = new Error('ghcr.io: 503')
    vi.mocked(imageBeforeStop).mockClear().mockResolvedValueOnce(no as never)
    await sandboxService.restartSandbox(ADMIN, 'p9m-x')
    expect(imageBeforeStop).toHaveBeenCalledExactlyOnceWith('p9m-x')
    expect(vi.mocked(imageBeforeStop).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(composeStop).mock.invocationCallOrder[0])
    expect(envoyBeforeStart).toHaveBeenCalledExactlyOnceWith('p9m-x', no)
    spy.mockRestore()
  })

  it('a restart that could not start again is refused before the stop, and one of a stopped sandbox does not ask for the image twice', async () => {
    const { imageBeforeStop } = await import('../../services/egress/beforeStart')
    const spy = vi.spyOn(sandboxOps, 'getSandbox')
    spy.mockResolvedValue({ name: 'p9m-x', owner: 'u@x', status: 'running' } as never)
    vi.mocked(composeStop).mockClear(); vi.mocked(imageBeforeStop).mockClear()
    vi.mocked(imageBeforeStop).mockRejectedValueOnce(Object.assign(new Error('no image'), { code: 'NO_IMAGE' }))
    await expect(sandboxService.restartSandbox(ADMIN, 'p9m-x')).rejects.toMatchObject({ code: 'NO_IMAGE' })
    expect(composeStop).not.toHaveBeenCalled()
    spy.mockResolvedValue({ name: 'p9m-x', owner: 'u@x', status: 'exited' } as never)
    const start = vi.spyOn(sandboxOps, 'startSandbox').mockResolvedValue({} as never)
    await sandboxService.restartSandbox(ADMIN, 'p9m-x')
    expect(start).toHaveBeenCalledTimes(1)
    expect(imageBeforeStop).toHaveBeenCalledTimes(1)
    start.mockRestore(); spy.mockRestore()
  })

  it("a Sleep whose stop met a container its gateway's renew had just removed: it sleeps, so it counts as put to sleep by hand (one that never sleeps would be started again); not while it runs on", async () => {
    const { containerRunState } = await import('../../services/docker')
    const { markSleptByHand } = await import('../../services/sleptByHand')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const spy = vi.spyOn(sandboxOps, 'getSandbox')
    spy.mockResolvedValue({ name: 'p9m-x', owner: 'u@x', status: 'running' } as never)
    vi.mocked(markSleptByHand).mockClear()
    const gone = new Error('Error response from daemon: No such container: 8976db45')
    vi.mocked(composeStop).mockRejectedValueOnce(gone)
    vi.mocked(containerRunState).mockResolvedValueOnce({ running: false, startedAt: '', finishedAt: '' } as never)
    await sandboxService.stopSandbox(ADMIN, 'p9m-x')
    expect(markSleptByHand).toHaveBeenCalledExactlyOnceWith('p9m-x')
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/p9m-x: .*No such container/))
    for (const state of [{ running: true, startedAt: '', finishedAt: '' }, null]) {
      vi.mocked(composeStop).mockRejectedValueOnce(gone)
      vi.mocked(containerRunState).mockResolvedValueOnce(state as never)
      await expect(sandboxService.stopSandbox(ADMIN, 'p9m-x')).rejects.toThrow('No such container')
    }
    expect(markSleptByHand).toHaveBeenCalledTimes(1)
    spy.mockRestore(); warn.mockRestore()
  })

  it('a stop lets session probes run again once its containers are stopped, or the stop failed', async () => {
    const spy = vi.spyOn(sandboxOps, 'getSandbox')
    spy.mockResolvedValue({ name: 'p9m-x', owner: 'u@x', status: 'running' } as never)
    vi.mocked(sablierStopDone).mockClear()
    await sandboxService.stopSandbox(ADMIN, 'p9m-x')
    expect(sablierStopDone).toHaveBeenCalledWith('p9m-x')
    expect(vi.mocked(composeStop).mock.invocationCallOrder.at(-1)!).toBeLessThan(vi.mocked(sablierStopDone).mock.invocationCallOrder[0])
    vi.mocked(sablierStopDone).mockClear()
    vi.mocked(composeStop).mockRejectedValueOnce(new Error('boom'))
    await expect(sandboxService.stopSandbox(ADMIN, 'p9m-x')).rejects.toThrow('boom')
    expect(sablierStopDone).toHaveBeenCalledWith('p9m-x')
    spy.mockRestore()
  })

  // A sandbox that never sleeps stays asleep after a Sleep; a backup's stop is not one (the watch starts it again)
  it('marks a stop on purpose as slept by hand, not the stop of a hold', async () => {
    const { markSleptByHand } = await import('../../services/sleptByHand')
    const spy = vi.spyOn(sandboxOps, 'getSandbox')
    spy.mockResolvedValue({ name: 'p9m-x', owner: 'u@x', status: 'running' } as never)
    vi.mocked(markSleptByHand).mockClear()
    await sandboxOps.stopSandbox('p9m-x', '2026-12-12T10:00:00Z')
    expect(markSleptByHand).not.toHaveBeenCalled()
    await sandboxService.stopSandbox(ADMIN, 'p9m-x')
    expect(markSleptByHand).toHaveBeenCalledWith('p9m-x')
    vi.mocked(composeStop).mockRejectedValueOnce(new Error('boom'))
    vi.mocked(markSleptByHand).mockClear()
    await expect(sandboxService.stopSandbox(ADMIN, 'p9m-x')).rejects.toThrow('boom')
    expect(markSleptByHand).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it("swap refused, nothing put to sleep: itself, not running, or someone else's", async () => {
    const spy = vi.spyOn(sandboxOps, 'getSandbox')
    spy.mockImplementation(async (n: string) => ({ name: n, owner: n === 'p9m-theirs' ? 'v@x' : 'u@x', status: n === 'p9m-idle' ? 'exited' : n === 'p9m-x' ? 'exited' : 'running' }) as never)
    for (const sleep of ['p9m-x', 'p9m-idle', 'p9m-theirs']) {
      await expect(sandboxService.startSandbox(ADMIN, 'p9m-x', { sleep })).rejects.toMatchObject({ code: 'BAD_SWAP' })
    }
    expect(composeStop).not.toHaveBeenCalled()
    spy.mockRestore()
  })
})

describe('final review fixes: restart, wake timing, swap order', () => {
  const refusal = { reason: 'running', title: 'Running limit reached', message: 'Running limit reached: 1 running sandbox allowed, running now: shop. Put one to sleep first.', limit: 1, running: ['p9m-shop'] }
  beforeEach(() => { vi.mocked(composeStart).mockClear(); vi.mocked(composeStop).mockClear(); slot = { ok: true, release: vi.fn() } })

  it('restart of an asleep sandbox is a wake: refused at the limit, nothing stopped or started', async () => {
    const spy = vi.spyOn(sandboxOps, 'getSandbox')
    spy.mockResolvedValue({ name: 'p9m-b', owner: 'u@x', status: 'exited' } as never)
    slot = { ok: false, refusal }
    await expect(sandboxService.restartSandbox(ADMIN, 'p9m-b')).rejects.toMatchObject({ code: 'LIMIT' })
    expect(composeStop).not.toHaveBeenCalled(); expect(composeStart).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it('marks the sandbox woken before its start (its router appears only later), also on a restart', async () => {
    const { markWoken } = await import('../../services/executor/busy')
    const spy = vi.spyOn(sandboxOps, 'getSandbox')
    spy.mockResolvedValue({ name: 'p9m-b', owner: 'u@x', status: 'exited' } as never)
    vi.mocked(markWoken).mockClear()
    await sandboxService.startSandbox(ADMIN, 'p9m-b')
    expect(vi.mocked(markWoken).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(composeStart).mock.invocationCallOrder[0])
    spy.mockResolvedValue({ name: 'p9m-b', owner: 'u@x', status: 'running' } as never)
    vi.mocked(markWoken).mockClear(); vi.mocked(composeStop).mockClear()
    await sandboxService.restartSandbox(ADMIN, 'p9m-b')
    expect(vi.mocked(markWoken).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(composeStop).mock.invocationCallOrder[0])
    spy.mockRestore()
  })

  it('a swap reserves first, counting the one to sleep as gone: still over the limit → nothing put to sleep', async () => {
    const { reserveWake } = await import('../../services/quota')
    const spy = vi.spyOn(sandboxOps, 'getSandbox')
    spy.mockImplementation(async (n: string) => ({ name: n, owner: 'u@x', status: n === 'p9m-shop' ? 'running' : 'exited' }) as never)
    slot = { ok: false, refusal }
    await expect(sandboxService.startSandbox(ADMIN, 'p9m-x', { sleep: 'p9m-shop' })).rejects.toMatchObject({ code: 'LIMIT' })
    expect(reserveWake).toHaveBeenLastCalledWith('u@x', 'p9m-x', 'exited', 'p9m-shop')
    expect(composeStop).not.toHaveBeenCalled()
    spy.mockRestore()
  })
})

// A create without a name draws one from the sandbox directories (a directory listing), not by asking Docker about
// every container (10-20 s on a busy server)
describe('freeRawName', () => {
  it('does not ask Docker, and draws a generated name', () => {
    vi.mocked(listManagedContainers).mockClear()
    const name = freeRawName()
    expect(name).toMatch(/^[a-z][a-z0-9]{5}$/)
    expect(listManagedContainers).not.toHaveBeenCalled()
  })
})

// While a sandbox is being made, its directory exists before its containers (read as deep sleep), then its containers
// before they run (asleep): the list said deep sleep, then asleep, for a sandbox that was only being created
describe('a sandbox being created', () => {
  it('is listed as creating, whatever its containers say', async () => {
    const { markCreating, creatingDone } = await import('../../services/executor/busy')
    vi.mocked(listManagedContainers).mockResolvedValueOnce([
      { name: 'p9m-cr1', template: 'starter', runtime: 'sysbox', compose: 'template', ssh: false, owner: 'admin', status: 'created', container_id: 'c1', created_at: '' },
      { name: 'p9m-cr2', template: 'starter', runtime: 'sysbox', compose: 'template', ssh: false, owner: 'admin', status: 'exited', container_id: 'c2', created_at: '' },
    ])
    markCreating('p9m-cr1')
    try {
      const list = await sandboxService.listSandboxes(ADMIN)
      expect(list.find(s => s.name === 'p9m-cr1')?.status).toBe('creating')
      expect(list.find(s => s.name === 'p9m-cr2')?.status).toBe('exited')
    } finally { creatingDone('p9m-cr1') }
  })
  it('counts as creating in the summary (not asleep, not deep sleep)', async () => {
    const { markCreating, creatingDone } = await import('../../services/executor/busy')
    vi.mocked(listManagedContainers).mockResolvedValueOnce([
      { name: 'p9m-cr3', template: 'starter', runtime: 'sysbox', compose: 'template', ssh: false, owner: 'admin', status: 'created', container_id: 'c3', created_at: '' },
    ])
    markCreating('p9m-cr3')
    try {
      expect((await sandboxService.listSandboxStates(ADMIN)).find(s => s.name === 'p9m-cr3')?.status).toBe('creating')
    } finally { creatingDone('p9m-cr3') }
  })
})

describe("the sandbox's dockerd settings", () => {
  it('Docker Hub through the cache as its mirror; the ghcr.io cache and the p9m registry over plain http', () => {
    const d = JSON.parse(daemonJson('lvh.me'))
    expect(d['registry-mirrors']).toEqual(['http://registry-cache:5000'])
    expect(d['insecure-registries']).toEqual(['registry-cache:5000', 'registry-cache:5001', 'registry.lvh.me'])
  })
  it("rotates the logs of the sandbox's containers", () => {
    expect(JSON.parse(daemonJson('lvh.me'))).toMatchObject({ 'log-driver': 'json-file', 'log-opts': { 'max-size': '10m', 'max-file': '3' } })
  })
  it("keeps the runtime's own settings", () => {
    expect(JSON.parse(daemonJson('lvh.me', { tlsverify: true })).tlsverify).toBe(true)
  })
})
