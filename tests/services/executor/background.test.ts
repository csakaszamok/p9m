import { describe, it, expect, vi } from 'vitest'

const order: string[] = []
const work = vi.hoisted(() => ({ found: false }))
const step = (name: string) => vi.fn(async () => { order.push(name) })
vi.mock('../../../services/subpathMigration', () => ({ leaveOldFolder: step('paths'), migrateSubpaths: vi.fn(async (begun: () => void) => { order.push('subpaths'); if (work.found) begun(); order.push('subpaths end') }), roundAhead: vi.fn() }))
vi.mock('../../../services/appsDomainMigration', () => ({ migrateAppsDomain: step('apps-domain') }))
vi.mock('../../../services/networkMigration', () => ({ migrateIsolatedNetwork: vi.fn(async () => { order.push('network'); throw new Error('no network') }) }))
vi.mock('../../../services/egress/migration', () => ({ migrateEgress: step('egress') }))
vi.mock('../../../services/imageMigration', () => ({ migrateSandboxImage: step('image'), reconcileSleepPrune: step('sleep-prune') }))
vi.mock('../../../services/logMigration', () => ({ migrateLogLimits: step('logs') }))
vi.mock('../../../services/uploadTimeoutMigration', () => ({ migrateVhostTimeout: step('timeout') }))
vi.mock('../../../services/versionStep', () => ({ recordVersion: vi.fn(() => { order.push('version') }) }))
vi.mock('../../../services/backup/run', () => ({
  recoverBackups: vi.fn(async (around: () => Promise<unknown>) => { order.push('recover begins'); await around(); order.push('recover ends') }),
}))
vi.mock('../../../services/backup/scheduler', () => ({ startBackupScheduler: vi.fn(() => { order.push('backup scheduler') }) }))
vi.mock('../../../services/registryGc', () => ({ startRegistryGc: vi.fn(() => { order.push('registry gc') }) }))
vi.mock('../../../services/diskSampler', () => ({ startDiskSampler: vi.fn(() => { order.push('disk sampler') }) }))
vi.mock('../../../services/usageSampler', () => ({ startUsageSampler: vi.fn((ms: number) => { order.push(`usage sampler ${ms}`) }) }))
vi.mock('../../../services/socketMounts', () => ({ projectContainers: vi.fn(async () => []), directSocketWarning: () => null, ownSocketWarning: () => null }))
vi.mock('../../../services/leftoverDind', () => ({ leftoverDindSandboxes: () => [] }))
vi.mock('../../../services/hostInfo', () => ({ hostInfo: vi.fn(async () => ({ defaultRuntime: 'sysbox-runc', runtimeMissing: null, desktopWindows: false, kvm: null })) }))

const folders = vi.hoisted(() => ({ gone: null as string | null }))
vi.mock('../../../services/executor/refusedStarts', () => ({ noFolders: async () => folders.gone, startRefused: step('refused starts'), assertFoldersThere: () => {} }))
const bases = vi.hoisted(() => ({ clean: vi.fn(() => []) }))
vi.mock('../../../services/executor/systemBase', async orig => ({ ...(await orig<object>()), cleanUnusedBases: bases.clean }))
vi.mock('../../../services/executor/copiedFolders', () => ({ copiedFolderWarnings: () => ['WARNING: a copy'] }))

const { startExecutorBackground } = await import('../../../services/executor/background')

describe('startExecutorBackground', () => {
  it('samplers and the clean-up at once; the migrations only once the firewall answered, in order, one failure not stopping the rest, then the version is recorded; backups last', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let answer!: () => void
    const egressReady = new Promise<void>(r => { answer = r })
    startExecutorBackground({ egressReady })
    await new Promise(r => setTimeout(r, 20))
    expect(order).toEqual(['usage sampler 10000', 'disk sampler', 'registry gc', 'recover begins'])
    answer()
    await vi.waitFor(() => expect(order).toContain('backup scheduler'))
    expect(order.slice(4)).toEqual(['paths', 'subpaths', 'subpaths end', 'apps-domain', 'network', 'egress', 'image', 'sleep-prune', 'logs', 'timeout', 'version', 'refused starts', 'recover ends', 'backup scheduler'])
    expect(console.error).toHaveBeenCalledWith('[network] migration failed:', expect.any(Error))
    expect(warn.mock.calls.filter(c => c[0] === 'WARNING: a copy')).toHaveLength(1)
    // It counts as run all the same, and that is said
    expect(console.error).toHaveBeenLastCalledWith(expect.stringMatching(/^\[version\] WARNING: .*network.*next minor version/))
  })
  it('Docker has sandboxes and the folder is empty: no migration, no base removed, a line in the log', async () => {
    order.length = 0; folders.gone = 'opt/sandboxes is empty'; bases.clean.mockClear()
    startExecutorBackground({ egressReady: Promise.resolve() })
    await vi.waitFor(() => expect(order).toContain('backup scheduler'))
    folders.gone = null
    expect(order.slice(order.indexOf('recover begins'))).toEqual(['recover begins', 'recover ends', 'backup scheduler'])
    expect(bases.clean).not.toHaveBeenCalled()
    expect(console.error).toHaveBeenCalledWith('[start] opt/sandboxes is empty')
  })
  it('sandboxes are to be made anew, which may take an hour: backups do not wait for its end', async () => {
    order.length = 0; work.found = true
    startExecutorBackground({ egressReady: Promise.resolve() })
    await vi.waitFor(() => expect(order).toContain('recover ends'))
    expect(order.indexOf('recover begins')).toBeLessThan(order.indexOf('backup scheduler'))
    expect(order.slice(order.indexOf('paths'), order.indexOf('apps-domain'))).toEqual(['paths', 'subpaths', 'backup scheduler', 'subpaths end'])
  })
})
