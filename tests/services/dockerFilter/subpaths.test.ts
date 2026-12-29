import { describe, it, expect, onTestFinished } from 'vitest'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { decide } from '../../../services/dockerFilter/p9mProxy'
import { checkCreate, Refused, type Host } from '../../../services/dockerFilter/p9mRules'
import { BACKUP_RULE, HOST_FOLDER_RULE, MODE_RULE, NOCOPY_RULE, SANDBOX_SUBPATHS, SUBPATH_RULE, subpathProblem } from '../../../services/dockerFilter/subpaths'
import { MOUNT_RULE } from '../../../services/dockerFilter/sandboxShape'
import { fakeHost } from '../../helpers/filterHost'
import { testSocket } from '../../helpers/testSocket'
import { hostRootVolume } from '../../../services/dockerFilter/volumeNames'
import { INSIDE_ROOT_RULE, OWN_FOLDER_RULE, RESTIC_IMAGE, ROOT_RULE } from '../../../services/dockerFilter/p9mRules'
import { helperCommand } from '../../../services/helperCommands'
import { createBodies, notRoot, SANDBOXES_VOLUME, type CreateBody } from '../../helpers/composeBodies'
import { newCompose, OLD_RUNTIME_NAMES, RUNTIME_NAMES } from '../../helpers/sandboxCompose'

const NAME = 'p9m-x', OWN = `admin/${NAME}`
const labels = { 'com.docker.compose.project': NAME }
const host = (over: Partial<Host> = {}) => {
  const base = fakeHost()
  return fakeHost({
    isSandboxProject: async p => p === NAME,
    volume: async name => (name.startsWith(`${NAME}_`) ? { labels } : null),
    network: async name => (name === `${NAME}_default` ? { id: 'n9', name, labels } : base.network(name)),
    ...over,
  })
}
async function refusal(body: unknown, on: Host = host()): Promise<string> {
  try { await checkCreate(body, on) } catch (err) { if (err instanceof Refused) return `${err.rule}: ${err.field}`; throw err }
  return 'passed'
}
interface Mount extends Record<string, unknown> { Type: string; Source: string; Target: string; ReadOnly?: unknown; VolumeOptions?: Record<string, unknown> }
const mountsOf = (b: { HostConfig: Record<string, unknown> }) => (b.HostConfig.Mounts ?? []) as Mount[]
const ofSandboxes = (b: { HostConfig: Record<string, unknown> }) => mountsOf(b).filter(m => m.Source === SANDBOXES_VOLUME)

const RECORDED = fs.readFileSync(path.join(__dirname, 'fixtures', 'subpath-bodies.txt'), 'utf8').split(/\r?\n/).filter(l => l && !l.startsWith('#')).map(l => {
  const [compose, runtime, service] = l.split(' ', 3)
  return { compose, runtime, service, body: notRoot(service, JSON.parse(l.slice(l.indexOf('{'))) as CreateBody) }
})
const recorded = (runtime: string, service: string): CreateBody => structuredClone(RECORDED.find(r => r.compose === '2.26.0' && r.runtime === runtime && r.service === service)!.body)

/** The table of the plan, word for word */
const DOCKER = { ro: ['certs/server', 'instance-name', 'authorized_keys', 'inner', 'daemon.json'], rw: ['ssh-host-keys'] }
const beside = { frps: { ro: ['frps.toml'], rw: [] }, egress: { ro: ['envoy.yaml'], rw: [] }, socat: { ro: [], rw: [] } }
const TABLE: Record<string, Record<string, { ro: string[]; rw: string[] }>> = {
  sysbox: { sandbox: DOCKER, ...beside }, qemu: { sandbox: DOCKER, ...beside },
  kata: { sandbox: DOCKER, ...beside, dns: { ro: ['Corefile'], rw: [] } },
  gvisor: { sandbox: DOCKER, ...beside, dns: { ro: ['Corefile'], rw: [] } },
  'sysbox-vm': { sandbox: { ro: ['instance-name', 'authorized_keys', 'ports'], rw: ['ssh-host-keys'] }, ...beside },
}

describe.each(['2.26.0', '5.8.1'])('what Compose %s sends for the subpaths', compose => {
  it.each(OLD_RUNTIME_NAMES)('%s: every row of the table passes, and goes to Docker as it came', async rt => {
    const bodies = RECORDED.filter(r => r.compose === compose && r.runtime === rt)
    expect(bodies.map(b => b.service).sort()).toEqual(Object.keys(TABLE[rt]).sort())
    for (const { service, body } of bodies) {
      const rows = (ro: boolean) => ofSandboxes(body).filter(m => (m.ReadOnly === true) === ro).map(m => String(m.VolumeOptions?.Subpath)).sort()
      const { ro, rw } = TABLE[rt][service]
      expect([rows(true), rows(false)], service).toEqual([ro, rw].map(l => l.map(n => `${OWN}/${n}`).sort()))
      const kept = await checkCreate(body, host()) as CreateBody
      expect(ofSandboxes(kept), service).toEqual(ofSandboxes(body))
    }
  })
  it("a new sandbox's compose file asks for the same mounts", () => {
    const sorted = (l: Mount[]) => [...l].sort((a, b) => (a.Target < b.Target ? -1 : 1))
    for (const rt of OLD_RUNTIME_NAMES) {
      const made = createBodies(newCompose(rt, NAME, { gateway: true }), NAME)
      for (const r of RECORDED.filter(x => x.compose === compose && x.runtime === rt)) expect(sorted(ofSandboxes(made[r.service])), `${rt} ${r.service}`).toEqual(sorted(ofSandboxes(r.body)))
    }
  })
})

// No release before gVisor's recorded any: what a new sandbox's compose file asks for
it('gvisor: every row of the table passes, and goes to Docker as it came', async () => {
  const made = createBodies(newCompose('gvisor', NAME, { gateway: true }), NAME)
  expect(Object.keys(made).sort()).toEqual(Object.keys(TABLE.gvisor).sort())
  for (const [service, body] of Object.entries(made)) {
    const rows = (ro: boolean) => ofSandboxes(body).filter(m => (m.ReadOnly === true) === ro).map(m => String(m.VolumeOptions?.Subpath)).sort()
    const { ro, rw } = TABLE.gvisor[service]
    expect([rows(true), rows(false)], service).toEqual([ro, rw].map(l => l.map(n => `${OWN}/${n}`).sort()))
    const kept = await checkCreate(body, host()) as CreateBody
    expect(ofSandboxes(kept), service).toEqual(ofSandboxes(body))
  }
})

it('the table has these places and no other', () => {
  const names = (service: string, mode: string) => SANDBOX_SUBPATHS.filter(p => p.service === service && p.mode === mode).map(p => p.subpath).sort()
  expect(names('sandbox', 'ro')).toEqual([...DOCKER.ro, 'ports'].sort())
  expect(names('sandbox', 'rw')).toEqual(['ssh-host-keys'])
  expect([names('frps', 'ro'), names('dns', 'ro'), names('egress', 'ro')]).toEqual([['frps.toml'], ['Corefile'], ['envoy.yaml']])
  expect(SANDBOX_SUBPATHS).toHaveLength(10)
})

describe('a mount of that volume that is refused', () => {
  /** The recorded sandbox's body, its mount of `inner` changed */
  const changed = (change: (m: Mount, b: CreateBody) => void, service = 'sandbox', runtime = 'sysbox') => {
    const body = recorded(runtime, service)
    const m = ofSandboxes(body).find(x => /\/(inner|frps\.toml|Corefile)$/.test(String(x.VolumeOptions?.Subpath)))!
    change(m, body)
    return { body, at: `HostConfig.Mounts[${mountsOf(body).indexOf(m)}]` }
  }
  const sub = (Subpath: unknown) => (m: Mount) => { m.VolumeOptions = { NoCopy: true, Subpath } }

  it.each([
    ['', '.', '..', '/', OWN, `${OWN}/`, `${OWN}/../other/inner`, `${OWN}/../${NAME}/inner`, `/${OWN}/inner`, `${OWN}//inner`, `${OWN}/./inner`, `${OWN}/inner/`, `${OWN}/inner/x`, `./${OWN}/inner`].map(s => [s]),
    [['admin/p9m-y/inner'], [`other/${NAME}/inner`], [`${NAME}/inner`], ['admin'], ['inner'], ['.Bases'], [`${OWN}/docker-compose.yml`], [`${OWN}/certs/client`], [`${OWN}/certs`], [`${OWN}/system/etc/upper`]],
    [[`${OWN}\\inner`], [`admin\\${NAME}\\inner`], [`Admin/${NAME}/inner`], [`${OWN}/Inner`], [`${OWN}/ınner`], [`${OWN}/inner\0`], [`${OWN}/inner `], [`${OWN}/constructor`], [`${OWN}/frps.toml`], [`${OWN}/Corefile`], [`${OWN}/envoy.yaml`]],
  ].flat())('the subpath %j', async s => {
    const { body, at } = changed(sub(s))
    expect(await refusal(body)).toBe(`${SUBPATH_RULE}: ${at}`)
  })
  it('no subpath, no options, or a subpath that is no text', async () => {
    for (const change of [(m: Mount) => { delete m.VolumeOptions!.Subpath }, (m: Mount) => { delete m.VolumeOptions }, sub(null), sub(false), sub(1), sub([`${OWN}/inner`])]) {
      const { body, at } = changed(change)
      expect(await refusal(body)).toBe(`${SUBPATH_RULE}: ${at}`)
    }
    const { body, at } = changed(sub({ x: 1 }))
    expect(await refusal(body)).toBe(`shape: ${at}.VolumeOptions.Subpath`)
  })
  it('the other mode than the table says', async () => {
    for (const ReadOnly of [undefined, false, 'true', 1]) {
      const { body, at } = changed(m => { m.ReadOnly = ReadOnly })
      expect(await refusal(body), String(ReadOnly)).toBe(`${MODE_RULE}: ${at}`)
    }
    const { body, at } = changed(m => { m.VolumeOptions!.Subpath = `${OWN}/ssh-host-keys` })
    expect(await refusal(body)).toBe(`${MODE_RULE}: ${at}`)
  })
  it('NoCopy missing or not true', async () => {
    for (const NoCopy of [undefined, false, 'true', 1]) {
      const { body, at } = changed(m => { m.VolumeOptions = { NoCopy, Subpath: `${OWN}/inner` } })
      expect(await refusal(body), String(NoCopy)).toBe(`${NOCOPY_RULE}: ${at}`)
    }
  })
  it('anything else in it', async () => {
    const cases: [(m: Mount) => void, string][] = [
      [m => { m.VolumeOptions!.DriverConfig = { Name: 'local', Options: { type: 'none', o: 'bind', device: '/' } } }, 'not allowed: AT.VolumeOptions.DriverConfig'],
      [m => { m.VolumeOptions!.Labels = { x: 'y' } }, 'not allowed: AT.VolumeOptions.Labels'],
      [m => { m.VolumeOptions!.subpath = 'admin' }, 'not allowed: AT.VolumeOptions.subpath'],
      [m => { m.Consistency = 'cached' }, 'not allowed: AT.Consistency'],
      [m => { m.BindOptions = { Propagation: 'rprivate' } }, `${SUBPATH_RULE}: AT`],
      [m => { m.TmpfsOptions = { SizeBytes: 1 } }, `${SUBPATH_RULE}: AT`],
    ]
    for (const [change, rule] of cases) {
      const { body, at } = changed(change)
      expect(await refusal(body)).toBe(rule.replace('AT', at))
    }
  })
  it('a key given twice, or once more in another case: in HostConfig and in the mount', async () => {
    // As text: an object cannot have a key twice. Docker is asked for the image's id only, and has no image here
    const upstream = testSocket(), docker = http.createServer((_req, res) => { res.writeHead(404); res.end('{}') })
    await new Promise<void>(resolve => docker.listen(upstream, resolve))
    onTestFinished(() => new Promise<void>(resolve => { docker.close(() => resolve()) }))
    const send = async (from: string, to: string) => {
      const text = JSON.stringify(recorded('sysbox', 'sandbox'))
      expect(text.split(from).length, from).toBeGreaterThan(1)
      const o = { upstream, host: host(), mode: 'enforce' as const, log: () => {} }
      const d = await decide(o, 'POST', `/v1.45/containers/create?name=${NAME}`, Buffer.from(text.replace(from, () => to))).catch((e: unknown) => { if (e instanceof Refused) return e; throw e })
      return d instanceof Refused ? `${d.rule}: ${d.field}` : 'body' in d ? JSON.parse(String(d.body)) as CreateBody : d
    }
    const inner = `"Subpath":"${OWN}/inner"`, evil = '"Subpath":"admin"'
    const passed = await send(inner, inner)
    expect(ofSandboxes(passed as CreateBody).length).toBeGreaterThan(0)
    // Exactly twice: the last is the one that is checked, and the only one that goes to Docker
    expect(await send(inner, `${evil},${inner}`)).toEqual(passed)
    expect(await send(inner, `${inner},${evil}`)).toMatch(new RegExp(`^${SUBPATH_RULE}: HostConfig\\.Mounts`))
    expect(await send('"Mounts":[', '"Mounts":[{"Type":"bind","Source":"/","Target":"/x"}],"Mounts":[')).toEqual(passed)
    expect(await send('"HostConfig":{', '"HostConfig":{"Privileged":true},"HostConfig":{')).toEqual(passed)
    // In another case Docker would read both as one
    for (const [from, to, field] of [
      [inner, `${inner},"subPath":"admin"`, 'subPath'], ['"Mounts":[', '"mounts":[],"Mounts":[', 'Mounts'], ['"Type":"volume"', '"Type":"volume","source":"/"', 'Source'],
      ['"VolumeOptions":{', '"volumeoptions":{},"VolumeOptions":{', 'VolumeOptions'], ['"HostConfig":{', '"hostConfig":{},"HostConfig":{', 'HostConfig'],
    ]) expect(await send(from, to), to).toBe(`a key given twice: ${field}`)
  })
  it('as another type', async () => {
    for (const Type of ['bind', 'tmpfs', 'image', 'cluster', '']) expect(await refusal(changed(m => { m.Type = Type }).body), Type).not.toBe('passed')
  })
  it('in Binds, whole or with a path', async () => {
    for (const bind of [`${SANDBOXES_VOLUME}:/x:ro`, `${SANDBOXES_VOLUME}/${OWN}/inner:/x:ro`]) {
      const { body } = changed((_m, b) => { b.HostConfig.Binds = [bind] })
      expect(await refusal(body)).toBe('volume: HostConfig.Binds[0]')
    }
  })
  it("another service's file: of the sandbox in frps, dns and socat", async () => {
    for (const [service, runtime] of [['frps', 'sysbox'], ['dns', 'kata']]) for (const file of ['inner', 'ssh-host-keys', 'envoy.yaml', 'certs/server']) {
      const { body, at } = changed(m => { m.VolumeOptions!.Subpath = `${OWN}/${file}` }, service, runtime)
      expect(await refusal(body), `${service} ${file}`).toBe(`${SUBPATH_RULE}: ${at}`)
    }
    const socat = recorded('sysbox', 'socat')
    socat.HostConfig.Mounts = ofSandboxes(recorded('sysbox', 'frps'))
    expect(await refusal(socat)).toBe(`${SUBPATH_RULE}: HostConfig.Mounts[0]`)
  })
  it('the right file over a program: in frps, dns and beside the VM of a qemu sandbox', async () => {
    for (const [service, runtime] of [['frps', 'sysbox'], ['dns', 'kata'], ['sandbox', 'qemu']]) {
      const { body, at } = changed(m => { m.Target = '/usr/local/bin' }, service, runtime)
      expect(await refusal(body), service).toBe(`${MOUNT_RULE}: ${at}`)
    }
  })
  it('when the volume itself is not as it should be, once a create', async () => {
    let looks = 0
    const on = host({ ownVolumeProblem: async n => { looks++; return `volume points elsewhere: ${n}` } })
    expect(await refusal(recorded('sysbox', 'frps'), on)).toBe(`volume points elsewhere: ${SANDBOXES_VOLUME}: HostConfig.Mounts[0]`)
    expect(await refusal(recorded('sysbox', 'egress'), on)).toBe(`volume points elsewhere: ${SANDBOXES_VOLUME}: HostConfig.Mounts[0]`)
    expect(looks).toBe(2)
    looks = 0
    expect(await refusal(recorded('sysbox', 'sandbox'), host({ ownVolumeProblem: async () => { looks++; return null } }))).toBe('passed')
    expect(looks).toBe(1)
  })
})

describe('a subpath of any other volume is refused', () => {
  const one = (Source: string) => [{ Type: 'volume', Source, Target: '/data', VolumeOptions: { NoCopy: true, Subpath: `${OWN}/inner` } }]
  it("the sandbox's own, one named like a host folder's, another stack's, an anonymous one", async () => {
    for (const source of [`${NAME}_docker_data`, 'p9m_host_0123456789a', 'other_host_0123456789ab', 'other_sandboxes', 'P9M_sandboxes', '']) {
      const body = recorded('sysbox', 'sandbox')
      body.HostConfig.Mounts = one(source)
      expect(await refusal(body), source).toMatch(source ? /^subpath: HostConfig\.Mounts\[0\]/ : /^volume: /)
    }
  })
  it('a helper has none, of this volume neither', async () => {
    const helper = (Source: string) => ({ Image: 'ghcr.io/csakaszamok/alpine:3.22', Labels: { 'p9m.helper': 'probe' }, HostConfig: { Mounts: one(Source) } })
    for (const source of [SANDBOXES_VOLUME, 'p9m-restic-cache']) expect(await refusal(helper(source)), source).toBe('subpath: HostConfig.Mounts[0]')
  })
})

describe('a host folder, as a subpath of the volume of its root', () => {
  const ROOTS = ['/mnt/disk/in', '/mnt/disk', '/srv', '/run/desktop/mnt/host/c/Work']
  const on = host({ mountRoots: ROOTS })
  const vol = (root: string) => hostRootVolume('p9m', root)
  const body = (root: string, Subpath?: unknown, more: object = {}, service = 'sandbox', runtime = 'sysbox') => {
    const b = recorded(runtime, service)
    b.HostConfig.Mounts = [{ Type: 'volume', Source: vol(root), Target: '/mnt/x', VolumeOptions: { NoCopy: true, ...(Subpath === undefined ? {} : { Subpath }) }, ...more }]
    return b
  }
  it('a folder below a root, the root itself with no subpath; read-only or not; to Docker as it came', async () => {
    for (const [root, sub] of [['/mnt/disk', 'a/b'], ['/mnt/disk', 'in/x'], ['/mnt/disk', undefined], ['/mnt/disk', 'közös mappa/a$b, c'], ['/run/desktop/mnt/host/c/Work', 'X']] as const) for (const more of [{}, { ReadOnly: true }]) {
      const b = body(root, sub, more)
      expect(((await checkCreate(b, on)) as CreateBody).HostConfig.Mounts, `${root} ${sub}`).toEqual(b.HostConfig.Mounts)
    }
  })
  it.each(['..', '.', '/', '', '/a', 'a/', 'a//b', './a', 'a/./b', 'a/../b', '../etc', 'a\\b', 'a\0', 'a\n', null, false, 1, ['a']])('the subpath %j is refused', async sub => {
    expect(await refusal(body('/mnt/disk', sub), on)).toBe(`${HOST_FOLDER_RULE}: HostConfig.Mounts[0]`)
  })
  it('the volume of a folder that is inside another one of the list: only the wider one\'s is taken', async () => {
    for (const sub of [undefined, 'x']) for (const readOnly of [true, false]) expect(await refusal(body('/mnt/disk/in', sub, { ReadOnly: readOnly }), on)).toBe(`${INSIDE_ROOT_RULE}: HostConfig.Mounts[0]`)
    expect(INSIDE_ROOT_RULE).toMatch(/inside another/)
    // The wider one is not taken: the narrower one stays
    expect(await refusal(body('/srv/media', 'x'), host({ mountRoots: ['/srv', '/srv/media'] }))).toBe('passed')
  })
  it('a volume of no root of now, or whose name is only like one', async () => {
    for (const Source of [vol('/etc'), vol('/'), `${vol('/mnt/disk')}0`, vol('/mnt/disk').toUpperCase(), vol('/mnt/disk').slice(0, -1), hostRootVolume('other', '/mnt/disk')]) for (const sub of [undefined, 'a']) {
      expect(await refusal(body('/mnt/disk', sub, { Source }), on), Source).not.toBe('passed')
    }
    expect(await refusal(body('/etc', 'a'), host({ mountRoots: ROOTS, ownVolumeProblem: async () => 'volume of a folder that is not in HOST_MOUNT_ROOTS' }))).toBe('volume of a folder that is not in HOST_MOUNT_ROOTS: HostConfig.Mounts[0]')
  })
  it("Purgatorium's and Docker's own folders, by the path it comes to; the Docker socket", async () => {
    // A link in such a root could lead to them and stay inside it: none of its folders, though the look at the volume finds nothing
    for (const sub of ['p9m', 'p9m/data', 'p9m/opt/sandboxes/admin/p9m-y/certs', 'media', undefined]) expect(await refusal(body('/srv', sub), on), String(sub)).toBe(`${ROOT_RULE}: HostConfig.Mounts[0]`)
    expect(ROOT_RULE).toContain('name the folders themselves')
    const desktop = host({ mountRoots: ROOTS, ownFolders: async () => [{ path: 'c:/Work/p9m2', what: 'its own' }] })
    expect(await refusal(body('/run/desktop/mnt/host/c/Work', 'P9M2/data'), desktop)).toBe(`${ROOT_RULE}: HostConfig.Mounts[0]`)
    expect(await refusal(body('/mnt/disk', 'run/docker.sock'), on)).toBe(`${HOST_FOLDER_RULE}: HostConfig.Mounts[0]`)
    // The host's folder of opt/sandboxes cannot be told: nor whether this is in it
    expect(await refusal(body('/mnt/disk', 'a'), host({ mountRoots: ROOTS, hostSandboxesDir: async () => null }))).toBe(`${HOST_FOLDER_RULE}: HostConfig.Mounts[0]`)
  })
  it('nothing else in it, and nocopy', async () => {
    expect(await refusal(body('/mnt/disk', 'a', { VolumeOptions: { Subpath: 'a' } }), on)).toBe(`${NOCOPY_RULE}: HostConfig.Mounts[0]`)
    expect(await refusal(body('/mnt/disk', undefined, { VolumeOptions: undefined }), on)).toBe(`${NOCOPY_RULE}: HostConfig.Mounts[0]`)
    for (const more of [{ BindOptions: { Propagation: 'rprivate' } }, { TmpfsOptions: { SizeBytes: 1 } }, { ReadOnly: 'true' }, { Consistency: 'cached' }, { VolumeOptions: { NoCopy: true, Subpath: 'a', DriverConfig: { Name: 'local' } } }]) expect(await refusal(body('/mnt/disk', 'a', more), on), JSON.stringify(more)).not.toBe('passed')
  })
  it("in Binds, whole or with a path; in another service's container", async () => {
    for (const bind of [`${vol('/mnt/disk')}:/x`, `${vol('/mnt/disk')}/a:/x:ro`]) {
      const b = body('/mnt/disk'); delete b.HostConfig.Mounts; b.HostConfig.Binds = [bind]
      expect(await refusal(b, on)).toBe('volume: HostConfig.Binds[0]')
    }
    for (const [service, runtime] of [['frps', 'sysbox'], ['socat', 'sysbox'], ['dns', 'kata'], ['egress', 'sysbox']]) expect(await refusal(body('/mnt/disk', 'a', {}, service, runtime), on), service).not.toBe('passed')
  })
  it('over a program, or beside the VM of a qemu sandbox', async () => {
    expect(await refusal(body('/mnt/disk', 'a', { Target: '/usr/local/bin' }, 'sandbox', 'qemu'), on)).toBe(`${MOUNT_RULE}: HostConfig.Mounts[0]`)
    expect(await refusal(body('/mnt/disk', 'a', { Target: '/vm/rootfs/data' }, 'sandbox', 'qemu'), on)).toBe('passed')
  })
  it('a helper: only the look at a folder, read-only, with the same rules', async () => {
    const helper = (kind: 'mount-options' | 'disk-free' | 'nudge', root: string, Subpath?: string, ReadOnly = true) => ({
      Image: 'ghcr.io/csakaszamok/alpine:3.22', Labels: { 'p9m.helper': kind }, Entrypoint: helperCommand(kind).entrypoint, Cmd: helperCommand(kind).cmd,
      HostConfig: { Mounts: [{ Type: 'volume', Source: vol(root), Target: kind === 'disk-free' ? '/d' : '/m', ReadOnly, VolumeOptions: { NoCopy: true, ...(Subpath ? { Subpath } : {}) } }] },
    })
    for (const sub of ['a', undefined]) expect(await refusal(helper('mount-options', '/mnt/disk', sub), on)).toBe('passed')
    expect(await refusal(helper('mount-options', '/mnt/disk', 'a', false), on)).toBe(`${HOST_FOLDER_RULE}: HostConfig.Mounts[0]`)
    expect(await refusal(helper('mount-options', '/srv', 'media'), on)).toBe(`${ROOT_RULE}: HostConfig.Mounts[0]`)
    // The folder, and its root whole beside it
    const both = helper('mount-options', '/mnt/disk', 'a'), whole = helper('mount-options', '/mnt/disk').HostConfig.Mounts[0]
    both.HostConfig.Mounts.push({ ...whole, Target: '/r' })
    expect(await refusal(both, on)).toBe('passed')
    for (const kind of ['disk-free', 'nudge'] as const) for (const sub of ['a', undefined]) expect(await refusal(helper(kind, '/mnt/disk', sub), on), kind).not.toBe('passed')
  })
  it('when the volume is not as it should be: refused, saying so', async () => {
    expect(await refusal(body('/mnt/disk', 'a'), host({ mountRoots: ROOTS, ownVolumeProblem: async n => `volume points elsewhere: ${n}` }))).toBe(`volume points elsewhere: ${vol('/mnt/disk')}: HostConfig.Mounts[0]`)
  })
})

describe("a backup reads one sandbox's folder", () => {
  const SNAPSHOT_LIST = ['snapshots', '--json']
  const one = (over: object = {}) => ({ Type: 'volume', Source: SANDBOXES_VOLUME, Target: '/data/_config', ReadOnly: true, VolumeOptions: { NoCopy: true, Subpath: OWN }, ...over })
  const body = (mounts: object[], kind = 'restic', more: object = {}) => ({ Image: RESTIC_IMAGE, Labels: { 'p9m.helper': kind }, Cmd: SNAPSHOT_LIST, HostConfig: { Mounts: mounts }, ...more })
  const at = (sub: unknown) => one({ VolumeOptions: { NoCopy: true, Subpath: sub } })

  it('read-only, by <owner>/<name>, to Docker as it came', async () => {
    for (const sub of [OWN, 'a@b.c/p9m-shop', '.x/p9m-y']) expect(((await checkCreate(body([at(sub)]), host())) as CreateBody).HostConfig.Mounts, sub).toEqual([at(sub)])
  })
  it('never writable, whole, over nothing of its own, or with anything else in it', async () => {
    for (const over of [{ ReadOnly: false }, { ReadOnly: undefined }, { ReadOnly: 'true' }, { Target: '/data/sandbox_srv' }, { Target: '/cache' }, { VolumeOptions: { NoCopy: true } }, { VolumeOptions: undefined },
      { BindOptions: { Propagation: 'rprivate' } }, { TmpfsOptions: { SizeBytes: 1 } }]) expect(await refusal(body([one(over)]), host()), JSON.stringify(over)).toBe(`${BACKUP_RULE}: HostConfig.Mounts[0]`)
    expect(await refusal(body([one({ VolumeOptions: { Subpath: OWN } })]), host())).toBe(`${NOCOPY_RULE}: HostConfig.Mounts[0]`)
  })
  it.each([OWN.split('/')[0], '', '.', '..', '../x', './x', 'admin/..', 'admin/.', '/admin/p9m-x', 'admin/p9m-x/', 'admin//p9m-x', 'admin/p9m-x/certs', '.Bases/x', `.Bases/sha256.${'a'.repeat(64)}.1.1`, 'admin\\p9m-x', 'ad\nmin/p9m-x', null, 1])('the subpath %j is refused', async sub => {
    expect(await refusal(body([at(sub)]), host())).toBe(`${BACKUP_RULE}: HostConfig.Mounts[0]`)
  })
  it('one sandbox only: a second one is refused', async () => {
    expect(await refusal(body([one(), at('ann/p9m-y')]), host())).toBe(`${BACKUP_RULE}: HostConfig.Mounts[1]`)
    expect(await refusal(body([one(), one()]), host())).toBe(`${BACKUP_RULE}: HostConfig.Mounts[1]`)
  })
  it('a system folder of before 0.26: its changes, read-only, at the name of its volume; of the same sandbox', async () => {
    const up = (sub = `${OWN}/system/etc/upper`, over = {}) => one({ Target: '/data/system_etc', VolumeOptions: { NoCopy: true, Subpath: sub }, ...over })
    expect(await refusal(body([one(), up(), up(`${OWN}/system/usr/upper`, { Target: '/data/system_usr' })]), host())).toBe('passed')
    for (const m of [up(undefined, { ReadOnly: false }), up(undefined, { Target: '/data/system_usr' }), up(undefined, { Target: '/data/_config' }), up(`${OWN}/system/etc/work`), up(`${OWN}/system/etc`), up(`${OWN}/system`), up(`${OWN}/inner/etc/upper`), up(`${OWN}/system/../etc/upper`), up('ann/p9m-y/system/etc/upper')])
      expect(await refusal(body([one(), m]), host()), JSON.stringify(m)).toBe(`${BACKUP_RULE}: HostConfig.Mounts[1]`)
    expect(await refusal(body([up(), up()]), host())).toBe(`${BACKUP_RULE}: HostConfig.Mounts[1]`)
  })
  it('no other helper, and not in Binds', async () => {
    for (const kind of ['clone', 'export', 'disk-usage', 'mount-options', 'system-base', 'probe']) expect(await refusal(body([one()], kind), host()), kind).not.toBe('passed')
    expect(await refusal(body([], 'restic', { HostConfig: { Binds: [`${SANDBOXES_VOLUME}/${OWN}:/data/_config:ro`] } }), host())).not.toBe('passed')
  })
  it('when the volume is not as it should be: refused, saying so', async () => {
    expect(await refusal(body([one()]), host({ ownVolumeProblem: async () => 'volume points elsewhere' }))).toBe('volume points elsewhere: HostConfig.Mounts[0]')
  })
})

describe('the gateway', () => {
  const gateway = (change: (hc: Record<string, unknown>, m: Mount) => void) => { const b = recorded('sysbox', 'egress'); change(b.HostConfig, mountsOf(b)[0]); return b }
  const BIND = `/srv/p9m/opt/sandboxes/${OWN}/envoy.yaml:/etc/p9m/envoy.yaml:ro`
  it('its envoy.yaml as a subpath, not as the bind it was, not both, not neither, no second one', async () => {
    expect(await refusal(gateway(() => {}))).toBe('passed')
    expect(await refusal(gateway(hc => { delete hc.Mounts; hc.Binds = [BIND] }))).toBe('not allowed: HostConfig.Binds')
    expect(await refusal(gateway(hc => { hc.Binds = [BIND] }))).toBe('not allowed: HostConfig.Binds')
    expect(await refusal(gateway(hc => { delete hc.Mounts }))).toBe('gateway: HostConfig.Mounts')
    expect(await refusal(gateway((hc, m) => { hc.Mounts = [m, { ...m, Target: '/x' }] }))).toBe('gateway: HostConfig.Mounts')
    expect(await refusal(gateway((hc, m) => { hc.Mounts = m }))).toBe('gateway: HostConfig.Mounts')
  })
  it('at its place, read-only, its own, of that volume', async () => {
    const at = 'HostConfig.Mounts[0]'
    expect(await refusal(gateway((_hc, m) => { m.Target = '/usr/local/bin/envoy' }))).toBe(`gateway: ${at}`)
    expect(await refusal(gateway((_hc, m) => { delete m.ReadOnly }))).toBe(`${MODE_RULE}: ${at}`)
    expect(await refusal(gateway((_hc, m) => { m.VolumeOptions = { Subpath: `${OWN}/envoy.yaml` } }))).toBe(`${NOCOPY_RULE}: ${at}`)
    for (const s of [undefined, 'admin/p9m-y/envoy.yaml', `${OWN}/inner`, `${OWN}/frps.toml`, OWN]) expect(await refusal(gateway((_hc, m) => { m.VolumeOptions!.Subpath = s }))).toBe(`${SUBPATH_RULE}: ${at}`)
    for (const s of [`${NAME}_docker_data`, 'p9m_host_0123456789ab']) expect(await refusal(gateway((_hc, m) => { m.Source = s }))).toBe(`${SUBPATH_RULE}: ${at}`)
    expect(await refusal(gateway((_hc, m) => { m.Type = 'bind'; m.Source = `/srv/p9m/opt/sandboxes/${OWN}/envoy.yaml` }))).toBe(`${SUBPATH_RULE}: ${at}`)
    expect(await refusal(gateway((_hc, m) => { m.VolumeOptions!.DriverConfig = { Name: 'x' } }))).toBe(`not allowed: ${at}.VolumeOptions.DriverConfig`)
  })
})

describe("whose folder it is: the project's working directory, letter for letter", () => {
  const from = (dir: string, subpath: string) => {
    const b = recorded('sysbox', 'frps')
    b.Labels['com.docker.compose.project.working_dir'] = `/opt/sandboxes/${dir}`
    ofSandboxes(b)[0].VolumeOptions!.Subpath = `${subpath}/frps.toml`
    return refusal(b)
  }
  it('an owner in odd case is that text, and no other spelling of it', async () => {
    expect(await from(`Anna@x.hu/${NAME}`, `Anna@x.hu/${NAME}`)).toBe('passed')
    expect(await from(`Anna@x.hu/${NAME}`, `anna@x.hu/${NAME}`)).toBe(`${SUBPATH_RULE}: HostConfig.Mounts[0]`)
  })
  it("not in an owner's folder, another project's, or not a plain path: none", async () => {
    for (const dir of [NAME, 'admin/p9m-y', `a/b/${NAME}`, `.Bases/${NAME}`, `a\\b/${NAME}`]) expect(await from(dir, dir), dir).toBe(`${SUBPATH_RULE}: HostConfig.Mounts[0]`)
    for (const dir of [`./${NAME}`, `../${NAME}`, `/${NAME}`]) expect(await from(dir, dir), dir).not.toBe('passed')
  })
  it('subpathProblem takes no own folder that is not <owner>/<name>, whoever calls it', () => {
    const m = (own: string) => ({ Type: 'volume', Source: 'v', Target: '/x', ReadOnly: true, VolumeOptions: { NoCopy: true, Subpath: `${own}/inner` } })
    expect(subpathProblem(m(OWN), { own: OWN, service: 'sandbox', volume: 'v' })).toBeNull()
    for (const own of ['', 'a', '/a', 'a/', './a', 'a/..', '../a', 'a/b/c', 'a\\b/c']) expect(subpathProblem(m(own), { own, service: 'sandbox', volume: 'v' }), own).toBe(SUBPATH_RULE)
    expect(subpathProblem({ ...m(OWN), Source: 'w' }, { own: OWN, service: 'sandbox', volume: 'v' })).toBe(SUBPATH_RULE)
    expect(subpathProblem(m(OWN), { own: OWN, service: 'constructor', volume: 'v' })).toBe(SUBPATH_RULE)
  })
})

describe('a sandbox of the pool', () => {
  const inPool = (b: CreateBody, name = NAME) => JSON.parse(JSON.stringify(b).replaceAll(OWN, `Pool/${name}`)) as CreateBody
  it.each(RUNTIME_NAMES)('%s: its bodies pass as an owner\'s do; one that mounts another\'s files there does not', async rt => {
    // gvisor has nothing recorded: what a new one's compose file asks for
    const bodies = rt === 'gvisor' ? Object.entries(createBodies(newCompose(rt, NAME, { gateway: true }), NAME)).map(([service, body]) => ({ service, body })) : RECORDED.filter(r => r.runtime === rt)
    expect(bodies.length).toBeGreaterThanOrEqual(5)
    for (const { service, body } of bodies) {
      expect(await refusal(inPool(body)), service).toBe('passed')
      for (const at of mountsOf(body).flatMap((m, i) => m.Source === SANDBOXES_VOLUME ? [i] : [])) {
        const bad = inPool(body)
        const m = mountsOf(bad)[at]
        m.VolumeOptions!.Subpath = String(m.VolumeOptions!.Subpath).replace(NAME, 'p9m-y')
        expect(await refusal(bad), `${service} ${at}`).toBe(`${SUBPATH_RULE}: HostConfig.Mounts[${at}]`)
      }
    }
  })
})
