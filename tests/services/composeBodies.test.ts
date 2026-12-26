import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { asked, UnknownSetting, type CreateBody } from '../../services/composeBodies'
import { checkCreate, Refused } from '../../services/dockerFilter/p9mRules'
import { isEmpty, isObj, type Obj } from '../../services/dockerFilter/refused'
import { withSubpaths } from '../../services/subpathForm'
import { configOf, notRoot, notRootIn } from '../helpers/composeBodies'
import { fakeHost } from '../helpers/filterHost'
import { changedCompose, compose025, oldCompose, OLD_RUNTIME_NAMES } from '../helpers/sandboxCompose'

const NAME = 'p9m-x', DIR = `/opt/sandboxes/admin/${NAME}`
const fixture = (f: string) => fs.readFileSync(path.join(__dirname, 'dockerFilter/fixtures', f), 'utf8')
const lines = (f: string) => fixture(f).split(/\r?\n/).filter(l => l && !l.startsWith('#'))
// Recorded before 0.27, with the user that frps and socat have since
const CONFIGS = Object.fromEntries(lines('compose-config.txt').map(l => [l.slice(0, l.indexOf(' ')), notRootIn(JSON.parse(l.slice(l.indexOf('{'))) as Obj)]))
const RECORDED = lines('subpath-bodies.txt').map(l => { const [compose, runtime, service] = l.split(' ', 3); return { compose, runtime, service, body: notRoot(service, JSON.parse(l.slice(l.indexOf('{'))) as CreateBody) } })
const FORM = { own: `admin/${NAME}`, stack: 'p9m', roots: [], images: {}, enforce: true }
/** The files the configs were recorded of */
const fileOf = (key: string): string => {
  const [, release, runtime, gateway, changed] = /^(v[\d.]+)-(.*?)(-gateway)?(-changed)?$/.exec(key)!
  if (changed) return changedCompose(fileOf(key.slice(0, -changed.length)))
  return withSubpaths(release === 'v0.25.0' ? compose025(runtime, NAME, { gateway: gateway !== undefined }) : oldCompose(fixture(`runtime-${key}.yaml`), NAME), FORM)!
}

/** Labels only compose itself reads, and which it sends its own way in each version */
const COMPOSES = /^com\.docker\.compose\.(config-hash|container-number|depends_on|image|project\.config_files|version)$/
/** Without what is empty, which the filter leaves out; what is a set to Docker sorted */
function kept(v: unknown, key = ''): unknown {
  if (Array.isArray(v)) { const list = v.map(x => kept(x)); return ['Env', 'Mounts', 'Binds', 'CapAdd', 'CapDrop'].includes(key) ? list.map(x => key.startsWith('Cap') ? String(x).replace(/^CAP_/, '') : x).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)) : list }
  // An old file's date without quotes is a date to compose, not a text; nothing judges it
  if (key === 'p9m.created_at') return 'a date'
  if (!isObj(v)) return v
  return Object.fromEntries(Object.entries(v).filter(([k, x]) => !COMPOSES.test(k) && (!isEmpty(x) || k === 'traefik-net')).map(([k, x]) => [k, kept(x, k)]).filter(([, x]) => !isEmpty(x)))
}
/**
 * A whole named volume is a bind to Compose 5 and a mount to 2.26: the filter asks the same of both (allowedVolume), and
 * subpaths.test.ts holds both versions' bodies to its rules
 */
function oneForm(body: CreateBody): Obj {
  const { Binds, Mounts, ...rest } = body.HostConfig as { Binds?: string[]; Mounts?: Obj[] }
  const whole = (Mounts ?? []).filter(m => m.Type === 'volume' && isEmpty(m.VolumeOptions)), others = (Mounts ?? []).filter(m => !whole.includes(m))
  return kept({ ...body, HostConfig: { ...rest, Mounts: others, Binds: [...(Binds ?? []), ...whole.map(m => `${String(m.Source)}:${String(m.Target)}:${m.ReadOnly ? 'ro' : 'rw'}`)] } }) as Obj
}
/** A body recorded before frps had an address of its own and both took their networks' sources only (0.26.1), with that */
function guarded(service: string, body: CreateBody): CreateBody {
  if (service !== 'frps' && service !== 'socat') return body
  const b = structuredClone(body) as { HostConfig: Obj; NetworkingConfig: { EndpointsConfig: Record<string, Obj> } }
  b.HostConfig.Sysctls = { ...(b.HostConfig.Sysctls as Obj), 'net.ipv4.conf.all.rp_filter': '1', 'net.ipv4.conf.default.rp_filter': '1' }
  b.NetworkingConfig.EndpointsConfig[`${NAME}_default`].DriverOpts = { 'com.docker.network.endpoint.sysctls': 'net.ipv4.conf.IFNAME.rp_filter=1' }
  // As both versions send socat's
  if (service === 'frps') Object.assign(b.NetworkingConfig.EndpointsConfig[`${NAME}_default`], { IPAMConfig: { IPv4Address: '10.213.0.21' }, IPAddress: '10.213.0.21' })
  return b as unknown as CreateBody
}
const of = (config: Obj) => Object.fromEntries(asked(config, NAME, DIR).containers.map(c => [c.service, c.body]))

describe.each(['2.26.0', '5.8.1'])('the bodies Compose %s was recorded sending', compose => {
  it.each(OLD_RUNTIME_NAMES)('%s, a file of 0.25.0: the same in every field', runtime => {
    const bodies = of(CONFIGS[`v0.25.0-${runtime}-gateway`]), recorded = RECORDED.filter(r => r.compose === compose && r.runtime === runtime)
    expect(Object.keys(bodies).sort()).toEqual(recorded.map(r => r.service).sort())
    // The recorded qemu file was of this release, whose image is a newer one
    for (const r of recorded) expect(oneForm(bodies[r.service]), r.service).toEqual(oneForm({ ...guarded(r.service, r.body), Image: r.body.Image.replace('foxglove:0.15.1-qemu', 'foxglove:0.15.0-qemu') }))
  })
})

describe.each(Object.keys(CONFIGS))('%s', key => {
  const labels = { 'com.docker.compose.project': NAME }
  const host = fakeHost({
    isSandboxProject: async p => p === NAME, volume: async n => (n.startsWith(`${NAME}_`) ? { labels } : null),
    network: async n => (n === `${NAME}_default` ? { id: 'n9', name: n, labels } : fakeHost().network(n)),
  })
  it(key === 'v0.12.0-sysbox' ? 'the filter refuses its sandbox, still on traefik-net (networkMigration.ts took it off long ago)' : 'the filter takes every body: an honest sandbox is not kept back', async () => {
    if (key === 'v0.12.0-sysbox') { await expect(checkCreate(of(CONFIGS[key]).sandbox, host)).rejects.toThrow(/only frps and socat are on traefik-net/); return }
    for (const { service, body } of asked(CONFIGS[key], NAME, DIR).containers) {
      try { await checkCreate(body, host) } catch (err) { throw err instanceof Refused ? new Error(`${service}: ${err.message}`) : err }
    }
  })
  it('the stand-ins of the tests say the same of the file', () => {
    const stub = asked(configOf(fileOf(key), NAME), NAME, DIR), real = asked(CONFIGS[key], NAME, DIR)
    for (const c of stub.containers) expect(kept(c.body), c.service).toEqual(kept(real.containers.find(r => r.service === c.service)!.body))
    const byName = (l: Obj[]) => [...l].sort((a, b) => (String(a.Name) < String(b.Name) ? -1 : 1))
    expect(kept(stub.networks)).toEqual(kept(real.networks)); expect(kept(byName(stub.volumes))).toEqual(kept(byName(real.volumes)))
  })
})

describe('what is not known of a sandbox', () => {
  const changed = (change: (s: Obj, all: Obj) => void) => { const c = structuredClone(CONFIGS['v0.25.0-sysbox']), all = c.services as Record<string, Obj>; change(all.sandbox, c); return () => asked(c, NAME, DIR) }
  it.each<[string, (s: Obj, all: Obj) => void]>([
    ['sandbox.gpus', s => { s.gpus = [{ count: -1 }] }], ['sandbox.build', s => { s.build = { context: '.' } }], ['sandbox.secrets', s => { s.secrets = [{ source: 'a' }] }],
    ['sandbox.networks.default.link_local_ips', s => { s.networks = { default: { link_local_ips: ['169.254.1.1'] } } }], ['the file.secrets', (_s, all) => { all.secrets = { a: { file: '/etc/shadow' } } }],
    ['sandbox.volumes[0].image', s => { (s.volumes as Obj[])[0].image = { subpath: 'x' } }], ['networks.default.ipam.aux_addresses', (_s, all) => { (all.networks as Record<string, Obj>).default.ipam = { config: [{ subnet: '10.213.0.16/28', aux_addresses: { a: '1.2.3.4' } }] } }],
  ])('%s: named, never passed over', (at, change) => {
    expect(changed(change)).toThrow(UnknownSetting); expect(changed(change)).toThrow(at)
  })
  it("a network's options for one container are said as they are, for the filter to judge", async () => {
    const body = changed(s => { s.networks = { default: { driver_opts: { a: 'b' } } } })().containers.find(c => c.service === 'sandbox')!.body
    expect(body.NetworkingConfig.EndpointsConfig[`${NAME}_default`].DriverOpts).toEqual({ a: 'b' })
  })
  it('an empty one, and one for compose itself, says nothing', () => {
    expect(changed(s => { s.secrets = []; s['x-mine'] = { a: 1 }; s.pull_policy = 'always' })).not.toThrow()
  })
  it('$$ is $, also in a command', () => {
    expect(changed(s => { s.command = ['echo $$HOME'] })().containers.find(c => c.service === 'sandbox')!.body.Cmd).toEqual(['echo $HOME'])
  })
})
