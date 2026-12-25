import { describe, it, expect } from 'vitest'
import yaml from 'js-yaml'
import { madeBefore, MoveError, needsMove, oldOverlays, withSubpaths, type Form } from '../../services/subpathForm'
import { runtimeImages } from '../../services/networkMigration'
import { readMounts } from '../../services/hostMounts'
import { hostRootVolume } from '../../services/dockerFilter/volumeNames'
import { withOldMounts } from '../helpers/composeBodies'
import { compose025, newCompose, OLD_RUNTIME_NAMES, VM_BASE } from '../helpers/sandboxCompose'

process.env.RUNTIMES_DIR = './runtimes'
const NAME = 'p9m-X', OWN = `admin/${NAME}`
const form = (over: Partial<Form> = {}): Form => ({ own: OWN, stack: 'p9m', roots: ['/srv/media'], images: {}, system: { system_base: `/var/lib/docker/volumes/p9m_base_${VM_BASE}/_data`, system_dir: `/var/lib/docker/volumes/${NAME}_system/_data` }, enforce: true, ...over })
// Writable is what a mount is that does not say
const load = (t: string | null) => yaml.load(t!.replace(/^ *read_only: false\n/gm, ''), { schema: yaml.CORE_SCHEMA }) as { services: Record<string, { image: string; volumes?: unknown[]; labels: Record<string, string> }>; volumes: Record<string, { name?: string; driver_opts?: { o: string } }> }

describe.each(OLD_RUNTIME_NAMES)('the 0.25.0 file of %s', rt => {
  const images = runtimeImages()
  it('becomes the file a new sandbox gets, behind its gateway or not; and nothing more is to be done', () => {
    for (const gateway of [true, false]) {
      const next = withSubpaths(compose025(rt, NAME, { gateway }), form({ images }))
      expect(load(next)).toEqual(load(newCompose(rt, NAME, { gateway })))
      expect(withSubpaths(next!, form())).toBeNull()
    }
  })
  it('the same from a folder that was moved, and put under another owner', () => {
    const old = compose025(rt, NAME, { gateway: true, sandboxes: '/old place/opt/sandboxes' })
    expect(load(withSubpaths(old, form({ images })))).toEqual(load(newCompose(rt, NAME, { gateway: true })))
    const bob = load(withSubpaths(old, form({ own: `bob/${NAME}` })))
    expect(JSON.stringify(bob)).not.toMatch(/admin\/|old place/)
  })
})

describe('withSubpaths', () => {
  it('a renamed stack, another owner, a moved install folder: a file of 0.26 too', () => {
    const now = newCompose('sysbox-vm', NAME, { gateway: true })
    expect(load(withSubpaths(now, form({ stack: 'copy' }))).volumes.p9m_files.name).toBe('copy_sandboxes')
    expect(withSubpaths(now, form({ own: `bob/${NAME}` }))).toContain(`subpath: bob/${NAME}/instance-name`)
  })
  it('the older system folders of sysbox-vm: to be moved until it is known where to; plain volumes from an archive stay plain', () => {
    const old = compose025('sysbox-vm', NAME), dirs = ['etc', 'usr', 'var', 'opt']
    expect(oldOverlays(old)).toEqual(dirs); expect(oldOverlays(newCompose('sysbox-vm', NAME))).toEqual([]); expect(oldOverlays('a: [')).toEqual([])
    const half = withSubpaths(old, form({ system: undefined }))!
    expect(oldOverlays(half)).toEqual(dirs); expect(withSubpaths(half, form({ system: undefined }))).not.toBeNull()
    expect(load(withSubpaths(half, form({ images: runtimeImages() }))!)).toEqual(load(newCompose('sysbox-vm', NAME)))
    const whole = withSubpaths(old, form({ system: 'whole' }))!, v = load(whole).volumes
    expect([v.system_etc, v.system_opt, v.system]).toEqual([null, null, undefined]); expect(withSubpaths(whole, form({ system: undefined }))).toBeNull()
    expect(withSubpaths(old, form({ system: { system_base: '/a$b', system_dir: '/c' } }))).toContain('lowerdir=/a$$b/etc,')
  })
  it('a file of 0.12: /inner writable and the whole of certs', () => {
    const old = compose025('sysbox', NAME).replace(/certs\/server:\/certs\/server:ro/, 'certs:/certs').replace(/\/inner:\/inner:ro/, '/inner:/inner')
    expect(old).toMatch(/p9m-X\/certs:\/certs$/m)
    expect(load(withSubpaths(old, form({ images: runtimeImages() })))).toEqual(load(newCompose('sysbox', NAME)))
  })
  it('host folders by their label; the root itself is the whole volume', () => {
    const mounts = [{ host: '/srv/media/a b', target: '/mnt/a', readonly: true }, { host: '/srv/media', target: '/mnt/all', readonly: false }]
    for (const rt of ['sysbox', 'qemu']) {
      const next = withSubpaths(withOldMounts(compose025(rt, NAME), mounts), form())!
      expect(next).not.toMatch(/type: bind/)
      expect(next).toContain(hostRootVolume('p9m', '/srv/media'))
      expect(readMounts(next, ['/srv/media'])).toEqual(mounts)
    }
  })
  it('a host folder that no root holds, and any other path of the host: named, with what to do', () => {
    const refused = (t: string, o = form()) => { try { withSubpaths(t, o) } catch (err) { expect(err).toBeInstanceOf(MoveError); return (err as Error).message } return 'passed' }
    const lost = withOldMounts(compose025('sysbox', NAME), [{ host: '/data/x', target: '/mnt/x', readonly: true }])
    expect(refused(lost)).toMatch(/\/data\/x is not at or under a folder of HOST_MOUNT_ROOTS/)
    expect(refused(lost, form({ noRoot: h => `why ${h}` }))).toBe('why /data/x')
    const own = compose025('sysbox', NAME)
    const strange = own.replace(/( +)- (\S*)docker_data:/, '$1- /etc/x:/etc/x\n$1- $2docker_data:')
    expect(refused(strange)).toMatch(/its sandbox mounts \/etc\/x on \/etc\/x/)
    // What is not of that service: another's file, one of the client's keys
    expect(refused(own.replace('/frps.toml:/etc/frp', '/daemon.json:/etc/frp'))).toMatch(/its frps mounts .*daemon.json/)
    expect(refused('services: [')).toMatch(/cannot be read/)
    // The filter lets them through then
    for (const t of [lost, strange]) expect(withSubpaths(t, form({ enforce: false }))).toMatch(/\/data\/x|\/etc\/x:\/etc\/x/)
  })
  it('the image and the gateway go into the same write; neither alone is a reason', () => {
    const images = { sysbox: 'ghcr.io/csakaszamok/foxglove:9.0.0-sysbox' }
    const old = compose025('sysbox', NAME, { gateway: true }).replace(/p9m-egress:\S+/, 'p9m-egress:0.0.1')
    const next = load(withSubpaths(old, form({ images })))
    expect(next.services.sandbox.image).toBe(images.sysbox)
    expect(next.services.egress.image).not.toContain(':0.0.1')
    // And what is beside the gateway, which no release before 0.26.1 had
    const older = load(old) as unknown as { services: Record<string, { sysctls?: unknown; networks: Record<string, unknown> }> }
    for (const s of ['frps', 'socat']) older.services[s].sysctls = { 'net.ipv4.ip_forward': '0' }
    older.services.frps.networks.default = null
    expect(load(withSubpaths(yaml.dump(older), form({ images })))).toEqual(next)
    expect(withSubpaths(newCompose('sysbox', NAME), form({ images }))).toBeNull()
    expect(Object.keys(load(withSubpaths(old, form({ noGateway: true }))).services)).not.toContain('egress')
    expect(withSubpaths(newCompose('sysbox', NAME), form({ images, always: true }))).toContain(images.sysbox)
  })
})

describe('needsMove', () => {
  const now = newCompose('sysbox', NAME, { gateway: true })
  const V = (Name: string, Destination = '/inner') => ({ service: 'sandbox', mounts: [{ Type: 'volume', Name, Destination }] })
  it('by the file; by its containers when the file is new already', () => {
    expect(needsMove(compose025('sysbox', NAME), [], form())).toBe('file')
    expect(needsMove(now, [V('p9m_sandboxes'), { service: 'socat' }], form())).toBeNull()
    expect(needsMove(now, [{ service: 'frps', mounts: [{ Type: 'bind', Destination: '/etc/frp/frps.toml' }] }], form())).toBe('containers')
    expect(needsMove(now, [V('old_sandboxes')], form())).toBe('containers')
    expect(needsMove(now, [V(hostRootVolume('p9m', '/gone'))], form())).toBe('containers')
    expect(needsMove(now, [], form())).toBeNull()
  })
  it("with the filter's rules off a path that stays in the file is no sign of an old container", () => {
    const text = 'services:\n  sandbox:\n    volumes: ["/etc/x:/x"]\n'
    expect(madeBefore(text, [{ service: 'sandbox', mounts: [{ Type: 'bind', Destination: '/x' }] }])).toBe(false)
  })
})
