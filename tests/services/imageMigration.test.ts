import { describe, it, expect, vi, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import yaml from 'js-yaml'

vi.mock('../../services/compose', () => ({
  composeUp: vi.fn().mockResolvedValue(undefined),
  composeCreate: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../../services/docker', () => ({ getSandboxState: vi.fn() }))
vi.mock('../../services/executor/events', () => ({ announceStarted: vi.fn() }))
vi.mock('../../services/executor/busy', async orig => ({ ...await orig<typeof import('../../services/executor/busy')>(), markWoken: vi.fn() }))
vi.mock('../../services/sleepPrune', async importActual => ({ ...await importActual<typeof import('../../services/sleepPrune')>(), keepLastPrune: vi.fn().mockResolvedValue(undefined) }))
let sysbox: number[] | null = [0, 7, 1]
vi.mock('../../services/sysboxVersion', async importActual => ({ ...await importActual<typeof import('../../services/sysboxVersion')>(), sysboxVersion: vi.fn(async () => sysbox) }))

let kata: number[] | null = [4, 3, 1]
vi.mock('../../services/kataVersion', async importActual => ({ ...await importActual<typeof import('../../services/kataVersion')>(), kataVersion: vi.fn(async () => kata) }))

import { withCurrentImage, withSleepPrune, durationSeconds, withLogRotation, migrateSandboxImage, reconcileSleepPrune } from '../../services/imageMigration'
import { keepLastPrune } from '../../services/sleepPrune'
import { composeUp, composeCreate } from '../../services/compose'
import { announceStarted } from '../../services/executor/events'
import { getSandboxState } from '../../services/docker'
import { DOCKER_LOGS } from '../../services/executor/sandboxOps'
import { runtimeImages, withIsolatedNetwork } from '../../services/networkMigration'

const images = { kata: 'ghcr.io/csakaszamok/foxglove:0.12.0-kata', sysbox: 'ghcr.io/csakaszamok/foxglove:0.12.0-sysbox', dind: 'ghcr.io/csakaszamok/foxglove:0.12.0-dind' }
const compose = (image: string) => yaml.dump({ services: { sandbox: { image, container_name: 'x', labels: { 'p9m.managed': 'true' } }, frps: { image: 'fatedier/frps:v0.62.1' } } }, { lineWidth: -1 })
const imageOf = (text: string) => (yaml.load(text) as { services: { sandbox: { image: string } } }).services.sandbox.image
const state = (status: string, error = '') => ({ name: 'x', status, finishedAt: '', deepSleepAfter: '7d', staleNetwork: false, error })

describe('withCurrentImage', () => {
  it('moves an older foxglove to the runtime image of the same kind', () => {
    expect(imageOf(withCurrentImage(compose('ghcr.io/csakaszamok/foxglove:0.11.0-sysbox'), images)!)).toBe(images.sysbox)
    expect(imageOf(withCurrentImage(compose('ghcr.io/csakaszamok/foxglove:0.9.0-dind'), images)!)).toBe(images.dind)
  })

  it('leaves a current, newer or other image as it is', () => {
    expect(withCurrentImage(compose(images.sysbox), images)).toBeNull()
    expect(withCurrentImage(compose('ghcr.io/csakaszamok/foxglove:0.13.0-sysbox'), images)).toBeNull()
    expect(withCurrentImage(compose('example.com/mine:1.0.0-sysbox'), images)).toBeNull()
    expect(withCurrentImage(compose('ghcr.io/csakaszamok/foxglove:0.11.0-other'), images)).toBeNull()
  })
})

// The startup migrations run over every sandbox's compose file: a real rendered kata compose must come through them
// with only its image moved (imageMigration), and untouched by the network migration (its frps is on traefik-net)
describe('a rendered runtimes/kata.yaml through the startup migrations', () => {
  const vars: Record<string, string> = {
    name: 'p9m-k1', raw_name: 'k1', runtime_name: 'kata', template_name: 'starter', compose_source: 'template',
    created_at: '2026-11-14T00:00:00.000Z', sandbox_path: 'admin/p9m-k1', files_volume: 'p9m_sandboxes', host_domain: 'lvh.me',
    frp_token: 'tok', frps_api_auth: 'p9m:pw', registry_host: 'registry.lvh.me', ui_host: 'console.lvh.me',
    user_host: 'console.lvh.me', idle_timeout: '30m', deep_sleep_after: '7d', owner: '"admin"', cpus: '2', memory: '4g',
    subnet: '10.213.0.0/28', ip_range: '10.213.0.8/29', dns_ip: '10.213.0.2', sleep_prune: 'on',
  }
  // As services/sandbox.ts renders it (applyVarsText): ${key} replaced, a $ in a value doubled
  const rendered = () => {
    const runtime = yaml.load(fs.readFileSync(path.join(__dirname, '../../runtimes/kata.yaml'), 'utf8')) as { docker_compose: unknown }
    let text = yaml.dump(runtime.docker_compose, { lineWidth: -1 })
    for (const [k, v] of Object.entries(vars)) text = text.split(`\${${k}}`).join(v.replace(/\$/g, '$$$$'))
    return text
  }

  it('renders every variable (no ${...} left)', () => {
    expect(rendered()).not.toMatch(/\$\{\w+\}/)
  })

  it('withCurrentImage moves only the image', () => {
    const text = rendered()
    const before = yaml.load(text) as { services: { sandbox: { image: string } } }
    const newer = 'ghcr.io/csakaszamok/foxglove:9.9.9-kata'
    const out = withCurrentImage(text, { ...images, kata: newer })
    expect(out).not.toBeNull()
    before.services.sandbox.image = newer
    expect(yaml.load(out!)).toEqual(before)
  })

  it('withIsolatedNetwork leaves it alone', () => {
    expect(withIsolatedNetwork(rendered(), 'p9m-k1', { registryHost: 'registry.lvh.me', uiHost: 'console.lvh.me', images })).toBeNull()
  })
})

type Sb = { image: string; stop_grace_period?: string; environment?: Record<string, string>; labels?: Record<string, string> }
const sandboxOf = (text: string) => (yaml.load(text) as { services: { sandbox: Sb } }).services.sandbox
const composeWith = (image: string, extra: Partial<Sb> = {}) => yaml.dump({ services: { sandbox: { image, container_name: 'x', environment: { FRP_TOKEN: 't' }, ...extra }, frps: { image: 'fatedier/frps:v0.62.1' } } }, { lineWidth: -1 })

describe('durationSeconds', () => {
  it('reads compose durations', () => {
    expect(['40s', '2m', '1m30s', '1h', '1h2m3s', ' 5m '].map(durationSeconds)).toEqual([40, 120, 90, 3600, 3723, 300])
  })
  it('is null for anything else', () => {
    expect(['', 'soon', '1.5m', '10ms', '30', 90, undefined, null].map(durationSeconds)).toEqual([null, null, null, null, null, null, null, null])
  })
})

describe('withSleepPrune', () => {
  const sysbox = 'ghcr.io/csakaszamok/foxglove:0.13.0-sysbox', qemu = 'ghcr.io/csakaszamok/foxglove:0.13.1-qemu'
  it('adds the grace period and the setting where there are none, keeping the rest', () => {
    const text = composeWith(sysbox)
    const out = withSleepPrune(text, 'on')
    const before = yaml.load(text) as { services: { sandbox: Sb } }
    before.services.sandbox.stop_grace_period = '3m'
    before.services.sandbox.environment!.SLEEP_PRUNE = 'on'
    expect(yaml.load(out)).toEqual(before)
  })
  it('adds an environment where there is none', () => {
    const out = withSleepPrune(yaml.dump({ services: { sandbox: { image: sysbox } } }), 'off')
    expect(sandboxOf(out)).toMatchObject({ stop_grace_period: '3m', environment: { SLEEP_PRUNE: 'off' } })
  })
  it('raises a shorter grace period to its runtime (qemu: 4m)', () => {
    expect(sandboxOf(withSleepPrune(composeWith(qemu, { stop_grace_period: '3m' }), 'on')).stop_grace_period).toBe('4m')
    expect(sandboxOf(withSleepPrune(composeWith(sysbox, { stop_grace_period: '2m' }), 'on')).stop_grace_period).toBe('3m')
  })
  it('keeps a longer one', () => {
    expect(sandboxOf(withSleepPrune(composeWith(sysbox, { stop_grace_period: '5m' }), 'on')).stop_grace_period).toBe('5m')
    expect(sandboxOf(withSleepPrune(composeWith(qemu, { stop_grace_period: '4m' }), 'on')).stop_grace_period).toBe('4m')
  })
  it('replaces one it cannot read', () => {
    expect(sandboxOf(withSleepPrune(composeWith(sysbox, { stop_grace_period: 'soon' }), 'on')).stop_grace_period).toBe('3m')
  })
  it('sets SLEEP_PRUNE to the setting, over what it was', () => {
    const off = composeWith(sysbox, { environment: { SLEEP_PRUNE: 'off' }, stop_grace_period: '2m' })
    expect(sandboxOf(withSleepPrune(off, 'on')).environment!.SLEEP_PRUNE).toBe('on')
    expect(sandboxOf(withSleepPrune(composeWith(sysbox), 'off')).environment!.SLEEP_PRUNE).toBe('off')
  })
  it('twice is the same; and the text is returned as it was when both are right', () => {
    const once = withSleepPrune(composeWith(sysbox), 'on')
    expect(withSleepPrune(once, 'on')).toBe(once)
  })
  it('leaves the grace period of an image of another kind, and a compose with no sandbox, alone', () => {
    const other = sandboxOf(withSleepPrune(composeWith('example.com/mine:1.0.0'), 'on'))
    expect(other.stop_grace_period).toBeUndefined()
    expect(other.environment!.SLEEP_PRUNE).toBe('on')
    const none = yaml.dump({ services: { web: { image: 'x' } } })
    expect(withSleepPrune(none, 'on')).toBe(none)
  })
  it('edits a list-style environment', () => {
    const out = sandboxOf(withSleepPrune(composeWith(sysbox, { environment: ['A=1', 'SLEEP_PRUNE=off'] as unknown as Record<string, string> }), 'on'))
    expect(out.environment).toEqual(['A=1', 'SLEEP_PRUNE=on'])
  })
})

describe('withLogRotation', () => {
  it('adds rotation and keeps everything else', () => {
    const out = JSON.parse(withLogRotation(JSON.stringify({ tls: true, 'insecure-registries': ['a'] }))!)
    expect(out).toEqual({ tls: true, 'insecure-registries': ['a'], ...DOCKER_LOGS })
  })
  it('never overrides log settings of its own, nor touches a broken file', () => {
    expect(withLogRotation(JSON.stringify({ 'log-driver': 'local' }))).toBeNull()
    expect(withLogRotation('{ not json')).toBeNull()
  })
})

describe('migrateSandboxImage', () => {
  beforeEach(() => { vi.mocked(composeUp).mockClear(); vi.mocked(composeCreate).mockClear(); vi.mocked(announceStarted).mockClear(); sysbox = [0, 7, 1]; kata = [4, 3, 1] })
  const usersDir = (names: string[], image = 'ghcr.io/csakaszamok/foxglove:0.11.0-sysbox') => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-img-'))
    for (const n of names) {
      fs.mkdirSync(`${dir}/${n}`)
      fs.writeFileSync(`${dir}/${n}/docker-compose.yml`, compose(image))
      fs.writeFileSync(`${dir}/${n}/daemon.json`, JSON.stringify({ tls: true }))
    }
    return dir
  }

  it.each([[[0, 6, 7]], [null]])('sysbox %j: -sysbox sandboxes keep their image, their logs are rotated from the next recreate', async version => {
    sysbox = version
    const dir = usersDir(['p9m-old'])
    const before = fs.readFileSync(`${dir}/p9m-old/docker-compose.yml`, 'utf8')
    expect(await migrateSandboxImage(dir, images)).toEqual([])
    expect(fs.readFileSync(`${dir}/p9m-old/docker-compose.yml`, 'utf8')).toBe(before)
    expect(composeUp).not.toHaveBeenCalled()
    expect(JSON.parse(fs.readFileSync(`${dir}/p9m-old/daemon.json`, 'utf8'))['log-opts']).toEqual(DOCKER_LOGS['log-opts'])
  })
  it.each([[[4, 2, 0]], [null]])('kata %j: -kata sandboxes keep their image while -dind ones move', async version => {
    kata = version
    vi.mocked(getSandboxState).mockResolvedValue(state('running'))
    const dir = usersDir(['p9m-k'], 'ghcr.io/csakaszamok/foxglove:0.11.0-kata')
    fs.mkdirSync(`${dir}/p9m-d`); fs.writeFileSync(`${dir}/p9m-d/docker-compose.yml`, compose('ghcr.io/csakaszamok/foxglove:0.11.0-dind'))
    expect(await migrateSandboxImage(dir, images)).toEqual(['p9m-d'])
    expect(imageOf(fs.readFileSync(`${dir}/p9m-k/docker-compose.yml`, 'utf8'))).toBe('ghcr.io/csakaszamok/foxglove:0.11.0-kata')
    expect(imageOf(fs.readFileSync(`${dir}/p9m-d/docker-compose.yml`, 'utf8'))).toBe(images.dind)
  })
  it('kata 4.3.1 moves a -kata sandbox to the new image', async () => {
    vi.mocked(getSandboxState).mockResolvedValue(state('running'))
    const dir = usersDir(['p9m-k'], 'ghcr.io/csakaszamok/foxglove:0.11.0-kata')
    expect(await migrateSandboxImage(dir, images)).toEqual(['p9m-k'])
    expect(imageOf(fs.readFileSync(`${dir}/p9m-k/docker-compose.yml`, 'utf8'))).toBe(images.kata)
  })
  it('the shipped runtimes: a sandbox on an older image moves to 0.16.0, once, whatever its runtime; a held one waits', async () => {
    vi.mocked(getSandboxState).mockResolvedValue(state('running'))
    vi.stubEnv('RUNTIMES_DIR', 'runtimes')
    const shipped = runtimeImages()
    vi.unstubAllEnvs()
    const at = (kind: string, version = '0.15.0') => `ghcr.io/csakaszamok/foxglove:${version}-${kind}`
    const dir = usersDir(['p9m-held'], at('qemu', '0.15.1'))
    const kinds = ['sysbox', 'sysbox-vm', 'kata', 'qemu']
    for (const [name, image] of [['p9m-older', at('qemu', '0.14.2')], ['p9m-qemu1', at('qemu', '0.15.1')], ...kinds.map(k => [`p9m-${k}`, at(k)])]) {
      fs.mkdirSync(`${dir}/${name}`); fs.writeFileSync(`${dir}/${name}/docker-compose.yml`, compose(image))
    }
    fs.writeFileSync(`${dir}/p9m-held/hold.json`, JSON.stringify({ reason: 'backup', since: '2026-12-22T10:00:00.000Z', wasRunning: true }))
    const imageNow = (n: string) => imageOf(fs.readFileSync(`${dir}/${n}/docker-compose.yml`, 'utf8'))
    expect((await migrateSandboxImage(dir, shipped)).sort()).toEqual(['p9m-older', 'p9m-qemu1', ...kinds.map(k => `p9m-${k}`)].sort())
    expect(['p9m-older', 'p9m-qemu1', 'p9m-held'].map(imageNow)).toEqual([at('qemu', '0.16.0'), at('qemu', '0.16.0'), at('qemu', '0.15.1')])
    for (const k of kinds) expect(imageNow(`p9m-${k}`)).toBe(at(k, '0.16.0'))
    expect(await migrateSandboxImage(dir, shipped)).toEqual([])
  })
  it('an old sysbox does not hold back -dind sandboxes', async () => {
    sysbox = [0, 6, 7]
    vi.mocked(getSandboxState).mockResolvedValue(state('running'))
    const dir = usersDir(['p9m-dev'], 'ghcr.io/csakaszamok/foxglove:0.11.0-dind')
    expect(await migrateSandboxImage(dir, images)).toEqual(['p9m-dev'])
    expect(imageOf(fs.readFileSync(`${dir}/p9m-dev/docker-compose.yml`, 'utf8'))).toBe(images.dind)
  })
  it('recreates a running sandbox, leaves an asleep one stopped, only rewrites a deep-sleeping one; with log rotation', async () => {
    const dir = usersDir(['p9m-run', 'p9m-zzz', 'p9m-deep'])
    vi.mocked(getSandboxState).mockImplementation(async (n: string) => n === 'p9m-run' ? state('running') : n === 'p9m-zzz' ? state('exited') : null)
    expect((await migrateSandboxImage(dir, images)).sort()).toEqual(['p9m-deep', 'p9m-run', 'p9m-zzz'])
    expect(vi.mocked(composeUp).mock.calls.map(c => path.basename(path.dirname(c[0])))).toEqual(['p9m-run'])
    expect(vi.mocked(composeCreate).mock.calls.map(c => path.basename(path.dirname(c[0])))).toEqual(['p9m-zzz'])
    // The running one's container is new: a new run, announced, so the web opens a Sablier session for its whole group
    // (else Sablier stops its frps and socat when their old session runs out and leaves it running without a router)
    expect(vi.mocked(announceStarted).mock.calls.map(c => c[0])).toEqual(['p9m-run'])
    for (const n of ['p9m-run', 'p9m-zzz', 'p9m-deep']) {
      expect(imageOf(fs.readFileSync(`${dir}/${n}/docker-compose.yml`, 'utf8'))).toBe(images.sysbox)
      expect(JSON.parse(fs.readFileSync(`${dir}/${n}/daemon.json`, 'utf8'))['log-opts']).toEqual(DOCKER_LOGS['log-opts'])
    }
    // Once done, nothing more
    expect(await migrateSandboxImage(dir, images)).toEqual([])
  })

  it('a 0.13.0 sandbox gets the image, the grace period and SLEEP_PRUNE in one write; a stopped one is recreated, not started', async () => {
    const dir = usersDir(['p9m-s'], 'ghcr.io/csakaszamok/foxglove:0.13.0-sysbox')
    vi.mocked(getSandboxState).mockResolvedValue(state('exited'))
    const spy = vi.spyOn(fs, 'writeFileSync')
    spy.mockClear()
    try {
      expect(await migrateSandboxImage(dir, { ...images, sysbox: 'ghcr.io/csakaszamok/foxglove:0.13.2-sysbox' })).toEqual(['p9m-s'])
      const composeWrites = spy.mock.calls.filter(c => String(c[0]).endsWith('docker-compose.yml'))
      expect(composeWrites).toHaveLength(1)
    } finally { spy.mockRestore() }
    const sb = sandboxOf(fs.readFileSync(`${dir}/p9m-s/docker-compose.yml`, 'utf8'))
    expect(sb).toMatchObject({ image: 'ghcr.io/csakaszamok/foxglove:0.13.2-sysbox', stop_grace_period: '3m', environment: { SLEEP_PRUNE: 'on' } })
    expect(composeCreate).toHaveBeenCalledTimes(1)
    expect(composeUp).not.toHaveBeenCalled()
  })
  it('SLEEP_PRUNE=off in Purgatorium is written as off', async () => {
    const saved = process.env.SLEEP_PRUNE
    process.env.SLEEP_PRUNE = 'off'
    try {
      const dir = usersDir(['p9m-o'])
      vi.mocked(getSandboxState).mockResolvedValue(state('running'))
      expect(await migrateSandboxImage(dir, images)).toEqual(['p9m-o'])
      expect(sandboxOf(fs.readFileSync(`${dir}/p9m-o/docker-compose.yml`, 'utf8')).environment!.SLEEP_PRUNE).toBe('off')
    } finally { if (saved === undefined) delete process.env.SLEEP_PRUNE; else process.env.SLEEP_PRUNE = saved }
  })
  it('a sandbox already on the current image is not touched for the grace period', async () => {
    const dir = usersDir(['p9m-c'], images.sysbox)
    vi.mocked(getSandboxState).mockResolvedValue(state('running'))
    const before = fs.readFileSync(`${dir}/p9m-c/docker-compose.yml`, 'utf8')
    expect(await migrateSandboxImage(dir, images)).toEqual([])
    expect(fs.readFileSync(`${dir}/p9m-c/docker-compose.yml`, 'utf8')).toBe(before)
  })

  it('puts both files back when recreating fails, to try again on the next start', async () => {
    const dir = usersDir(['p9m-a'])
    const before = fs.readFileSync(`${dir}/p9m-a/docker-compose.yml`, 'utf8')
    vi.mocked(getSandboxState).mockResolvedValue(state('running'))
    vi.mocked(composeUp).mockRejectedValueOnce(new Error('boom'))
    expect(await migrateSandboxImage(dir, images)).toEqual([])
    expect(fs.readFileSync(`${dir}/p9m-a/docker-compose.yml`, 'utf8')).toBe(before)
    expect(JSON.parse(fs.readFileSync(`${dir}/p9m-a/daemon.json`, 'utf8'))).toEqual({ tls: true })
  })

  it('on a current image, writes log rotation without restarting the sandbox', async () => {
    const dir = usersDir(['p9m-new'], images.sysbox)
    vi.mocked(getSandboxState).mockResolvedValue(state('running'))
    expect(await migrateSandboxImage(dir, images)).toEqual([])
    expect(composeUp).not.toHaveBeenCalled()
    expect(JSON.parse(fs.readFileSync(`${dir}/p9m-new/daemon.json`, 'utf8'))['log-driver']).toBe('json-file')
  })
})

describe('reconcileSleepPrune', () => {
  beforeEach(() => { vi.mocked(composeUp).mockClear(); vi.mocked(composeCreate).mockClear(); vi.mocked(keepLastPrune).mockClear(); vi.mocked(getSandboxState).mockReset() })
  const current = 'ghcr.io/csakaszamok/foxglove:0.12.0-sysbox'
  const sandboxes = (files: Record<string, string>) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-sp-'))
    for (const [n, text] of Object.entries(files)) { fs.mkdirSync(`${dir}/${n}`); fs.writeFileSync(`${dir}/${n}/docker-compose.yml`, text) }
    return dir
  }
  const on = composeWith(current, { stop_grace_period: '2m', environment: { FRP_TOKEN: 't', SLEEP_PRUNE: 'on' } })
  const settingOf = (dir: string, n: string) => sandboxOf(fs.readFileSync(`${dir}/${n}/docker-compose.yml`, 'utf8')).environment!.SLEEP_PRUNE

  it('an asleep sandbox: the file gets the setting and the container is recreated, not started', async () => {
    const dir = sandboxes({ 'p9m-zzz': on })
    vi.mocked(getSandboxState).mockResolvedValue(state('exited'))
    expect(await reconcileSleepPrune(dir, 'off')).toEqual(['p9m-zzz'])
    expect(settingOf(dir, 'p9m-zzz')).toBe('off')
    expect(composeCreate).toHaveBeenCalledTimes(1)
    expect(composeUp).not.toHaveBeenCalled()
    // its last prune line is kept before the old container (and its log) goes
    expect(keepLastPrune).toHaveBeenCalledWith('p9m-zzz')
    expect(vi.mocked(keepLastPrune).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(composeCreate).mock.invocationCallOrder[0])
  })

  it('an asleep sandbox whose last start failed is not started either', async () => {
    const dir = sandboxes({ 'p9m-err': on })
    vi.mocked(getSandboxState).mockResolvedValue(state('exited', 'boom'))
    expect(await reconcileSleepPrune(dir, 'off')).toEqual(['p9m-err'])
    expect(composeCreate).toHaveBeenCalledTimes(1)
    expect(composeUp).not.toHaveBeenCalled()
  })

  it('a deep-sleeping sandbox (no containers) only gets the file', async () => {
    const dir = sandboxes({ 'p9m-deep': on })
    vi.mocked(getSandboxState).mockResolvedValue(null)
    expect(await reconcileSleepPrune(dir, 'off')).toEqual(['p9m-deep'])
    expect(settingOf(dir, 'p9m-deep')).toBe('off')
    expect(composeCreate).not.toHaveBeenCalled()
    expect(composeUp).not.toHaveBeenCalled()
  })

  it.each(['running', 'restarting', 'paused'])('a %s sandbox only gets the file (its container is made anew at its next wake)', async status => {
    const dir = sandboxes({ 'p9m-run': on })
    vi.mocked(getSandboxState).mockResolvedValue(state(status))
    expect(await reconcileSleepPrune(dir, 'off')).toEqual(['p9m-run'])
    expect(settingOf(dir, 'p9m-run')).toBe('off')
    expect(composeCreate).not.toHaveBeenCalled()
    expect(composeUp).not.toHaveBeenCalled()
  })

  it('a held sandbox is skipped: file and container as they were', async () => {
    const dir = sandboxes({ 'p9m-held': on })
    fs.writeFileSync(`${dir}/p9m-held/hold.json`, JSON.stringify({ reason: 'backup', since: '2026-12-10T00:00:00Z', wasRunning: false, wakeAfter: false }))
    vi.mocked(getSandboxState).mockResolvedValue(state('exited'))
    expect(await reconcileSleepPrune(dir, 'off')).toEqual([])
    expect(fs.readFileSync(`${dir}/p9m-held/docker-compose.yml`, 'utf8')).toBe(on)
    expect(composeCreate).not.toHaveBeenCalled()
  })

  it('leaves one already on the setting, and one without SLEEP_PRUNE (not migrated yet), untouched', async () => {
    const none = composeWith('ghcr.io/csakaszamok/foxglove:0.11.0-sysbox')
    const dir = sandboxes({ 'p9m-same': on })
    const none_ = sandboxes({ 'p9m-none': none })
    vi.mocked(getSandboxState).mockResolvedValue(state('exited'))
    expect(await reconcileSleepPrune(dir, 'on')).toEqual([])
    expect(await reconcileSleepPrune(none_, 'on')).toEqual([])
    expect(await reconcileSleepPrune(none_, 'off')).toEqual([])
    expect(fs.readFileSync(`${dir}/p9m-same/docker-compose.yml`, 'utf8')).toBe(on)
    expect(fs.readFileSync(`${none_}/p9m-none/docker-compose.yml`, 'utf8')).toBe(none)
    expect(composeCreate).not.toHaveBeenCalled()
  })

  it('puts the file back when the recreate fails, to try again on the next start', async () => {
    const dir = sandboxes({ 'p9m-a': on })
    vi.mocked(getSandboxState).mockResolvedValue(state('exited'))
    vi.mocked(composeCreate).mockRejectedValueOnce(new Error('boom'))
    vi.spyOn(console, 'error').mockImplementationOnce(() => {})
    expect(await reconcileSleepPrune(dir, 'off')).toEqual([])
    expect(fs.readFileSync(`${dir}/p9m-a/docker-compose.yml`, 'utf8')).toBe(on)
  })

  it('takes the setting from Purgatorium\'s SLEEP_PRUNE', async () => {
    const saved = process.env.SLEEP_PRUNE
    process.env.SLEEP_PRUNE = 'off'
    try {
      const dir = sandboxes({ 'p9m-o': on })
      vi.mocked(getSandboxState).mockResolvedValue(null)
      expect(await reconcileSleepPrune(dir)).toEqual(['p9m-o'])
      expect(settingOf(dir, 'p9m-o')).toBe('off')
    } finally { if (saved === undefined) delete process.env.SLEEP_PRUNE; else process.env.SLEEP_PRUNE = saved }
  })
})
