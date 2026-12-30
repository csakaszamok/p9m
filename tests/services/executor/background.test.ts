import { afterAll, afterEach, describe, it, expect, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const sandboxes = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-background-'))
vi.stubEnv('SANDBOXES_DIR', sandboxes)
afterAll(() => fs.rmSync(sandboxes, { recursive: true, force: true }))

const order: string[] = []
const work = vi.hoisted(() => ({ found: false }))
const step = (name: string) => vi.fn(async () => { order.push(name) })
vi.mock('../../../services/subpathMigration', () => ({ leaveOldFolder: step('paths'), migrateSubpaths: vi.fn(async (begun: () => void) => { order.push('subpaths'); if (work.found) begun(); order.push('subpaths end') }), roundAhead: vi.fn() }))
vi.mock('../../../services/appsDomainMigration', () => ({ migrateAppsDomain: step('apps-domain') }))
vi.mock('../../../services/networkMigration', () => ({ migrateIsolatedNetwork: vi.fn(async () => { order.push('network'); throw new Error('no network') }) }))
const unseen = vi.hoisted(() => ({ why: [] as string[] }))
vi.mock('../../../services/egress/migration', () => ({ migrateEgress: step('egress'), sayStillOld: vi.fn(() => { order.push('still old') }), sayNotLookedAt: (why: string) => { unseen.why.push(why) } }))
vi.mock('../../../services/executor/engine', () => ({ sayLooseSources: step('loose sources'), looseSources: async () => 'loose here' }))
vi.mock('../../../services/imageMigration', () => ({ migrateSandboxImage: step('image'), reconcileSleepPrune: step('sleep-prune') }))
const late = vi.hoisted(() => ({ held: [] as string[] }))
vi.mock('../../../services/logMigration', async () => {
  const { skipHeld } = await import('../../../services/hold'), { roundEntries } = await import('../../../services/migrationRound')
  return { migrateLogLimits: vi.fn(async () => { const seen = roundEntries().map(e => e.name); order.push(['logs', ...seen].join(' ')); for (const n of late.held.splice(0)) skipHeld('logs', n, path.join(sandboxes, 'admin', n)) }) }
})
vi.mock('../../../services/uploadTimeoutMigration', () => ({ migrateVhostTimeout: step('timeout') }))
vi.mock('../../../services/versionStep', () => ({ recordVersion: vi.fn(() => { order.push('version') }) }))
vi.mock('../../../services/backup/run', () => ({
  recoverBackups: vi.fn(async (around: () => Promise<unknown>) => { order.push('recover begins'); await around(); order.push('recover ends') }),
}))
const holders = vi.hoisted(() => ({ looks: 0 }))
vi.mock('../../../services/executor/holders', () => ({ removeLeftHolders: async () => { holders.looks++ } }))
const off = vi.hoisted(() => ({ said: [] as string[] }))
vi.mock('../../../services/backup/scheduler', () => ({ startBackupScheduler: vi.fn(() => { order.push('backup scheduler') }), leaveBackupsOff: (why: string) => { off.said.push(why) } }))
vi.mock('../../../services/registryGc', () => ({ startRegistryGc: vi.fn(() => { order.push('registry gc') }) }))
vi.mock('../../../services/diskSampler', () => ({ dropLeftMeasurements: vi.fn(async () => {}), startDiskSampler: vi.fn(() => { order.push('disk sampler') }) }))
vi.mock('../../../services/usageSampler', () => ({ startUsageSampler: vi.fn((ms: number) => { order.push(`usage sampler ${ms}`) }) }))
vi.mock('../../../services/socketMounts', () => ({ projectContainers: vi.fn(async () => []), directSocketWarning: () => null, ownSocketWarning: () => null }))
vi.mock('../../../services/leftoverDind', () => ({ leftoverDindSandboxes: () => [] }))
vi.mock('../../../services/hostInfo', () => ({ hostInfo: vi.fn(async () => ({ defaultRuntime: 'sysbox-runc', runtimeMissing: null, desktopWindows: false, kvm: null, os: { OperatingSystem: 'Ubuntu 24.04' }, runtimes: ['runc', 'sysbox-runc'] })) }))

const folders = vi.hoisted(() => ({ gone: null as string | null }))
vi.mock('../../../services/executor/refusedStarts', () => ({ noFolders: async () => folders.gone, startRefused: step('refused starts'), assertFoldersThere: () => {} }))
// The sandboxes a stop of the whole server put to sleep: waking them may take long, or never end
vi.mock('../../../services/executor/pause', () => ({ resumeAfterStart: () => ({ settle: step('settle'), go: () => { order.push('resume') }, never: (why: string) => { order.push(`no resume: ${why}`) } }) }))
vi.mock('../../../services/executor/pool/keep', () => ({ startPool: step('pool') }))
vi.mock('../../../services/executor/oldContainers', () => ({ startOldContainers: () => { order.push('old containers') } }))
const gvisor = vi.hoisted(() => ({ listed: true, wait: null as null | Promise<void> }))
vi.mock('../../../services/executor/gvisorReady', () => ({ waitForGvisor: async () => { order.push('gvisor wait'); await gvisor.wait; return gvisor.listed } }))
const beside = vi.hoisted(() => ({ why: null as string | null }))
vi.mock('../../../services/executor/otherInstall', () => ({ noRoundBeside: async () => beside.why, heldElsewhere: () => new Map() }))
const bases = vi.hoisted(() => ({ clean: vi.fn(async () => []), hold: vi.fn(async () => {}) }))
vi.mock('../../../services/executor/systemBase', async orig => ({ ...(await orig<object>()), cleanUnusedBases: bases.clean, ensureHolders: bases.hold }))
vi.mock('../../../services/executor/copiedFolders', () => ({ copiedFolderWarnings: () => ['WARNING: a copy'] }))

const { startExecutorBackground } = await import('../../../services/executor/background')
const { hostInfo } = await import('../../../services/hostInfo')

describe('startExecutorBackground', () => {
  it('samplers and the clean-up at once; the migrations only once the firewall answered, in order, one failure not stopping the rest, then the version is recorded; backups last', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let answer!: () => void
    const egressReady = new Promise<void>(r => { answer = r })
    startExecutorBackground({ egressReady })
    await new Promise(r => setTimeout(r, 20))
    expect(order).toEqual(['usage sampler 10000', 'disk sampler', 'gvisor wait', 'loose sources', 'registry gc', 'settle', 'recover begins'])
    answer()
    await vi.waitFor(() => expect(order).toContain('backup scheduler'))
    expect(order.slice(7)).toEqual(['paths', 'subpaths', 'subpaths end', 'apps-domain', 'network', 'egress', 'image', 'sleep-prune', 'logs', 'timeout', 'still old', 'version', 'refused starts', 'resume', 'pool', 'old containers', 'recover ends', 'backup scheduler'])
    expect(console.error).toHaveBeenCalledWith('[network] migration failed:', expect.any(Error))
    expect(warn.mock.calls.filter(c => c[0] === 'WARNING: a copy')).toHaveLength(1)
    // It counts as run all the same, and that is said
    expect(console.error).toHaveBeenLastCalledWith(expect.stringMatching(/^\[version\] WARNING: .*network.*next minor version/))
  })
  it('on Docker Desktop the migrations and the line about the runtime wait for gVisor, and nothing else does', async () => {
    order.length = 0
    let listed!: () => void
    gvisor.wait = new Promise<void>(r => { listed = r })
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    log.mockClear()
    startExecutorBackground({ egressReady: Promise.resolve() })
    await new Promise(r => setTimeout(r, 20))
    expect(order).toEqual(['usage sampler 10000', 'disk sampler', 'gvisor wait', 'loose sources', 'registry gc', 'settle', 'recover begins'])
    expect(log).not.toHaveBeenCalledWith(expect.stringMatching(/^\[runtime\]/))
    gvisor.wait = null; listed()
    await vi.waitFor(() => expect(order).toContain('backup scheduler'))
    expect(order).toContain('paths')
    expect(log).toHaveBeenCalledWith('[runtime] new sandboxes run on sysbox-runc (auto)')
  })
  it('gVisor still not listed when the wait is over: the migrations run all the same', async () => {
    order.length = 0; gvisor.listed = false
    startExecutorBackground({ egressReady: Promise.resolve() })
    await vi.waitFor(() => expect(order).toContain('backup scheduler'))
    gvisor.listed = true
    expect(order.indexOf('gvisor wait')).toBeLessThan(order.indexOf('paths'))
    expect(order).toEqual(expect.arrayContaining(['paths', 'image', 'timeout', 'version', 'refused starts']))
  })
  it('a copy of an install that runs here: no migration, no backup and none taken up again (they stop the original\'s sandboxes), its version not recorded, a line in the log', async () => {
    order.length = 0; beside.why = 'another Purgatorium runs here'; off.said = []
    const own = path.join(sandboxes, 'admin')
    for (const [n, reason] of [['p9m-held', 'backup'], ['p9m-free', '']]) { fs.mkdirSync(path.join(own, n), { recursive: true }); if (reason) fs.writeFileSync(path.join(own, n, 'hold.json'), JSON.stringify({ reason, since: 'x', wasRunning: true })) }
    startExecutorBackground({ egressReady: Promise.resolve() })
    await vi.waitFor(() => expect(off.said).toHaveLength(1))
    await new Promise(r => setTimeout(r, 20))
    beside.why = null
    expect(unseen.why.splice(0)).toEqual(['another Purgatorium runs here'])
    expect(order).toEqual(['usage sampler 10000', 'disk sampler', 'gvisor wait', 'loose sources', 'registry gc', 'no resume: another Purgatorium runs here'])
    fs.rmSync(own, { recursive: true })
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/^\[start\] another Purgatorium runs here\. .*stay stopped.*: p9m-held$/))
  })
  it('one held for a backup is looked at once more by the later migrations, and only that one', async () => {
    order.length = 0
    for (const n of ['p9m-a', 'p9m-b']) { fs.mkdirSync(path.join(sandboxes, 'admin', n), { recursive: true }); fs.writeFileSync(path.join(sandboxes, 'admin', n, 'docker-compose.yml'), '') }
    fs.writeFileSync(path.join(sandboxes, 'admin', 'p9m-a', 'hold.json'), JSON.stringify({ reason: 'backup', since: 'x', wasRunning: true }))
    late.held = ['p9m-a']
    startExecutorBackground({ egressReady: Promise.resolve() })
    await vi.waitFor(() => expect(order).toContain('backup scheduler'))
    fs.rmSync(path.join(sandboxes, 'admin'), { recursive: true })
    expect(order.slice(order.indexOf('apps-domain'), order.indexOf('version'))).toEqual([
      'apps-domain', 'network', 'egress', 'image', 'sleep-prune', 'logs p9m-a p9m-b', 'timeout', 'apps-domain', 'network', 'egress', 'image', 'sleep-prune', 'logs p9m-a', 'timeout', 'still old'])
  })
  it('Docker has sandboxes and the folder is empty: no migration, no backup, no base removed, a line in the log', async () => {
    expect(holders.looks).toBeGreaterThan(0) // by the starts above
    bases.hold.mockClear()
    order.length = 0; folders.gone = 'opt/sandboxes is empty'; bases.clean.mockClear(); holders.looks = 0; off.said = []
    startExecutorBackground({ egressReady: Promise.resolve() })
    await vi.waitFor(() => expect(off.said).toHaveLength(1))
    await new Promise(r => setTimeout(r, 20))
    folders.gone = null
    expect(unseen.why.splice(0)).toEqual(['opt/sandboxes is empty'])
    expect(order).toEqual(['usage sampler 10000', 'disk sampler', 'gvisor wait', 'loose sources', 'registry gc', 'no resume: opt/sandboxes is empty'])
    expect(bases.clean).not.toHaveBeenCalled(); expect(bases.hold).not.toHaveBeenCalled(); expect(holders.looks).toBe(0)
    expect(console.error).toHaveBeenCalledWith('[start] opt/sandboxes is empty')
  })
  it('no word of the gateways without a look at them: the recovery of backups failed before the migrations, or the look itself', async () => {
    const { recoverBackups } = await import('../../../services/backup/run'), { sayStillOld } = await import('../../../services/egress/migration')
    expect(unseen.why).toEqual([]) // by the starts that went through
    order.length = 0
    vi.mocked(recoverBackups).mockRejectedValueOnce(new Error('EIO'))
    startExecutorBackground({ egressReady: Promise.resolve() })
    await vi.waitFor(() => expect(order).toContain('backup scheduler'))
    expect(order).not.toContain('still old')
    expect(order.filter(o => o === 'resume')).toHaveLength(1) // no migration comes any more
    expect(unseen.why.splice(0)).toEqual([expect.stringMatching(/recovery of backups/)])
    // After them: they were looked at
    vi.mocked(recoverBackups).mockImplementationOnce(async around => { await around(); throw new Error('EIO') })
    order.length = 0
    startExecutorBackground({ egressReady: Promise.resolve() })
    await vi.waitFor(() => expect(order).toContain('backup scheduler'))
    expect([order.includes('still old'), unseen.why]).toEqual([true, []])
    expect(order.filter(o => o === 'resume')).toHaveLength(1)
    expect(sayStillOld).toHaveBeenLastCalledWith('loose here')
    vi.mocked(sayStillOld).mockImplementationOnce(() => { throw new Error('EIO') })
    order.length = 0
    startExecutorBackground({ egressReady: Promise.resolve() })
    await vi.waitFor(() => expect(order).toContain('backup scheduler'))
    expect(unseen.why.splice(0)).toHaveLength(1)
  })
  it('sandboxes are to be made anew, which may take an hour: backups do not wait for its end', async () => {
    order.length = 0; work.found = true
    startExecutorBackground({ egressReady: Promise.resolve() })
    await vi.waitFor(() => expect(order).toContain('recover ends'))
    expect(bases.hold).toHaveBeenCalledTimes(1)
    expect(order.indexOf('recover begins')).toBeLessThan(order.indexOf('backup scheduler'))
    expect(order.slice(order.indexOf('paths'), order.indexOf('apps-domain'))).toEqual(['paths', 'subpaths', 'backup scheduler', 'subpaths end'])
  })
  // An unhandled rejection would end the executor: on Docker Desktop with p9m-gvisor, Docker may not say its host yet
  it.each(['defaultRuntime', 'runtimeMissing'])('%s cannot be told at the start: a warning, and the work goes on', async fact => {
    order.length = 0
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    const info = vi.mocked(hostInfo), real = info.getMockImplementation()!
    info.mockImplementation(async (caller, want, runtime) => {
      if (want.includes(fact as never)) throw new Error('Docker did not say what host this is')
      return real(caller, want, runtime)
    })
    try {
      startExecutorBackground({ egressReady: Promise.resolve() })
      await vi.waitFor(() => expect(order).toContain('backup scheduler'))
      await new Promise(r => setTimeout(r, 20))
      expect(warn).toHaveBeenCalledWith('[runtime] the runtime of new sandboxes could not be checked yet: Docker did not say what host this is')
      expect(unhandled).not.toHaveBeenCalled()
    } finally { info.mockImplementation(real); process.off('unhandledRejection', unhandled) }
  })
})

describe('the line about the runtime of new sandboxes', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.stubEnv('SANDBOXES_DIR', sandboxes) })

  /** The [runtime] lines of a start on this host: [log, warn] */
  async function said(host: { defaultRuntime: string; desktopWindows: boolean; kvm?: string | null }, env: Record<string, string> = {}) {
    for (const [k, v] of Object.entries({ DEFAULT_RUNTIME: '', ALLOWED_RUNTIMES: '', P9M_GVISOR_SERVICE: '', ...env })) vi.stubEnv(k, v)
    order.length = 0
    const log = vi.spyOn(console, 'log').mockImplementation(() => {}), warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    log.mockClear(); warn.mockClear()
    const info = vi.mocked(hostInfo), real = info.getMockImplementation()!
    const os = { OperatingSystem: host.desktopWindows ? 'Docker Desktop' : 'Ubuntu 24.04' }
    info.mockImplementation(async () => ({ runtimeMissing: null, kvm: null, os, runtimes: ['runc', 'sysbox-runc'], ...host }) as never)
    try {
      startExecutorBackground({ egressReady: Promise.resolve() })
      await vi.waitFor(() => expect(order).toContain('backup scheduler'))
      await new Promise(r => setTimeout(r, 20))
    } finally { info.mockImplementation(real) }
    const runtime = (c: unknown[][]) => c.map(a => String(a[0])).filter(l => l.startsWith('[runtime]'))
    return [runtime(log.mock.calls), runtime(warn.mock.calls)]
  }
  const noKvm = 'no /dev/kvm'

  it('Docker Desktop on gVisor: one line, nothing about KVM', async () => {
    expect(await said({ defaultRuntime: 'gvisor', desktopWindows: true, kvm: noKvm }, { P9M_GVISOR_SERVICE: 'on' }))
      .toEqual([['[runtime] new sandboxes run on gvisor (auto): Docker Desktop'], []])
  })
  it('p9m-gvisor runs, but ALLOWED_RUNTIMES leaves gvisor out: the word to add', async () => {
    const [log, warn] = await said({ defaultRuntime: 'sysbox', desktopWindows: true }, { P9M_GVISOR_SERVICE: 'on', ALLOWED_RUNTIMES: 'sysbox,qemu' })
    // Said whether or not gVisor came in time: what is sure is that the service is in use
    expect(warn.filter(l => l.includes('add gvisor to ALLOWED_RUNTIMES'))).toEqual([expect.stringMatching(/^\[runtime\] p9m-gvisor is in use here/)])
    expect([...log, ...warn].join('\n')).not.toContain('docker-compose.desktop.yml')
  })
  it('Docker Desktop without p9m-gvisor: one line that names the file, beside today\'s', async () => {
    const [log, warn] = await said({ defaultRuntime: 'qemu', desktopWindows: true })
    expect(log).toContain('[runtime] new sandboxes run on qemu (auto): Docker Desktop for Windows with KVM')
    const file = [...log, ...warn].filter(l => l.includes('docker-compose.desktop.yml'))
    expect(file).toHaveLength(1)
    expect(file[0]).not.toContain('ALLOWED_RUNTIMES')
  })
  it('and where ALLOWED_RUNTIMES leaves gvisor out too, that line says both', async () => {
    const [log, warn] = await said({ defaultRuntime: 'qemu', desktopWindows: true }, { ALLOWED_RUNTIMES: 'sysbox,qemu' })
    const file = [...log, ...warn].filter(l => l.includes('docker-compose.desktop.yml'))
    expect(file).toHaveLength(1)
    expect(file[0]).toContain('gvisor to ALLOWED_RUNTIMES')
  })
  it('a Linux server on gVisor: one line, nothing of Docker Desktop', async () => {
    expect(await said({ defaultRuntime: 'gvisor', desktopWindows: false })).toEqual([['[runtime] new sandboxes run on gvisor (auto)'], []])
  })
  it('a Linux server without gVisor: it goes on with sysbox, and is told what to install', async () => {
    const [log, warn] = await said({ defaultRuntime: 'sysbox', desktopWindows: false })
    expect(log).toEqual(['[runtime] new sandboxes run on sysbox (auto)'])
    expect(warn).toEqual([expect.stringMatching(/^\[runtime\] .*scripts\/install-gvisor\.sh/)])
  })
  it('DEFAULT_RUNTIME=dind counts as auto here too', async () => {
    const [, warn] = await said({ defaultRuntime: 'sysbox', desktopWindows: false }, { DEFAULT_RUNTIME: 'dind' })
    expect(warn).toEqual([expect.stringContaining('scripts/install-gvisor.sh')])
  })
  it('a Linux server whose ALLOWED_RUNTIMES leaves gvisor out: the word to add', async () => {
    const [, warn] = await said({ defaultRuntime: 'sysbox', desktopWindows: false }, { ALLOWED_RUNTIMES: 'sysbox' })
    expect(warn).toEqual([expect.stringContaining('add gvisor to ALLOWED_RUNTIMES')])
  })
  it('a DEFAULT_RUNTIME of the operator\'s own: nothing of gVisor', async () => {
    const [log, warn] = await said({ defaultRuntime: 'sysbox', desktopWindows: true }, { DEFAULT_RUNTIME: 'sysbox' })
    expect([log, warn]).toEqual([['[runtime] new sandboxes run on sysbox'], []])
  })
})
