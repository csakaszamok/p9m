import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { decide } from '../../../services/dockerFilter/p9mProxy'
import { checkCreate, Refused, type Host } from '../../../services/dockerFilter/p9mRules'
import { MODE_RULE, NOCOPY_RULE, SANDBOX_SUBPATHS, SUBPATH_RULE, subpathProblem } from '../../../services/dockerFilter/subpaths'
import { MOUNT_RULE } from '../../../services/dockerFilter/sandboxShape'
import { fakeHost } from '../../helpers/filterHost'
import { createBodies, SANDBOXES_VOLUME, withSubpaths, type CreateBody } from '../../helpers/composeBodies'
import { HOST_SANDBOXES, newCompose, RUNTIME_NAMES } from '../../helpers/sandboxCompose'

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
  return { compose, runtime, service, body: JSON.parse(l.slice(l.indexOf('{'))) as CreateBody }
})
const recorded = (runtime: string, service: string): CreateBody => structuredClone(RECORDED.find(r => r.compose === '2.26.0' && r.runtime === runtime && r.service === service)!.body)

/** The table of the plan, word for word */
const DOCKER = { ro: ['certs/server', 'instance-name', 'authorized_keys', 'inner', 'daemon.json'], rw: ['ssh-host-keys'] }
const beside = { frps: { ro: ['frps.toml'], rw: [] }, egress: { ro: ['envoy.yaml'], rw: [] }, socat: { ro: [], rw: [] } }
const TABLE: Record<string, Record<string, { ro: string[]; rw: string[] }>> = {
  sysbox: { sandbox: DOCKER, ...beside }, qemu: { sandbox: DOCKER, ...beside },
  kata: { sandbox: DOCKER, ...beside, dns: { ro: ['Corefile'], rw: [] } },
  'sysbox-vm': { sandbox: { ro: ['instance-name', 'authorized_keys', 'ports'], rw: ['ssh-host-keys'] }, ...beside },
}

describe.each(['2.26.0', '5.8.1'])('what Compose %s sends for the subpaths', compose => {
  it.each(RUNTIME_NAMES)('%s: every row of the table passes, and goes to Docker as it came', async rt => {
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
  it('composeBodies.ts makes the same mounts', () => {
    const sorted = (l: Mount[]) => [...l].sort((a, b) => (a.Target < b.Target ? -1 : 1))
    for (const rt of RUNTIME_NAMES) {
      const made = createBodies(withSubpaths(newCompose(rt, NAME, { gateway: true }), `${HOST_SANDBOXES}/${OWN}`), NAME)
      for (const r of RECORDED.filter(x => x.compose === compose && x.runtime === rt)) expect(sorted(ofSandboxes(made[r.service])), `${rt} ${r.service}`).toEqual(sorted(ofSandboxes(r.body)))
    }
  })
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
    // As text: an object cannot have a key twice. Docker is not asked: a create looks nothing up through `upstream`
    const send = async (from: string, to: string) => {
      const text = JSON.stringify(recorded('sysbox', 'sandbox'))
      expect(text.split(from).length, from).toBeGreaterThan(1)
      const o = { upstream: '/nowhere', host: host(), mode: 'enforce' as const, log: () => {} }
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
  it("the sandbox's own, a host folder's, another stack's, an anonymous one", async () => {
    for (const source of [`${NAME}_docker_data`, 'p9m_host_0123456789ab', 'other_sandboxes', 'P9M_sandboxes', '']) {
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

describe('the gateway', () => {
  const gateway = (change: (hc: Record<string, unknown>, m: Mount) => void) => { const b = recorded('sysbox', 'egress'); change(b.HostConfig, mountsOf(b)[0]); return b }
  const BIND = `/srv/p9m/opt/sandboxes/${OWN}/envoy.yaml:/etc/p9m/envoy.yaml:ro`
  it('its envoy.yaml as a subpath, or (until Task 8) as the bind it was; not both, not neither, no second one', async () => {
    expect(await refusal(gateway(() => {}))).toBe('passed')
    expect(await refusal(gateway(hc => { delete hc.Mounts; hc.Binds = [BIND] }))).toBe('passed')
    expect(await refusal(gateway(hc => { hc.Binds = [BIND] }))).toBe('gateway: HostConfig.Mounts')
    expect(await refusal(gateway(hc => { delete hc.Mounts }))).toBe('gateway: HostConfig.Binds')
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
