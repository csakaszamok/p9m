import { describe, it, expect, afterAll } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { checkCreate, checkVolumeCreate, mayCreateAs, Refused, RESTIC_IMAGE, volumeIsOurs, type Host } from '../../../services/dockerFilter/p9mRules'
import { BASE_USED_RULE, DATA_FOLDER_RULE, HOLDER_RULE, SYSTEM_NAME_RULE, SYSTEM_RULE } from '../../../services/dockerFilter/systemVolumes'
import { baseVolume, overlayOf, systemVolume } from '../../../services/dockerFilter/volumeNames'
import { CLONE_IMAGE } from '../../../services/dockerFilter/images'
import {
  baseCheckCommand, baseStreamCommand, BASE_STREAM_SCRIPT, BASE_UNPACK_SCRIPT, baseUnpackCommand, DROP_DEVICES, emptyScript, helperCommand, helperUser, SYSTEM_FOLDERS_SCRIPT, SYSTEM_MOVE_SCRIPT, systemFoldersCommand, systemMoveCommand, type HelperCommand,
} from '../../../services/helperCommands'
import { fakeHost, OWN_IMAGE, PROFILE, SANDBOX, SANDBOX_LABELS } from '../../helpers/filterHost'

const HELPER = 'ghcr.io/csakaszamok/alpine:3.22'
const PROJECT = 'com.docker.compose.project'
const KEY = `sha256.${'a'.repeat(64)}.165536.165536`
const BASE = baseVolume('p9m', KEY), SYSTEM = systemVolume(SANDBOX)
const OWN_LABELS = { [PROJECT]: SANDBOX, 'p9m.system': 'p9m' }
// A data folder on a disk of its own, not /var/lib/docker
const at = (name: string) => `/data/docker/volumes/${name}/_data`

type Found = NonNullable<Awaited<ReturnType<Host['volume']>>>
/** Docker with the sandbox's volume and a base; more: others, or other answers for these */
function hostWith(more: Record<string, Partial<Found> | null> = {}, over: Partial<Host> = {}): Host {
  const plain = (name: string, labels: Record<string, string>): Found => ({ labels, driver: 'local', options: null, mountpoint: at(name) })
  const all: Record<string, Found> = {
    [SYSTEM]: plain(SYSTEM, OWN_LABELS), [BASE]: plain(BASE, { 'p9m.base': 'p9m' }), [`${SANDBOX}_docker_data`]: plain(`${SANDBOX}_docker_data`, { [PROJECT]: SANDBOX }),
    'p9m-Y_system': plain('p9m-Y_system', { ...OWN_LABELS, [PROJECT]: 'p9m-Y' }),
  }
  return fakeHost({ volume: async name => (more[name] === null ? null : all[name] || more[name] ? { ...(all[name] ?? plain(name, {})), ...more[name] } : null), ...over })
}
const host = hostWith()
async function refusal(run: Promise<unknown>): Promise<string> {
  try { await run } catch (err) { if (err instanceof Refused) return `${err.rule}: ${err.field}`; throw err }
  return 'passed'
}

describe('the overlay of a system folder', () => {
  const vol = (o: string, on = host, name = `${SANDBOX}_system_etc`) =>
    refusal(checkVolumeCreate({ Name: name, Driver: 'local', Labels: { [PROJECT]: SANDBOX }, DriverOpts: { type: 'overlay', device: 'overlay', o } }, on))
  const good = overlayOf(at(BASE), at(SYSTEM), 'etc')
  const NO = 'overlay: DriverOpts.o'

  it('where Docker says its two volumes are: passes', async () => {
    expect(good).toBe(`lowerdir=${at(BASE)}/etc,upperdir=${at(SYSTEM)}/etc/upper,workdir=${at(SYSTEM)}/etc/work`)
    expect(await vol(good)).toBe('passed')
  })
  it('any other text is refused', async () => {
    for (const o of [
      `${good},index=off`, good.replace('/etc,', '/etc:/etc,'), good.replace(`${at(BASE)}/etc`, '/'), good.replace(`${at(BASE)}/etc`, `${at(BASE)}/usr`), good.replace('/etc/upper', '/usr/upper'), good.replace('/etc/work', '/usr/work'),
      good.replace(`${at(SYSTEM)}/etc/upper`, `${at('p9m-Y_system')}/etc/upper`), good.replaceAll(at(SYSTEM), at('p9m-Y_system')), good.replaceAll(at(SYSTEM), '/etc'),
      // The usual data folder, while this Docker's is another
      good.replaceAll('/data/docker/', '/var/lib/docker/'), good.replace('/data/docker/volumes', '/data/docker/../docker/volumes'),
      good.replace(at(BASE), at('p9m_base_latest')), good.replace(at(BASE), at(SYSTEM)), good.replace(at(BASE), at(baseVolume('other', KEY))), good.replace(',workdir', ',workdir=/x,workdir'),
    ]) expect(await vol(o), o).toBe(NO)
    expect(await vol(good, host, `${SANDBOX}_system_usr`)).toBe(NO)
    expect(await vol(good, host, SYSTEM)).toBe(`${SYSTEM_NAME_RULE}: Name`)
  })
  it('a volume that is not there, is not what its name says, or is somewhere else once mounted', async () => {
    for (const name of [BASE, SYSTEM]) {
      const odds: (Partial<Found> | null)[] = [null, { labels: {} }, { labels: { [PROJECT]: 'nextcloud', 'p9m.system': 'p9m', 'p9m.base': 'p9m' } }, { labels: { [PROJECT]: SANDBOX } }, { labels: { 'p9m.system': 'p9m' } }, { driver: 'nfs' }, { options: { type: 'none', o: 'bind', device: '/' } }, { mountpoint: '/' }, { mountpoint: undefined }, { mountpoint: `${at(name)}/../x` }]
      for (const odd of odds) {
        expect(await vol(good, hostWith({ [name]: odd })), `${name} ${JSON.stringify(odd)}`).toBe(NO)
      }
    }
    expect(await vol(good, hostWith({ [BASE]: { labels: { 'p9m.base': 'other' } } }))).toBe(NO)
    expect(await vol(good, hostWith({ [BASE]: { labels: { 'p9m.base': 'p9m', [PROJECT]: SANDBOX } } }))).toBe(NO)
  })
  it('a data folder whose path an overlay cannot have: said', async () => {
    for (const c of [',', ':', '=', '\\']) {
      const odd = (name: string) => `/da${c}ta/volumes/${name}/_data`
      const said = await vol(overlayOf(odd(BASE), odd(SYSTEM), 'etc'), hostWith({ [BASE]: { mountpoint: odd(BASE) }, [SYSTEM]: { mountpoint: odd(SYSTEM) } }))
      expect(said === `${DATA_FOLDER_RULE}: DriverOpts.o` || said === NO, `${c} ${said}`).toBe(true)
    }
  })
  it('looked at again when a sandbox is made on it', async () => {
    const overlay = { [`${SANDBOX}_system_etc`]: { labels: { [PROJECT]: SANDBOX }, options: { type: 'overlay', device: 'overlay', o: good } } }
    const body = { Image: 'ghcr.io/csakaszamok/foxglove:0.13.3-sysbox', Labels: SANDBOX_LABELS, HostConfig: { Runtime: 'sysbox-runc', Mounts: [{ Type: 'volume', Source: `${SANDBOX}_system_etc`, Target: '/etc', VolumeOptions: { NoCopy: true } }] } }
    expect(await refusal(checkCreate(body, hostWith(overlay)))).toBe('passed')
    expect(await refusal(checkCreate(body, hostWith({ ...overlay, [BASE]: { mountpoint: '/elsewhere/_data' } })))).toContain('overlay: HostConfig.Mounts[0]')
  })
})

describe('the volumes themselves', () => {
  const make = (Name: string, Labels: Record<string, string>, more: object = {}) => refusal(checkVolumeCreate({ Name, Labels, Driver: 'local', ...more }, host))
  it('a base: its name and its one label, no options; the sandbox\'s own as any of its volumes', async () => {
    expect(await make(BASE, { 'p9m.base': 'p9m' })).toBe('passed')
    expect(await make(SYSTEM, OWN_LABELS)).toBe('passed')
    expect(await make(SYSTEM, { ...OWN_LABELS, 'com.docker.compose.volume': 'system' })).toBe('passed')
    expect(await make(SYSTEM, OWN_LABELS, { DriverOpts: { type: 'none', o: 'bind', device: '/' } })).toBe('overlay: DriverOpts')
    for (const name of [`${SANDBOX}_docker_data`, `${SANDBOX}_system_etc`, `${SANDBOX}_x_system`]) expect(await make(name, OWN_LABELS), name).toBe('whose: Name')
    expect(await make(SYSTEM, { ...OWN_LABELS, 'p9m.system': 'other' })).toBe('whose: Labels')
    expect(await make(BASE, { 'p9m.base': 'p9m' }, { DriverOpts: { type: 'none', o: 'bind', device: '/' } })).toBe('overlay: DriverOpts')
    for (const name of ['p9m_base_x', 'p9m_registry_data', baseVolume('other', KEY), `${BASE}x`]) expect(await make(name, { 'p9m.base': 'p9m' }), name).toBe('whose: Name')
    const odd: Record<string, string>[] = [{ 'p9m.base': 'other' }, { 'p9m.base': 'p9m', [PROJECT]: SANDBOX }, { 'p9m.base': 'p9m', x: 'y' }]
    for (const labels of odd) expect(await make(BASE, labels)).toBe('whose: Labels')
  })
  it('its name is only ever its own: without the label it is neither made nor mounted, whoever has it', async () => {
    const NAMES = [SYSTEM, `${SANDBOX}_x_system`, BASE, baseVolume('p9m-old', KEY)]
    const image = 'ghcr.io/csakaszamok/foxglove:0.13.3-sysbox'
    for (const name of NAMES) {
      const theirs = hostWith({ [name]: { labels: { [PROJECT]: SANDBOX } } })
      for (const hc of [{ Mounts: [{ Type: 'volume', Source: name, Target: '/data' }] }, { Binds: [`${name}:/data`] }]) {
        expect(await refusal(checkCreate({ Image: image, Labels: SANDBOX_LABELS, HostConfig: { Runtime: 'sysbox-runc', ...hc } }, theirs)), name).toContain(SYSTEM_RULE)
        expect(await refusal(checkCreate({ Image: HELPER, Labels: { 'p9m.helper': 'export' }, Cmd: helperCommand('export').cmd, HostConfig: { NetworkMode: 'none', ...hc } }, theirs)), name).toContain(SYSTEM_RULE)
      }
    }
    for (const name of [SYSTEM, `${SANDBOX}_x_system`]) for (const more of [{}, { DriverOpts: { type: 'none', o: 'bind', device: '/' } }]) expect(await make(name, { [PROJECT]: SANDBOX }, more), name).toBe(`${SYSTEM_NAME_RULE}: Name`)
    // Of a Purgatorium that had another name: a container made then may still wait on it
    expect(await make(`${SANDBOX}_base_${KEY}`, { [PROJECT]: SANDBOX })).toBe('whose: Name')
  })
  it('swapped while a container on its overlay waits for its start: what a helper may write in is never the overlay\'s folder', async () => {
    const docker = new Map<string, Found>()
    const live = fakeHost({ volume: async name => docker.get(name) ?? null })
    const create = async (Name: string, Labels: Record<string, string>, DriverOpts?: Record<string, string>) => {
      const said = await refusal(checkVolumeCreate({ Name, Labels, Driver: 'local', DriverOpts }, live))
      if (said === 'passed') docker.set(Name, { labels: Labels, driver: 'local', options: DriverOpts ?? null, mountpoint: at(Name) })
      return said
    }
    const helper = (Source: string) => refusal(checkCreate({ Image: HELPER, Labels: { 'p9m.helper': 'export' }, Cmd: helperCommand('export').cmd, HostConfig: { NetworkMode: 'none', Mounts: [mount(Source, '/data')] } }, live))
    const overlay = `${SANDBOX}_system_etc`
    expect(await create(BASE, { 'p9m.base': 'p9m' })).toBe('passed')
    expect(await create(SYSTEM, OWN_LABELS)).toBe('passed')
    expect(await create(overlay, { [PROJECT]: SANDBOX }, { type: 'overlay', device: 'overlay', o: overlayOf(at(BASE), at(SYSTEM), 'etc') })).toBe('passed')
    expect(await helper(overlay)).toBe('passed')
    // Docker does not know that the overlay uses it
    docker.delete(SYSTEM)
    expect(await create(SYSTEM, { [PROJECT]: SANDBOX })).toBe(`${SYSTEM_NAME_RULE}: Name`)
    expect(await helper(SYSTEM)).toContain('volume')
    expect(await create(SYSTEM, OWN_LABELS)).toBe('passed')
    expect(await helper(SYSTEM)).toContain(SYSTEM_RULE)
  })
  it('swapped between the check and Docker\'s mount: refused, whatever it is at the check', async () => {
    for (const labels of [{ [PROJECT]: SANDBOX }, {}] as Record<string, string>[]) {
      const body = { Image: RESTIC_IMAGE, Labels: { 'p9m.helper': 'restic' }, Cmd: ['snapshots', '--json'], HostConfig: { Mounts: [mount(SYSTEM, '/data/system')] } }
      expect(await refusal(checkCreate(body, hostWith({ [SYSTEM]: { labels } })))).toContain(SYSTEM_RULE)
    }
  })
  it('a sandbox gets no volume with a base\'s name: its label would make the base unusable', async () => {
    expect(await make(BASE, { [PROJECT]: SANDBOX })).not.toBe('passed')
  })
  it('a base is looked at and removed; one another project has by that name is not', async () => {
    expect(await volumeIsOurs(BASE, { 'p9m.base': 'p9m' }, host)).toBe(true)
    expect(await volumeIsOurs(BASE, { 'p9m.base': 'other' }, host)).toBe(false)
    expect(await volumeIsOurs(BASE, { 'p9m.base': 'p9m', [PROJECT]: 'nextcloud' }, host)).toBe(false)
    expect(await volumeIsOurs(BASE, {}, host)).toBe(false)
  })
})

const mount = (Source: string, Target: string, more: { ro?: boolean; sub?: string; nocopy?: boolean } = {}) =>
  ({ Type: 'volume', Source, Target, ...(more.ro ? { ReadOnly: true } : {}), VolumeOptions: { ...(more.nocopy === false ? {} : { NoCopy: true }), ...(more.sub === undefined ? {} : { Subpath: more.sub }) } })

describe('who mounts them', () => {
  const REF = `ghcr.io/csakaszamok/foxglove@sha256:${'a'.repeat(64)}`
  const COMMANDS: Record<string, { image: string; c: HelperCommand }> = {
    'system-folders': { image: HELPER, c: systemFoldersCommand(1, 1, ['etc']) }, 'base-unpack': { image: CLONE_IMAGE, c: baseUnpackCommand(1, 1, REF, ['etc']) },
    'system-base': { image: REF, c: baseStreamCommand(1, 1, ['etc']) }, restic: { image: RESTIC_IMAGE, c: { entrypoint: null, cmd: ['snapshots', '--json'] } },
    'disk-usage': { image: OWN_IMAGE, c: helperCommand('disk-usage') }, export: { image: HELPER, c: helperCommand('export') },
  }
  const run = (kind: string, hc: Record<string, unknown>, on = host) =>
    refusal(checkCreate({ Image: COMMANDS[kind].image, Labels: { 'p9m.helper': kind }, Entrypoint: COMMANDS[kind].c.entrypoint, Cmd: COMMANDS[kind].c.cmd, User: helperUser(kind), HostConfig: { NetworkMode: 'none', ...hc } }, on))
  const NO = `${SYSTEM_RULE}: HostConfig.Mounts[0]`

  it('each helper its own, at its place', async () => {
    expect(await run('system-folders', { Mounts: [mount(SYSTEM, '/s')] })).toBe('passed')
    expect(await run('base-unpack', { Mounts: [mount(BASE, '/b')] })).toBe('passed')
    expect(await run('system-base', {})).toBe('passed')
    for (const ro of [true, false]) expect(await run('restic', { Mounts: [mount(SYSTEM, '/data/system_etc', { sub: 'etc/upper', ro })] })).toBe('passed')
    expect(await run('disk-usage', { Mounts: [mount(SYSTEM, `/d/${SYSTEM}`, { ro: true })] })).toBe('passed')
    expect(await run('disk-usage', { Mounts: [mount(SYSTEM, `/d/${SANDBOX}_system_etc`, { ro: true, sub: 'etc/upper' })] })).toBe('passed')
  })
  it('nothing else of them', async () => {
    for (const [kind, m] of [
      ['system-folders', mount(BASE, '/s')], ['system-folders', mount(SYSTEM, '/s', { ro: true })], ['system-folders', mount(SYSTEM, '/s', { sub: 'etc/upper' })], ['system-folders', mount(SYSTEM, '/s', { nocopy: false })],
      ['system-folders', mount(`${SANDBOX}_docker_data`, '/s')], ['system-folders', mount('p9m-Y_system', '/s')], ['base-unpack', mount(SYSTEM, '/b')], ['base-unpack', mount(BASE, '/b', { sub: 'etc' })],
      ['restic', mount(SYSTEM, '/data/system_etc')], ['restic', mount(SYSTEM, '/data/system_usr', { sub: 'etc/upper' })], ['restic', mount(BASE, '/data/system_etc', { sub: 'etc/upper' })],
      ...['etc', 'etc/work', 'etc/upper/..', '../upper', '/etc/upper', 'Etc/upper', 'etc/upper/ssh', '', '.'].map(sub => ['restic', mount(SYSTEM, '/data/system_etc', { sub })] as const),
      ['disk-usage', mount(SYSTEM, `/d/${SYSTEM}`)], ['disk-usage', mount(BASE, `/d/${BASE.slice(0, 20)}`, { ro: true })], ['export', mount(SYSTEM, '/data', { ro: true })],
    ] as const) expect(await run(kind, { Mounts: [m] }), `${kind} ${JSON.stringify(m)}`).toBe(NO)
    for (const kind of ['system-folders', 'base-unpack']) {
      expect(await run(kind, { Mounts: [{ Type: 'bind', Source: '/etc', Target: kind === 'base-unpack' ? '/b' : '/s' }] })).toBe(NO)
      expect(await run(kind, { Binds: [`${kind === 'base-unpack' ? BASE : SYSTEM}:${kind === 'base-unpack' ? '/b' : '/s'}`] })).toBe(`${SYSTEM_RULE}: HostConfig.Binds[0]`)
    }
    expect(await run('disk-usage', { Binds: [`${SYSTEM}:/d/${SYSTEM}:ro`] })).toBe(`${SYSTEM_RULE}: HostConfig.Binds[0]`)
    // One with options is another folder of the host
    expect(await run('base-unpack', { Mounts: [mount(BASE, '/b')] }, hostWith({ [BASE]: { options: { type: 'none', o: 'bind', device: '/' } } }))).toBe(NO)
  })
  it('the move of an older sandbox: its own folder, only read, and its own volume; both, and nothing else', async () => {
    const OLD = mount('p9m_sandboxes', '/from', { ro: true, sub: `admin/${SANDBOX}/system` }), S = mount(SYSTEM, '/s')
    const go = async (...Mounts: unknown[]) => (await refusal(checkCreate({ Image: CLONE_IMAGE, Labels: { 'p9m.helper': 'system-move' }, Cmd: systemMoveCommand(['etc']).cmd, HostConfig: { NetworkMode: 'none', CapAdd: ['SYS_ADMIN'], SecurityOpt: [`seccomp=${PROFILE}`], Mounts } }, host)))
    expect(await go(OLD, S)).toBe('passed')
    for (const m of [[OLD], [S], [], [OLD, S, mount(`${SANDBOX}_docker_data`, '/x')], [OLD, mount('p9m-Y_system', '/s')], [OLD, mount(BASE, '/s')], [OLD, { ...S, ReadOnly: true }], [OLD, mount(SYSTEM, '/s', { sub: 'etc' })],
      [{ ...OLD, ReadOnly: false }, S], [mount('p9m_sandboxes', '/from', { ro: true, sub: 'admin/p9m-Y/system' }), S],
      ...[`admin/${SANDBOX}`, `admin/${SANDBOX}/system/etc`, `admin/${SANDBOX}/inner`, `admin/../admin/${SANDBOX}/system`, undefined].map(sub => [mount('p9m_sandboxes', '/from', { ro: true, sub }), S]),
      [mount('p9m_sandboxes', '/from', { ro: true, sub: `admin/${SANDBOX}/system`, nocopy: false }), S], [{ Type: 'bind', Source: `/srv/p9m/opt/sandboxes/admin/${SANDBOX}/system`, Target: '/from', ReadOnly: true }, S],
    ]) expect(await go(...m), JSON.stringify(m)).not.toBe('passed')
  })
  it('a base that an overlay names is only read', async () => {
    const asked: string[] = []
    const used = hostWith({}, { overlayOn: async folder => { asked.push(folder); return true } })
    expect(await run('base-unpack', { Mounts: [mount(BASE, '/b')] }, used)).toBe(`${BASE_USED_RULE}: HostConfig.Mounts[0]`)
    expect(asked).toEqual([at(BASE)])
    COMMANDS['base-unpack'].c = baseCheckCommand()
    expect(await run('base-unpack', { Mounts: [mount(BASE, '/b', { ro: true })] }, used)).toBe('passed')
    COMMANDS['base-unpack'].c = baseUnpackCommand(1, 1, REF, ['etc'])
  })
  it('no network for those that work on an image\'s files', async () => {
    for (const kind of ['system-base', 'system-folders', 'base-unpack']) {
      const Mounts = kind === 'system-base' ? [] : [mount(kind === 'base-unpack' ? BASE : SYSTEM, kind === 'base-unpack' ? '/b' : '/s')]
      for (const NetworkMode of ['', 'bridge', 'default', `${SANDBOX}_default`]) expect(await run(kind, { Mounts, NetworkMode }), `${kind} ${NetworkMode}`).toMatch(/^(helper|network): HostConfig.NetworkMode$/)
    }
  })
  it('no container of a sandbox', async () => {
    const body = (hc: object) => ({ Image: 'ghcr.io/csakaszamok/foxglove:0.13.3-sysbox', Labels: SANDBOX_LABELS, HostConfig: { Runtime: 'sysbox-runc', ...hc } })
    for (const name of [SYSTEM, BASE]) for (const ro of [true, false]) {
      expect(await refusal(checkCreate(body({ Mounts: [mount(name, '/x', { ro })] }), host)), name).not.toBe('passed')
      expect(await refusal(checkCreate(body({ Mounts: [mount(name, '/x', { ro, sub: 'etc/upper' })] }), host)), name).not.toBe('passed')
      expect(await refusal(checkCreate(body({ Binds: [`${name}:/x${ro ? ':ro' : ''}`] }), host)), name).not.toBe('passed')
    }
  })
  it('restic\'s scripts and the move are not among them', async () => {
    expect([DROP_DEVICES, emptyScript('system_etc')].some(s => s.includes('/s/'))).toBe(false)
    expect(await refusal(checkCreate({ Image: HELPER, Labels: { 'p9m.helper': 'system-move' }, Cmd: ['true'], HostConfig: { NetworkMode: 'none' } }, host))).not.toBe('passed')
  })
})

describe('the holder', () => {
  const LABELS = { 'p9m.helper': 'holder', 'p9m.holds': SANDBOX }
  const mounts = [mount(SYSTEM, '/system', { ro: true }), mount(BASE, '/base', { ro: true })]
  // What `docker create` of the docker CLI 29.10.2 sent to a stand-in for Docker, for the arguments of systemBase.ts
  const cli = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'holder-create.json'), 'utf8')) as Record<string, unknown> & { HostConfig: object }
  const body = (hc: object = {}, more: object = {}) => ({ ...cli, HostConfig: { ...cli.HostConfig, ...hc }, ...more })
  const check = (b: unknown, on = host) => refusal(checkCreate(b as Record<string, unknown>, on))

  it('passes in its one shape, and as compose or an API client writes it', async () => {
    expect(cli).toMatchObject({ Image: OWN_IMAGE, Labels: LABELS, HostConfig: { Mounts: mounts } })
    expect(await check(body())).toBe('passed')
    expect(await check({ Image: OWN_IMAGE, Entrypoint: ['true'], Labels: LABELS, HostConfig: { NetworkMode: 'none', CapDrop: ['ALL'], Mounts: [...mounts].reverse() } })).toBe('passed')
  })
  it('anything else is refused', async () => {
    for (const [why, b] of Object.entries({
      'writable system': body({ Mounts: [mount(SYSTEM, '/system'), mounts[1]] }), 'writable base': body({ Mounts: [mounts[0], mount(BASE, '/base')] }), 'with copy': body({ Mounts: [mount(SYSTEM, '/system', { ro: true, nocopy: false }), mounts[1]] }),
      'another project\'s': body({ Mounts: [mount('p9m-Y_system', '/system', { ro: true }), mounts[1]] }), 'another volume': body({ Mounts: [mount(`${SANDBOX}_docker_data`, '/system', { ro: true }), mounts[1]] }),
      swapped: body({ Mounts: [mount(SYSTEM, '/base', { ro: true }), mount(BASE, '/system', { ro: true })] }), one: body({ Mounts: [mounts[0]] }), none: body({ Mounts: [] }), twice: body({ Mounts: [mounts[0], mounts[0]] }), three: body({ Mounts: [...mounts, mounts[1]] }),
      subpath: body({ Mounts: [mount(SYSTEM, '/system', { ro: true, sub: 'etc/upper' }), mounts[1]] }), bind: body({ Mounts: [{ Type: 'bind', Source: '/', Target: '/system', ReadOnly: true }, mounts[1]] }), binds: body({ Binds: ['/:/x'] }),
      network: body({ NetworkMode: 'bridge' }), 'no network named': body({ NetworkMode: '' }), 'host network': body({ NetworkMode: 'host' }), endpoint: body({}, { NetworkingConfig: { EndpointsConfig: { 'traefik-net': { Aliases: ['x'] } } } }),
      command: body({}, { Cmd: ['id'] }), entrypoint: body({}, { Entrypoint: ['sh', '-c', 'true'] }), 'no entrypoint': body({}, { Entrypoint: null }), environment: body({}, { Env: ['LD_PRELOAD=/system/x.so'] }), 'health check': body({}, { Healthcheck: { Test: ['CMD', 'id'] } }),
      'compose project': body({}, { Labels: { ...LABELS, [PROJECT]: SANDBOX } }), 'another label': body({}, { Labels: { ...LABELS, x: 'y' } }), 'no sandbox': body({}, { Labels: { ...LABELS, 'p9m.holds': 'nextcloud' } }), 'holds nothing': body({}, { Labels: { 'p9m.helper': 'holder' } }),
      capabilities: body({ CapDrop: null }), 'more capabilities': body({ CapAdd: ['SYS_ADMIN'] }), privileged: body({ Privileged: true }), restart: body({ RestartPolicy: { Name: 'always' } }), 'removed at its end': body({ AutoRemove: true }), devices: body({ Devices: [{ PathOnHost: '/dev/sda' }] }),
      'the host\'s processes': body({ PidMode: 'host' }), ports: body({ PortBindings: { '80/tcp': [{}] } }), user: body({}, { User: 'x' }), image: body({}, { Image: HELPER }),
    })) expect(await check(b), why).not.toBe('passed')
    expect(await check(body({ Mounts: [mount(SYSTEM, '/system'), mounts[1]] }))).toBe(`${HOLDER_RULE}: HostConfig.Mounts`)
    expect(await check(body(), hostWith({ [SYSTEM]: { options: { type: 'none', o: 'bind', device: '/' } } }))).toBe(`${HOLDER_RULE}: HostConfig.Mounts`)
    expect(await check(body(), hostWith({ [BASE]: null }))).toBe(`${HOLDER_RULE}: HostConfig.Mounts`)
  })
  it('under its sandbox\'s name only', () => {
    expect(mayCreateAs(LABELS, [`${SANDBOX}-holder`])).toBe(true)
    for (const names of [[], [SANDBOX], ['p9m-Y-holder'], [`${SANDBOX}-holder`, 'x']]) expect(mayCreateAs(LABELS, names), String(names)).toBe(false)
    expect(mayCreateAs({ 'p9m.helper': 'holder' }, ['undefined-holder'])).toBe(false)
  })
})

// The scripts as they are, with their folders below a temporary one. As the user of the tests and a shift of 0: CI is not root
describe.skipIf(process.platform !== 'linux')('the commands\' scripts', () => {
  // A container's own folders are an overlay, where no whiteout can be made
  const shm = '/dev/shm', tmp = fs.mkdtempSync(path.join(fs.existsSync(shm) ? shm : os.tmpdir(), 'p9m-system-'))
  afterAll(() => { spawnSync('chmod', ['-R', 'u+w', tmp]); fs.rmSync(tmp, { recursive: true, force: true }) })
  const [uid, gid] = [process.getuid!(), process.getgid!()].map(String)
  let n = 0
  const dir = () => { const d = path.join(tmp, String(n++)); fs.mkdirSync(d); return d }
  const sh = (script: string, args: string[], input?: Buffer) => { const r = spawnSync('sh', ['-c', script, 'sh', ...args], { input, maxBuffer: 1 << 26 }); return { status: r.status, out: r.stdout, err: String(r.stderr) } }

  function image(change: (root: string) => void = () => {}): string {
    const root = dir()
    for (const d of ['etc', 'usr/bin']) fs.mkdirSync(path.join(root, d), { recursive: true })
    fs.writeFileSync(path.join(root, 'etc/passwd'), 'root'); fs.writeFileSync(path.join(root, 'etc/hosts'), 'the image\'s'); fs.writeFileSync(path.join(root, 'usr/bin/tool'), 'x'.repeat(50_000), { mode: 0o755 })
    fs.symlinkSync('/', path.join(root, 'usr/abs'))
    change(root)
    return root
  }
  const stream = (root: string, dirs = ['etc', 'usr']) => { const t = dir(); return sh(BASE_STREAM_SCRIPT.replaceAll('/tmp', t).replace('cd /\n', `cd ${root}\n`), ['0', '0', ...dirs]) }
  const unpack = (tar: Buffer, b = dir(), dirs = ['etc', 'usr']) => ({ b, ...sh(BASE_UNPACK_SCRIPT.replace(/\/b(?=[/\s"]|$)/gm, b), [uid, gid, 'img@sha256:x', ...dirs], tar) })
  const isBase = (b: string) => fs.existsSync(path.join(b, 'complete'))
  /** Nothing of the stream is where an overlay looks */
  const noBase = (r: { b: string; status: number | null }, why: string) => {
    expect(r.status, why).not.toBe(0)
    expect(isBase(r.b), why).toBe(false)
    for (const d of ['etc', 'usr']) expect(fs.lstatSync(path.join(r.b, d), { throwIfNoEntry: false }), why).toBeUndefined()
  }
  const packed = (root: string, args: string[]) => spawnSync('tar', ['-C', root, '-P', '-cf', '-', ...args], { maxBuffer: 1 << 26 }).stdout

  it('a stream becomes a base: its folders, the three files Docker mounts over, the image\'s name, complete', () => {
    const s = stream(image())
    expect(s.err).toBe(''); expect(s.status).toBe(0)
    const r = unpack(s.out)
    expect(r.err).toBe(''); expect(r.status).toBe(0)
    expect(fs.readdirSync(r.b).sort()).toEqual(['complete', 'etc', 'image', 'usr'])
    expect(fs.readFileSync(path.join(r.b, 'image'), 'utf8')).toBe('img@sha256:x\n')
    expect(fs.readdirSync(path.join(r.b, 'etc')).sort()).toEqual(['hostname', 'hosts', 'passwd', 'resolv.conf'])
    expect(fs.readFileSync(path.join(r.b, 'etc/hosts'), 'utf8')).toBe('')
    expect(fs.statSync(path.join(r.b, 'usr/bin/tool')).mode & 0o777).toBe(0o755)
    expect(fs.readlinkSync(path.join(r.b, 'usr/abs'))).toBe('/')
    // Made: not written again
    const again = unpack(s.out, r.b)
    expect(again.status).not.toBe(0); expect(again.err).toContain('made already')
  })
  it('a folder that is a link, to / or another: no base', () => {
    for (const to of ['/', 'etc', '..']) noBase(unpack(stream(image(root => { fs.rmSync(path.join(root, 'usr'), { recursive: true }); fs.symlinkSync(to, path.join(root, 'usr')) })).out), to)
  })
  it('a name with ../, or one beside the folders: no base', () => {
    const root = image(r => { fs.writeFileSync(path.join(r, 'x'), 'x'); fs.writeFileSync(path.join(r, 'complete'), '') })
    const up = packed(root, ['--transform=s,^x$,../x,', 'etc', 'usr', 'x', 'complete'])
    expect(up.includes('../x')).toBe(true)
    const r = unpack(up)
    noBase(r, '../x')
    expect(fs.existsSync(path.join(r.b, 'x'))).toBe(false)
    noBase(unpack(packed(root, ['etc', 'usr', 'x', 'complete'])), 'x')
  })
  it('a way through a link of the stream does not leave its folder', () => {
    const root = image(r => { fs.symlinkSync('../..', path.join(r, 'usr/up')); fs.mkdirSync(path.join(r, 'usr/zz')); fs.symlinkSync('/', path.join(r, 'usr/zz/usr')); fs.writeFileSync(path.join(r, 'complete'), '') })
    const r = unpack(packed(root, ['--transform=s,^usr/zz/usr$,usr/up/usr,', 'usr/up', 'usr/zz/usr', 'etc', 'usr/bin', 'complete']))
    expect(fs.lstatSync(path.join(r.b, 'usr'), { throwIfNoEntry: false })?.isSymbolicLink() ?? false).toBe(false)
  })
  it('cut anywhere, or between two files: no base', () => {
    const { out } = stream(image())
    for (const at of [0, 100, 512, 20_000, Math.floor(out.length / 2 / 512) * 512]) noBase(unpack(out.subarray(0, at)), String(at))
    // Whole to tar, only without its last file
    noBase(unpack(packed(image(), ['etc', 'usr'])), 'no complete')
    noBase(unpack(packed(image(r => fs.symlinkSync('/etc/passwd', path.join(r, 'complete'))), ['etc', 'usr', 'complete'])), 'complete is a link')
    noBase(unpack(packed(image(r => fs.writeFileSync(path.join(r, 'complete'), '')), ['etc', 'complete'])), 'usr missing')
  })
  it('another one made it, or began to, during the stream: nothing of it is touched', () => {
    const { out } = stream(image())
    for (const meanwhile of [(b: string) => `: > ${b}/complete`, (b: string) => `mkdir ${b}/usr`]) {
      const b = dir()
      const r = sh(BASE_UNPACK_SCRIPT.replace(/\/b(?=[/\s"]|$)/gm, b).replace('tar --extract', `${meanwhile(b)}; tar --extract`), [uid, gid, 'img@sha256:x', 'etc', 'usr'], out)
      expect(r.status).not.toBe(0); expect(r.err).toMatch(/made already|there already/)
      expect(fs.existsSync(path.join(b, 'etc'))).toBe(false); expect(fs.existsSync(path.join(b, 'usr/bin'))).toBe(false)
    }
  })
  it('the stream fails when a folder of the image is missing', () => { expect(stream(image(), ['etc', 'opt']).status).not.toBe(0) })
  describe('the move of an older sandbox\'s folders', () => {
    const py = (code: string, ...args: string[]) => { const r = spawnSync('python3', ['-c', `import os,sys\n${code}`, ...args]); if (r.status) throw new Error(String(r.stderr)) }
    /** Its folder `system`: a file with two attributes, one with a hard link, one with holes, a link out, an odd name */
    function old(): string {
      const from = dir(), etc = path.join(from, 'etc/upper')
      for (const d of ['etc/upper/deep', 'etc/work', 'usr/upper']) fs.mkdirSync(path.join(from, d), { recursive: true })
      fs.writeFileSync(path.join(etc, 'mine'), 'mine', { mode: 0o4711 }); fs.chmodSync(path.join(etc, 'mine'), 0o4711)
      py('os.setxattr(sys.argv[1],"user.b",b"1\\n2=\\x00");os.setxattr(sys.argv[1],"user.a",b"2")', path.join(etc, 'mine'))
      fs.linkSync(path.join(etc, 'mine'), path.join(etc, 'deep/also mine')); fs.symlinkSync('/etc/passwd', path.join(etc, 'out')); fs.writeFileSync(path.join(etc, 'deep/új\nsor'), '')
      fs.closeSync(fs.openSync(path.join(etc, 'holes'), 'w')); fs.truncateSync(path.join(etc, 'holes'), 3_000_000); fs.chmodSync(etc, 0o711)
      return from
    }
    const move = (from: string, s = dir(), change = (script: string) => script, dirs = ['etc', 'usr']) => {
      const r = spawnSync('bash', ['-c', change(SYSTEM_MOVE_SCRIPT).replaceAll('/from', from).replace(/\/s(?=[/ )\n]|$)/g, s), 'bash', ...dirs])
      return { s, status: r.status, err: String(r.stderr) }
    }
    const node = (p: string, ...what: string[]) => spawnSync('mknod', [p, ...what]).status === 0
    const nodes = uid === '0' && node(path.join(tmp, 'probe'), 'c', '0', '0'), devices = nodes && node(path.join(tmp, 'disk'), 'b', '8', '0')
    const at = (s: string, p: string) => fs.statSync(path.join(s, p))
    it('all of it is there, compared, with an empty work folder; complete comes last', () => {
      const from = old(), r = move(from)
      expect(r).toMatchObject({ status: 0, err: '' })
      expect(fs.readdirSync(r.s).sort()).toEqual(['complete', 'etc', 'usr']); expect(fs.readdirSync(path.join(r.s, 'etc')).sort()).toEqual(['upper', 'work'])
      expect(at(r.s, 'etc/upper/mine').ino).toBe(at(r.s, 'etc/upper/deep/also mine').ino)
      expect([at(r.s, 'etc/upper/mine').mode & 0o7777, at(r.s, 'etc/upper').mode & 0o777, at(r.s, 'etc/work').mode & 0o777]).toEqual([0o4711, 0o711, 0o700])
      expect(fs.readlinkSync(path.join(r.s, 'etc/upper/out'))).toBe('/etc/passwd'); expect(at(r.s, 'etc/upper/holes')).toMatchObject({ size: 3_000_000, blocks: 0 })
      expect(fs.existsSync(path.join(from, 'etc/upper/mine'))).toBe(true)
      // What it left is never taken for the start of another
      expect(move(from, r.s)).toMatchObject({ status: 1, err: 'the volume is not empty\n' })
    })
    it('a copy that differs in anything is none: no overlay folder, no complete', () => {
      const spoiled: [string, string][] = [
        ['mode', 'chmod 711 "$f/mine"'], ['content', 'printf mINE > "$f/mine"'], ['a file missing', 'rm "$f/out"'], ['one more', ': > "$f/more"'], ['a hard link', 'cp -a "$f/mine" "$f/x"; mv "$f/x" "$f/mine"'],
        ['an attribute', 'python3 -c "import os,sys;os.removexattr(sys.argv[1],\'user.a\')" "$f/mine"'], ['its value', 'python3 -c "import os,sys;os.setxattr(sys.argv[1],\'user.a\',b\'3\')" "$f/mine"'],
        ['where a link leads', 'ln -sfn /etc/shadow "$f/out"'], ...(nodes ? [['owner', 'chown 7 "$f/out" -h'], ['a whiteout', 'rm -f "$f/gone"']] as [string, string][] : []),
      ]
      for (const [what, how] of spoiled) {
        const from = old()
        if (nodes) spawnSync('mknod', [path.join(from, 'etc/upper/gone'), 'c', '0', '0'])
        const r = move(from, dir(), s => s.replace('  before=', `  f="/s/.new/$d/upper"; if [ "$d" = etc ]; then ${how}; fi\n  before=`))
        expect(r.status, what).toBe(1); expect(r.err, what).toBe('the copy of /etc is not the same\n'); expect(fs.readdirSync(r.s), what).toEqual(['.new'])
      }
    }, 60_000)
    it('the order of the attributes, the times and a whiteout\'s other links are no difference', () => {
      const from = old(), gone = path.join(from, 'etc/upper/gone')
      if (nodes) { spawnSync('mknod', [gone, 'c', '0', '0']); fs.linkSync(gone, path.join(from, 'etc/work/one')) }
      const r = move(from, dir(), s => s.replace('  before=', `  f="/s/.new/$d/upper/mine"; if [ "$d" = etc ]; then python3 -c "import os,sys;f=sys.argv[1];v=os.getxattr(f,'user.b');os.removexattr(f,'user.b');os.setxattr(f,'user.b',v);os.utime(f,(1,1))" "$f"; fi\n  before=`))
      expect(r).toMatchObject({ status: 0, err: '' })
    })
    it('the end of tar\'s stream is read to its last byte: on a busy host tar was cut off there, and the move failed without a word', () => {
      // Records of 1 MB: far more behind the end than a pipe holds
      expect(move(old(), dir(), s => s.replace('--sort=name', '--sort=name --blocking-factor=2048'))).toMatchObject({ status: 0, err: '' })
    })
    it('a reading or a writing that fails, a folder missing or behind a link, a device: none', () => {
      expect(move(old(), dir(), s => s.replace('--acls upper | tar --extract', '--acls upper nothing | tar --extract')).status).not.toBe(0)
      expect(move(old(), dir(), s => s.replace('--acls upper | perl', '--acls upper nothing | perl')).status).not.toBe(0)
      expect(move(old(), dir(), s => s, ['etc', 'var'])).toMatchObject({ status: 1, err: '/var has no folder of changes\n' })
      const from = old(); fs.renameSync(path.join(from, 'usr'), path.join(from, 'x')); fs.symlinkSync('x', path.join(from, 'usr'))
      const r = move(from); expect(r.status).toBe(1); expect(fs.existsSync(path.join(r.s, 'complete'))).toBe(false)
      if (devices) { const f = old(); spawnSync('mknod', [path.join(f, 'etc/upper/disk'), 'b', '8', '0']); expect(move(f)).toMatchObject({ status: 1, err: '/etc holds a device\n' }) }
    })
  })
  it('a sandbox\'s folders: upper and work; what is there stays as it is', () => {
    const s = dir()
    const make = () => sh(SYSTEM_FOLDERS_SCRIPT.replace('cd /s', `cd ${s}`), [uid, gid, 'etc', 'usr'])
    expect(make()).toMatchObject({ status: 0, err: '' })
    expect(fs.readdirSync(path.join(s, 'etc')).sort()).toEqual(['upper', 'work'])
    const mode = (p: string) => fs.statSync(path.join(s, p)).mode & 0o777
    expect([mode('etc/upper'), mode('etc/work'), mode('usr/upper')]).toEqual([0o755, 0o700, 0o755])
    fs.writeFileSync(path.join(s, 'etc/upper/mine'), 'x'); fs.chmodSync(path.join(s, 'etc/upper'), 0o711)
    // Stopped half way at the second
    fs.renameSync(path.join(s, 'usr/upper'), path.join(s, 'usr/.upper')); fs.rmdirSync(path.join(s, 'usr/work'))
    expect(make().status).toBe(0)
    expect(fs.existsSync(path.join(s, 'etc/upper/mine'))).toBe(true)
    expect(mode('etc/upper')).toBe(0o711)
    expect(fs.readdirSync(path.join(s, 'usr')).sort()).toEqual(['upper', 'work'])
  })
})
